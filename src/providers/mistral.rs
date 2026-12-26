//! Mistral's Chat Completions where they differ from OpenAI's: reasoning is a `thinking` part of
//! the message's content, which OpenAI's clients refuse (they know only text and refusals there),
//! and unknown message fields and roles are rejected. The gateway speaks OpenAI's form to clients,
//! with the reasoning in `reasoning_content`.

use bytes::Bytes;
use futures::StreamExt;
use serde_json::{Map, Value, json};

use super::ByteStream;
use crate::sse::{self, SseEvent, SseParser};

/// The conversation as Mistral takes it: earlier reasoning as `thinking` parts, `developer`
/// messages as `system`, and no `refusal`.
pub fn request_messages(upstream_model: &str, messages: &mut [Value]) {
    // DeepSeek's models on Mistral refuse `thinking` parts, so they go without the reasoning.
    let takes_thinking = !upstream_model.starts_with("deepseek");
    for m in messages.iter_mut().filter_map(Value::as_object_mut) {
        if m.get("role").is_some_and(|r| r == "developer") {
            m.insert("role".into(), "system".into());
        }
        if m.get("role").is_none_or(|r| r != "assistant") {
            continue;
        }
        m.remove("refusal");
        let fields = [m.remove("reasoning_content"), m.remove("reasoning")];
        let Some(reasoning) = fields.iter().flatten().filter_map(Value::as_str).find(|r| !r.is_empty()) else { continue };
        if !takes_thinking {
            continue;
        }
        let mut parts = vec![json!({ "type": "thinking", "thinking": [{ "type": "text", "text": reasoning }] })];
        match m.remove("content") {
            Some(Value::String(t)) if !t.is_empty() => parts.push(json!({ "type": "text", "text": t })),
            Some(Value::Array(a)) => parts.extend(a),
            _ => {}
        }
        m.insert("content".into(), parts.into());
    }
}

/// A finished response in OpenAI's form.
pub fn response(bytes: Bytes) -> Bytes {
    let Ok(mut v) = serde_json::from_slice::<Value>(&bytes) else { return bytes };
    if openai_form(&mut v) { super::json_bytes(&v).into() } else { bytes }
}

/// A streamed response in OpenAI's form.
pub fn stream(body: ByteStream) -> ByteStream {
    let st = (body, SseParser::default(), false);
    futures::stream::unfold(st, |(mut body, mut parser, done)| async move {
        if done {
            return None;
        }
        let (mut events, done) = match body.next().await {
            Some(Ok(chunk)) => (parser.feed(&chunk), false),
            Some(Err(e)) => return Some((Err(e), (body, parser, true))),
            None => (parser.finish(), true),
        };
        for e in &mut events {
            if let Ok(mut v) = serde_json::from_str::<Value>(&e.data)
                && openai_form(&mut v)
            {
                e.data = v.to_string();
            }
        }
        let too_large = !done && parser.too_large();
        if too_large {
            let error = json!({ "error": { "message": "the upstream sent an event too large to read", "type": "api_error" } });
            events.push(SseEvent { event: None, data: error.to_string() });
        }
        Some((Ok(sse::encode(&events)), (body, parser, done || too_large)))
    })
    // A chunk that ends within an event has nothing to pass on yet.
    .filter(|r| std::future::ready(!matches!(r, Ok(b) if b.is_empty())))
    .boxed()
}

/// Rewrites each choice's message or delta; false when nothing had to change.
fn openai_form(v: &mut Value) -> bool {
    let mut changed = false;
    for choice in v.get_mut("choices").and_then(Value::as_array_mut).into_iter().flatten() {
        // Mistral's own word for a full context window.
        if choice.get("finish_reason").is_some_and(|f| f == "model_length") {
            choice["finish_reason"] = "length".into();
            changed = true;
        }
        for field in ["message", "delta"] {
            if let Some(m) = choice.get_mut(field).and_then(Value::as_object_mut) {
                changed |= split_content(m, field == "message");
            }
        }
    }
    changed
}

/// Content parts as a `content` string and `reasoning_content`. In a delta, `content` is left out
/// when the parts hold no text.
fn split_content(m: &mut Map<String, Value>, whole: bool) -> bool {
    let Some(Value::Array(parts)) = m.get("content") else { return false };
    let (mut text, mut reasoning) = (String::new(), String::new());
    for p in parts {
        match p.get("type").and_then(Value::as_str) {
            Some("thinking") => match &p["thinking"] {
                Value::String(t) => reasoning.push_str(t),
                Value::Array(ts) => ts.iter().filter_map(|t| t.get("text").and_then(Value::as_str)).for_each(|t| reasoning.push_str(t)),
                _ => {}
            },
            Some("text") => text.push_str(p["text"].as_str().unwrap_or_default()),
            _ => {}
        }
    }
    if !text.is_empty() {
        m.insert("content".into(), text.into());
    } else if whole {
        let calls = m.get("tool_calls").and_then(Value::as_array).is_some_and(|c| !c.is_empty());
        m.insert("content".into(), if calls { Value::Null } else { "".into() });
    } else {
        m.remove("content");
    }
    if !reasoning.is_empty() {
        m.insert("reasoning_content".into(), reasoning.into());
    }
    true
}

#[cfg(test)]
mod tests {
    use super::*;

    fn thinking(t: &str) -> Value {
        json!({ "type": "thinking", "thinking": [{ "type": "text", "text": t }] })
    }

    #[test]
    fn responses_carry_reasoning_beside_the_text() {
        let full = |message: Value| {
            let v = json!({ "choices": [{ "message": message, "finish_reason": "stop" }], "usage": { "completion_tokens": 5 } });
            let out: Value = serde_json::from_slice(&response(v.to_string().into())).unwrap();
            assert_eq!(out["usage"]["completion_tokens"], 5);
            out["choices"][0]["message"].clone()
        };
        assert_eq!(
            full(json!({ "role": "assistant", "content": [thinking("Hm."), { "type": "text", "text": "No." }] })),
            json!({ "role": "assistant", "content": "No.", "reasoning_content": "Hm." })
        );
        // A tool call after reasoning has no text; an answer cut short while reasoning has an empty one.
        let call = full(json!({ "content": [thinking("Hm.")], "tool_calls": [{ "id": "1" }] }));
        assert_eq!((&call["content"], &call["reasoning_content"]), (&Value::Null, &json!("Hm.")));
        assert_eq!(full(json!({ "content": [thinking("Hm.")], "tool_calls": null }))["content"], "");
        // What is OpenAI's form already stays byte for byte.
        let plain = Bytes::from_static(b"{ \"choices\": [{ \"message\": { \"content\": \"Hi\" } }] }");
        assert_eq!(response(plain.clone()), plain);
    }

    #[tokio::test]
    async fn streams_carry_reasoning_deltas() {
        let chunk =
            |delta: Value, finish: Value| format!("data: {}\n\n", json!({ "choices": [{ "delta": delta, "finish_reason": finish }] }));
        let sse = [
            chunk(json!({ "content": [thinking("É")] }), Value::Null),
            chunk(json!({ "content": [thinking("."), { "type": "text", "text": "N" }] }), Value::Null),
            chunk(json!({ "content": "o" }), "model_length".into()),
            "data: [DONE]\n\n".into(),
        ]
        .concat();
        // Chunk boundaries fall anywhere, also within a character.
        let chunks: Vec<_> = sse.as_bytes().chunks(7).map(|c| Ok(Bytes::copy_from_slice(c))).collect();
        let out: Vec<Bytes> = stream(futures::stream::iter(chunks).boxed()).map(|r| r.unwrap()).collect().await;
        let events = SseParser::default().feed(&out.concat());
        let choices: Vec<Value> =
            events[..3].iter().map(|e| serde_json::from_str::<Value>(&e.data).unwrap()["choices"][0].clone()).collect();
        assert_eq!(choices[0]["delta"], json!({ "reasoning_content": "É" }));
        assert_eq!(choices[1]["delta"], json!({ "reasoning_content": ".", "content": "N" }));
        assert_eq!(choices[2], json!({ "delta": { "content": "o" }, "finish_reason": "length" }));
        assert_eq!(events[3].data, "[DONE]");
    }

    #[test]
    fn history_goes_back_as_mistral_takes_it() {
        let sent = json!([
            { "role": "developer", "content": "Be terse" },
            { "role": "assistant", "content": "Hi", "reasoning_content": "Greet.", "refusal": null },
            { "role": "assistant", "content": null, "reasoning_content": "Call.", "tool_calls": [{ "id": "1" }] },
            { "role": "assistant", "content": "Plain" },
        ]);
        let messages = |model: &str| {
            let mut m = sent.as_array().unwrap().clone();
            request_messages(model, &mut m);
            Value::Array(m)
        };
        assert_eq!(
            messages("zai-glm-5-3"),
            json!([
                { "role": "system", "content": "Be terse" },
                { "role": "assistant", "content": [thinking("Greet."), { "type": "text", "text": "Hi" }] },
                { "role": "assistant", "content": [thinking("Call.")], "tool_calls": [{ "id": "1" }] },
                { "role": "assistant", "content": "Plain" },
            ])
        );
        let deepseek = messages("deepseek-v4-1-flash-1017");
        assert_eq!(deepseek[1], json!({ "role": "assistant", "content": "Hi" }));
        assert_eq!(deepseek[2], json!({ "role": "assistant", "content": null, "tool_calls": [{ "id": "1" }] }));
    }
}
