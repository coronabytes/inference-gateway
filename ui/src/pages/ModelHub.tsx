import { Fragment, useCallback, useEffect, useState, type ReactNode } from "react";
import { useSessionState } from "../sessionState";
import {
  api,
  type Hub,
  type HubDeployment,
  type HubExportModel,
  type HubModel,
  type HubPrices,
  type HubStats,
  type ModelMetadata,
  type NamedItem,
} from "../api";
import { Banner, Button, MenuButton, MultiSelect, Segmented, Select, TextArea, TextInput, useDebounced } from "../components/controls";
import { CurlDialog, type CurlRequest } from "../components/CurlButton";
import { TagList } from "../components/Tags";
import { VendorIcon, VendorLogo } from "../components/VendorLogo";
import {
  AliasIcon,
  BracesIcon,
  ChatIcon,
  CopyButton,
  DecisionIcon,
  DocumentIcon,
  EmbeddingIcon,
  ErrorBanner,
  GlobeIcon,
  IconButton,
  ImageIcon,
  LabelIcon,
  ListIcon,
  Modal,
  PlayIcon,
  ReasoningIcon,
  RerankIcon,
  MicIcon,
  SpeakerIcon,
  RouterIcon,
  TilesIcon,
  TokenPrices,
} from "../components/ui";
import { compact, ms } from "../format";
import { PROVIDER_LABEL } from "../providers";
import { download as save, xlsx, type Cell } from "../xlsx";
import { GUARDRAIL_LABEL } from "./Guardrails";
import { MODES } from "./DeploymentForm";

/** Capabilities the hub shows, by path in a model's `capabilities`: an icon, named by its label. */
const CAPABILITIES: { path: string; label: string; icon: ReactNode }[] = [
  { path: "image_input", label: "Images", icon: <ImageIcon /> },
  { path: "pdf_input", label: "PDF", icon: <DocumentIcon /> },
  { path: "thinking.supported", label: "Reasoning", icon: <ReasoningIcon /> },
  { path: "structured_outputs", label: "Structured output", icon: <BracesIcon /> },
  { path: "server_tools.web_search", label: "Web search", icon: <GlobeIcon /> },
];

/** What a model is for as an icon: its mode, or "router". */
const MODE_ICON: Record<string, ReactNode> = {
  chat: <ChatIcon />,
  embedding: <EmbeddingIcon />,
  decision: <DecisionIcon />,
  rerank: <RerankIcon />,
  transcription: <MicIcon />,
  speech: <SpeakerIcon />,
  router: <RouterIcon />,
};

/**
 * The Mode filter's choices, with their icons: the modes, and "router". A function, as Models.tsx
 * (which holds `MODES`) imports this module too and has not run yet when this one loads.
 */
const modeOptions = () => [
  ...MODES.map((m) => ({ value: m.value as string, label: m.label, icon: MODE_ICON[m.value], endpoints: m.endpoints })),
  { value: "router", label: "Router", icon: MODE_ICON.router, endpoints: "the endpoints of the models it picks among" },
];

/** A model's mode (or "router") as an icon, named by its tooltip and for screen readers. */
export function ModeIcon({ mode }: { mode: string }) {
  const o = modeOptions().find((x) => x.value === mode);
  const label = o ? `${o.label}: ${o.endpoints}` : mode;
  return (
    <span className="cap-icon mode-icon" role="img" aria-label={o?.label ?? mode} title={label}>
      {o?.icon ?? mode.charAt(0).toUpperCase()}
    </span>
  );
}

type Capable = { capabilities?: Record<string, boolean | null> | null };
export const capabilitiesOf = (m: Capable) => CAPABILITIES.filter((c) => m.capabilities?.[c.path] === true);

/** A model's capabilities as icons, each named by its tooltip and for screen readers. */
export function CapabilityIcons({ m, picked, onPick }: { m: Capable; picked?: string[]; onPick?: (path: string) => void }) {
  const caps = capabilitiesOf(m);
  if (!caps.length) return <span className="muted">–</span>;
  // With `onPick`, each icon is a button that adds its capability to the hub's filter, or takes it out.
  if (onPick) {
    return (
      <span className="cap-icons" role="group" aria-label="Capabilities">
        {caps.map((c) => {
          const on = picked?.includes(c.path) ?? false;
          return (
            <button
              key={c.path}
              type="button"
              className="cap-icon"
              aria-pressed={on}
              aria-label={c.label}
              title={on ? `${c.label}: show models without it too` : `${c.label}: show only models with it`}
              onClick={(e) => {
                e.stopPropagation();
                onPick(c.path);
              }}
            >
              {c.icon}
            </button>
          );
        })}
      </span>
    );
  }
  return (
    <span className="cap-icons" role="list" aria-label="Capabilities">
      {caps.map((c) => (
        <span key={c.path} className="cap-icon" role="listitem" aria-label={c.label} title={c.label}>
          {c.icon}
        </span>
      ))}
    </span>
  );
}

/**
 * A model's custom capabilities as chips, each a button that adds it to the hub's filter, or takes
 * it out. Nothing without any.
 */
function CustomCapabilities({ names, picked, onPick }: { names: string[]; picked: string[]; onPick: (name: string) => void }) {
  if (!names.length) return null;
  return (
    <span className="tags" role="group" aria-label="Custom capabilities">
      {names.map((c) => {
        const on = picked.includes(c);
        return (
          <button
            key={c}
            type="button"
            className="tag capability"
            aria-pressed={on}
            title={on ? `${c}: show models without it too` : `${c}: show only models with it`}
            onClick={(e) => {
              e.stopPropagation();
              onPick(c);
            }}
          >
            {c}
          </button>
        );
      })}
    </span>
  );
}

/** A price as typed in a deployment: 0.15, 3, 0.0004. */
const price = (n: number | undefined) => (n == null ? "–" : String(+n.toFixed(6)));

/** One price, or the range of several: "3", "0.8–3". */
function range(values: number[]): string {
  if (!values.length) return "–";
  const [lo, hi] = [Math.min(...values), Math.max(...values)];
  return lo === hi ? price(lo) : `${price(lo)}–${price(hi)}`;
}

/** Deployments that bill the same, the first-choice ones first. */
interface PriceOption {
  prices: HubPrices;
  deployments: HubDeployment[];
  firstChoice: boolean;
}

function priceOptions(m: HubModel): PriceOption[] {
  const byPrice = new Map<string, PriceOption>();
  for (const d of m.deployments) {
    const id = JSON.stringify(d.prices);
    const o = byPrice.get(id) ?? { prices: d.prices, deployments: [], firstChoice: false };
    o.deployments.push(d);
    o.firstChoice ||= d.first_choice;
    byPrice.set(id, o);
  }
  return [...byPrice.values()].sort(
    (a, b) => Number(b.firstChoice) - Number(a.firstChoice) || a.prices.input - b.prices.input || a.prices.output - b.prices.output,
  );
}

/** The price audio models bill by, other than tokens: speech per 1M characters, transcription per
 *  minute of audio (where its deployments have such a price; gpt-4o-transcribe bills tokens). */
function audioPrice(m: HubModel): { unit: string; of: (p: HubPrices) => number } | null {
  if (m.mode === "speech") return { unit: "per 1M characters", of: (p) => p.per_m_characters };
  if (m.mode === "transcription" && m.deployments.some((d) => d.prices.per_audio_minute > 0)) {
    return { unit: "per minute", of: (p) => p.per_audio_minute };
  }
  return null;
}

/** Rerank models bill searches; chat models may bill the web searches they run. */
const searches = (m: HubModel) => m.mode === "rerank" || (m.mode === "chat" && m.deployments.some((d) => d.prices.per_k_searches > 0));

/** The headline price of a model: what its deployments charge, as a range where they differ. Long-context
 *  prices show when all its deployments switch to them at the same threshold. */
function PriceSummary({ model: m }: { model: HubModel }) {
  const ps = m.deployments.map((d) => d.prices);
  if (m.mode === "rerank") {
    // One pair, like a token price: the amount, then what it is per.
    return (
      <div className="stat-pairs num" title="$ per 1K searches">
        <span>{range(ps.map((p) => p.per_k_searches))}</span>
        <span className="muted small">per 1K searches</span>
      </div>
    );
  }
  const audio = audioPrice(m);
  if (audio) {
    return (
      <div className="stat-pairs num" title={`$ ${audio.unit}`}>
        <span>{range(ps.map(audio.of))}</span>
        <span className="muted small">{audio.unit}</span>
      </div>
    );
  }
  const thresholds = new Set(ps.map((p) => p.long_context_threshold));
  const threshold = thresholds.size === 1 ? ps[0].long_context_threshold : undefined;
  const embedding = m.mode === "embedding";
  return (
    <TokenPrices
      input={range(ps.map((p) => p.input))}
      output={embedding ? undefined : range(ps.map((p) => p.output))}
      long={
        threshold != null
          ? {
              threshold,
              input: range(ps.map((p) => p.long_input ?? p.input)),
              output: embedding ? undefined : range(ps.map((p) => p.long_output ?? p.output)),
            }
          : undefined
      }
    />
  );
}

/** The vendor filter's value for models without one; vendors are trimmed, so never this. */
const NO_VENDOR = " none";

/** What the logo and the editor need of a model: its name, metadata and vendor. */
export type ModelInfo = Pick<HubModel, "name" | "metadata" | "vendor">;

export const displayName = (m: ModelInfo) => m.metadata.display_name?.trim() || m.name;

/** Vendors offered in the editor; others can be typed. */
const VENDORS = [
  "Aleph Alpha",
  "Alibaba",
  "Amazon",
  "Anthropic",
  "BAAI",
  "Cohere",
  "DeepSeek",
  "Google",
  "Meta",
  "Microsoft",
  "Mistral AI",
  "Moonshot AI",
  "OpenAI",
  "TypeSafe",
  "xAI",
  "Zhipu AI",
];

const STATUS_TEXT: Record<NonNullable<Hub["key"]>["status"], string> = {
  active: "",
  disabled: "This key is disabled: its requests are refused.",
  expired: "This key has expired: its requests are refused.",
  "project inactive": "This key's project is inactive: its requests are refused.",
  "no inference": "This key's scope is the admin API only: it cannot call these models.",
};

type View = "list" | "tiles";
const VIEW_KEY = "gateway-hub-view";

/** The view picked last in this browser; tiles to start with. */
function initialView(): View {
  try {
    return localStorage.getItem(VIEW_KEY) === "list" ? "list" : "tiles";
  } catch {
    return "tiles";
  }
}

/** A file name's part for a key: "Team A (prod)" → "team-a-prod". */
const slug = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "") || "key";

/** Opens the playground on `model`, as `key` if it may call the model, else as another key that may. */
function openPlayground(model: string, key: string) {
  const params = new URLSearchParams({ model });
  if (key) params.set("key", key);
  window.location.hash = `#/playground?${params}`;
}

/** The play button of a model's row or tile. */
function PlayButton({ model, keyId }: { model: string; keyId: string }) {
  return (
    <IconButton label={`Try ${model} in the playground`} title="Try in the playground" onClick={() => openPlayground(model, keyId)}>
      <PlayIcon />
    </IconButton>
  );
}

/**
 * The model hub: every model the gateway serves, or with a key picked those that key may use, with
 * token limits, capabilities, the prices of the deployments that may serve each one, and the
 * guardrails the key's requests go through. Each model's display name and description are edited
 * here.
 */
export function ModelHub() {
  const [keys, setKeys] = useState<NamedItem[]>([]);
  const [keyId, setKeyId] = useSessionState("hub.key", "");
  const [hub, setHub] = useState<Hub | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [modeFilter, setModeFilter] = useSessionState<string[]>("hub.modes", []);
  const [q, setQ] = useSessionState("hub.search", "");
  const [vendorFilter, setVendorFilter] = useSessionState<string[]>("hub.vendors", []);
  // Capabilities by path, and custom capabilities by name; a model must have all of them.
  const [capFilter, setCapFilter] = useSessionState<string[]>("hub.capabilities", [], (v) =>
    (v as unknown[]).every((p) => typeof p === "string"),
  );
  const toggleCap = (path: string) => setCapFilter((cs) => (cs.includes(path) ? cs.filter((c) => c !== path) : [...cs, path]));
  const [open, setOpen] = useState<string | null>(null);
  const [editing, setEditing] = useState<HubModel | null>(null);
  const [curl, setCurl] = useState<CurlRequest | null>(null);
  const [view, setView] = useState<View>(initialView);

  const pickView = (v: View) => {
    try {
      localStorage.setItem(VIEW_KEY, v);
    } catch {
      // Not remembered, but still switched for this visit.
    }
    setView(v);
  };

  useEffect(() => {
    api<NamedItem[]>("/keys/options")
      .then(setKeys)
      .catch((e) => setError((e as Error).message));
  }, []);

  // The modes and vendors among the key's models, whatever the filters pick.
  const knownModes = new Set(hub?.modes ?? []);
  const knownVendors = hub?.vendors ?? [];
  // A picked mode or vendor no models have any more drops out.
  const modes = hub ? modeFilter.filter((m) => knownModes.has(m)) : modeFilter;
  const vendors = hub ? vendorFilter.filter((v) => v === NO_VENDOR || knownVendors.includes(v)) : vendorFilter;
  // So does a custom capability no deployment carries any more.
  const knownCustom = hub?.custom_capabilities ?? [];
  const caps = hub ? capFilter.filter((c) => CAPABILITIES.some((x) => x.path === c) || knownCustom.includes(c)) : capFilter;
  const search = useDebounced(q.trim());

  /** The hub's query: the key and the filters picked here. */
  const hubQuery = (term: string) => {
    const params = new URLSearchParams();
    if (keyId) params.set("key", keyId);
    if (modes.length) params.set("mode", modes.join(","));
    if (vendors.length) params.set("vendor", vendors.map((v) => (v === NO_VENDOR ? "-" : v)).join(","));
    if (caps.length) params.set("capability", caps.join(","));
    if (term) params.set("q", term);
    return params.toString().replace(/%2C/g, ",");
  };
  const query = hubQuery(search);
  const tiles = view === "tiles";

  const load = useCallback(async () => {
    try {
      // Both views show each model's last 24 hours from the request log.
      setHub(await api<Hub>(`/hub?${[query, "stats=true"].filter(Boolean).join("&")}`));
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  }, [query]);

  useEffect(() => {
    load();
  }, [load]);

  // The server applies the filters.
  const visible = hub?.models ?? [];
  const total = hub?.total ?? 0;

  const enforced = hub?.guardrails.filter((g) => g.applied !== "on request") ?? [];

  const fileName = (ext: string) => `model-hub${hub?.key ? `-${slug(hub.key.name)}` : ""}-${new Date().toISOString().slice(0, 10)}.${ext}`;

  /** The models alone, as the API exports them: no deployments, prices on each model. */
  const exported = () => api<HubExportModel[]>(`/hub/export${query ? `?${query}` : ""}`);

  const exportJson = async () => {
    try {
      const models = await exported();
      save(new Blob([JSON.stringify(models, null, 2)], { type: "application/json" }), fileName("json"));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  /** The JSON export as two sheets: a row per model, and a row per distinct set of prices a model's deployments charge. */
  const exportXlsx = async () => {
    let models: HubExportModel[];
    try {
      models = await exported();
    } catch (e) {
      return setError((e as Error).message);
    }
    const modelRows: Cell[][] = [
      [
        "Model",
        "Display name",
        "Vendor",
        "Description",
        "Kind",
        "Mode",
        "Context (tokens)",
        "Max output (tokens)",
        "Capabilities",
        "Tags",
        "Routes to",
        "Alias of",
        "Retires",
      ],
      ...models.map((m) => [
        m.name,
        m.display_name,
        m.vendor,
        m.description,
        m.kind ?? (m.target ? "alias" : "model"),
        m.mode,
        m.max_input_tokens,
        m.max_output_tokens,
        [...(m.capabilities ?? []), ...(m.custom_capabilities ?? [])].join(", "),
        m.tags?.join(", "),
        m.routes?.join(", "),
        m.target,
        m.retires,
      ]),
    ];
    const priceRows: Cell[][] = [
      [
        "Model",
        "Input",
        "Output",
        "Cache read",
        "Cache write",
        "Long context above",
        "Long input",
        "Long output",
        "Long cache read",
        "Long cache write",
        "Per 1K searches",
        "Per audio minute",
        "Per 1M characters",
      ],
      ...models.flatMap((m) =>
        m.prices.map((p): Cell[] => [
          m.name,
          p.input,
          p.output,
          p.cache_read,
          p.cache_write,
          p.long_context_threshold,
          p.long_input,
          p.long_output,
          p.long_cache_read,
          p.long_cache_write,
          p.per_k_searches,
          p.per_audio_minute,
          p.per_m_characters,
        ]),
      ),
    ];
    save(
      xlsx([
        { name: "Models", rows: modelRows, widths: [28, 24, 16, 48, 8, 12, 14, 16, 48, 20, 28, 24, 12] },
        { name: "Prices", rows: priceRows, widths: [28, 10, 10, 10, 10, 16, 10, 10, 14, 14, 14, 14, 16] },
      ]),
      fileName("xlsx"),
    );
  };

  /** The JSON export as the admin API serves it, with the key and filters picked here. */
  const hubRequest = (): CurlRequest => {
    const query = hubQuery(q.trim());
    return { path: `/admin/api/hub/export${query ? `?${query}` : ""}` };
  };

  const key = hub?.key;
  return (
    <>
      <div className="page-head">
        <div className="filters">
          <Select
            caption="Key"
            hint="Pick a virtual key to see exactly the models it may use and the guardrails its requests go through."
            value={keyId}
            onChange={setKeyId}
            options={[{ value: "", label: "All models" }, ...keys.map((k) => ({ value: k.id, label: k.name }))]}
          />
          <MultiSelect
            caption="Mode"
            options={modeOptions()
              .filter((m) => knownModes.has(m.value))
              .map(({ value, label, icon }) => ({ value, label, icon }))}
            values={modes}
            onChange={setModeFilter}
          />
          {knownVendors.length > 0 && (
            <MultiSelect
              caption="Vendor"
              options={[
                ...knownVendors.map((v) => ({ value: v, label: v, icon: <VendorIcon vendor={v} /> })),
                // An empty icon, so the label lines up with the vendors'.
                { value: NO_VENDOR, label: "No vendor", icon: <VendorIcon vendor="" /> },
              ]}
              values={vendors}
              onChange={setVendorFilter}
            />
          )}
          <MultiSelect
            caption="Capability"
            hint="Only models with all the picked capabilities. Clicking a capability's icon or chip on a model picks it too. The chips are capabilities named on the model's deployments."
            options={[
              ...CAPABILITIES.map((c) => ({ value: c.path, label: c.label, icon: c.icon })),
              ...knownCustom.map((c) => ({ value: c, label: c, icon: <LabelIcon /> })),
            ]}
            values={caps}
            onChange={setCapFilter}
          />
          <TextInput caption="Model" type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder="name or description" />
          {hub && (
            <span className="muted small">{visible.length === total ? `${total} models` : `${visible.length} of ${total} models`}</span>
          )}
        </div>
        <div className="page-actions">
          <Segmented
            label="View"
            options={[
              { value: "tiles", label: "Tiles", icon: <TilesIcon /> },
              { value: "list", label: "List", icon: <ListIcon /> },
            ]}
            value={view}
            onChange={pickView}
          />
          <MenuButton
            label="Export"
            className="more-button primary"
            items={[
              { label: "JSON", onClick: exportJson, disabled: !hub },
              { label: "Excel (.xlsx)", onClick: exportXlsx, disabled: !hub },
              {
                label: "Show curl",
                title: "The JSON export with this key and these filters, as a curl command for the admin API.",
                onClick: () => setCurl(hubRequest()),
              },
            ]}
          >
            Export
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </MenuButton>
        </div>
      </div>
      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      {curl && (
        <CurlDialog
          request={curl}
          note={
            <>
              Set <code>GATEWAY_API_KEY</code> to{" "}
              {key ? (
                <>
                  the secret of key <strong>{key.name}</strong>, the master key, an admin key, or a project key of its project.
                </>
              ) : (
                "the master key or an admin key."
              )}
            </>
          }
          onClose={() => setCurl(null)}
        />
      )}
      {key && key.status !== "active" && <Banner tone="warning">{STATUS_TEXT[key.status]}</Banner>}
      {key && (
        <div className="hub-summary">
          <p className="small">
            <strong>{key.name}</strong>
            {key.project && <> · project {key.project}</>}
            {" · "}
            {key.allowed_models.length
              ? `${key.allowed_models.length} allowed model${key.allowed_models.length === 1 ? "" : "s"}`
              : "any model"}
            {" · "}
            {key.allowed_tags.length ? <>tags {key.allowed_tags.join(", ")}</> : "no tag restriction"}
          </p>
          {/* Only guardrails the key's requests cannot avoid; those a client may ask for are not shown. */}
          {enforced.length > 0 && (
            <p className="small hub-guardrails">
              <span className="muted">Guardrails on every request</span>
              <span className="tags">
                {enforced.map((g) => (
                  <span
                    key={g.id}
                    className={`tag guardrail${g.applied === "project" ? " inherited" : ""}`}
                    title={`${GUARDRAIL_LABEL[g.provider]}, set on the ${g.applied}${g.description ? `: ${g.description}` : ""}`}
                  >
                    {g.name}
                  </span>
                ))}
              </span>
            </p>
          )}
        </div>
      )}
      {hub && !total ? (
        <div className="empty-card">{key ? "This key may use no model." : "No models yet. Add a deployment on the Deployments tab."}</div>
      ) : tiles ? (
        hub && !visible.length ? (
          <div className="empty-card">No model matches the filter.</div>
        ) : (
          <div className="hub-tiles">
            {visible.map((m) => (
              <ModelTile key={m.name} model={m} keyId={keyId} caps={caps} onCap={toggleCap} onEdit={() => setEditing(m)} />
            ))}
          </div>
        )
      ) : (
        <div className="table-wrap">
          <table className="hub-table">
            <colgroup>
              <col className="col-logo" />
              <col />
              <col className="col-caps" />
              <col className="col-stats" />
              <col className="col-tokens" />
              <col className="col-price" />
              <col className="col-actions" />
            </colgroup>
            <thead className="visually-hidden">
              <tr>
                <th aria-label="Vendor logo" />
                <th>Model</th>
                <th>Mode and capabilities</th>
                <th>Last 24 hours</th>
                <th className="num">Tokens</th>
                <th className="num">Price</th>
                <th aria-label="Actions" />
              </tr>
            </thead>
            <tbody>
              {visible.map((m) => {
                const expanded = open === m.name;
                const options = priceOptions(m);
                return (
                  <Fragment key={m.name}>
                    {/* The row opens and closes its details, by click or, focused, Enter or Space. */}
                    <tr
                      className="clickable"
                      tabIndex={0}
                      aria-expanded={expanded}
                      onClick={() => setOpen(expanded ? null : m.name)}
                      onKeyDown={(e) => {
                        if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                          e.preventDefault();
                          setOpen(expanded ? null : m.name);
                        }
                      }}
                    >
                      <td className="logo middle" onClick={(e) => e.stopPropagation()}>
                        <LogoButton model={m} onEdit={() => setEditing(m)} />
                      </td>
                      <td className="middle">
                        <div className="hub-model-line">
                          <span className="hub-name clip" title={displayName(m) === m.name ? m.name : `${displayName(m)} (${m.name})`}>
                            {displayName(m)}
                          </span>
                          {m.target && (
                            <span className="alias-icon" role="img" aria-label={`Alias of ${m.target}`} title={`Alias of ${m.target}`}>
                              <AliasIcon />
                            </span>
                          )}
                          <CopyButton text={m.name} label={`Copy ${m.name}`} />
                        </div>
                      </td>
                      <td className="middle">
                        <div className="hub-tile-icons">
                          <ModeIcon mode={m.kind === "router" ? "router" : m.mode} />
                          {capabilitiesOf(m).length > 0 && <CapabilityIcons m={m} picked={caps} onPick={toggleCap} />}
                        </div>
                        <CustomCapabilities names={m.custom_capabilities} picked={caps} onPick={toggleCap} />
                      </td>
                      <td>
                        <div className="hub-row-stats">
                          <ModelStats model={m} speedSlot />
                        </div>
                      </td>
                      <td className="num">
                        <div className="stat-pairs num">
                          <span title={m.max_input_tokens ? `${m.max_input_tokens.toLocaleString()} input tokens` : "Unknown"}>
                            {m.max_input_tokens ? compact(m.max_input_tokens) : "–"}
                          </span>
                          <span className="muted small">context</span>
                          <span title={m.max_output_tokens ? `${m.max_output_tokens.toLocaleString()} output tokens` : "Unknown"}>
                            {m.max_output_tokens ? compact(m.max_output_tokens) : "–"}
                          </span>
                          <span className="muted small">output</span>
                        </div>
                      </td>
                      <td className="num">
                        <PriceSummary model={m} />
                      </td>
                      <td className="actions middle" onClick={(e) => e.stopPropagation()}>
                        <div className="hub-tile-actions">
                          <PlayButton model={m.name} keyId={keyId} />
                        </div>
                      </td>
                    </tr>
                    {expanded && (
                      <tr className="child-row">
                        <td colSpan={7}>
                          <HubDetails model={m} options={options} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
              {hub && total > 0 && !visible.length && (
                <tr>
                  <td colSpan={7} className="empty">
                    No model matches the filter.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
      {editing && (
        <MetadataForm
          model={editing}
          vendors={knownVendors}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setEditing(null);
            await load();
          }}
        />
      )}
    </>
  );
}

/** A price for a tile: "$3", "$0.8–3". */
const dollars = (values: number[]) => (values.length ? `$${range(values)}` : "–");

/** A tile's prices on one line, by the model's mode: input and output per 1M tokens, input alone
 *  for embeddings, per 1K searches for rerank. The cached input price is in the tooltip. */
function TilePrice({ model: m }: { model: HubModel }) {
  const ps = m.deployments.map((d) => d.prices);
  const of = (pick: (p: HubPrices) => number | undefined) => dollars(ps.map(pick).filter((v): v is number => v != null));
  if (m.mode === "rerank") {
    return (
      <div className="hub-tile-price small">
        <span className="mono">{of((p) => p.per_k_searches)}</span> / 1K searches
      </div>
    );
  }
  const audio = audioPrice(m);
  if (audio) {
    return (
      <div className="hub-tile-price small">
        <span className="mono">{of(audio.of)}</span> {audio.unit.replace(/^per /, "/ ")}
      </div>
    );
  }
  const cached = m.mode === "embedding" ? "–" : of((p) => p.cache_read);
  return (
    <div className="hub-tile-price small" title={cached !== "–" ? `Cached input ${cached} / 1M` : undefined}>
      <span className="mono">{of((p) => p.input)}</span> in
      {m.mode !== "embedding" && (
        <>
          {" · "}
          <span className="mono">{of((p) => p.output)}</span> out
        </>
      )}{" "}
      / 1M
    </div>
  );
}

/** A success rate: "100%", "99.95%", "87.5%". */
function percent(ok: number, all: number): string {
  const p = (100 * ok) / all;
  return p === 100 ? "100%" : `${+p.toFixed(p >= 99 ? 2 : 1)}%`;
}

/** An hour's share of errors as a tone: none, a few (up to 5%), or more. */
function hourTone(requests: number, errors: number): string {
  if (!requests) return "idle";
  if (!errors) return "good";
  return errors / requests <= 0.05 ? "warning" : "critical";
}

const NO_HOURS: [number, number][] = Array.from({ length: 24 }, () => [0, 0]);

/** The last 24 hours as one bar per hour, coloured by its errors. */
function HourBar({ stats }: { stats?: HubStats }) {
  const hour = 3_600_000;
  const now = Math.floor(Date.now() / hour) * hour;
  const hours = stats?.hours ?? NO_HOURS;
  const time = (i: number) => new Date(now - (hours.length - 1 - i) * hour).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return (
    <span
      className="status-bar"
      role="img"
      aria-label={
        stats?.requests ? `${stats.errors} of ${stats.requests} requests failed in the last 24 hours` : "No requests in the last 24 hours"
      }
    >
      {hours.map(([requests, errors], i) => (
        <span
          key={i}
          className={`status-hour ${hourTone(requests, errors)}`}
          title={
            requests ? `${time(i)}: ${requests.toLocaleString()} requests, ${errors.toLocaleString()} failed` : `${time(i)}: no requests`
          }
        />
      ))}
    </span>
  );
}

/** The hour bar with the success rate above it. */
function StatusBar({ stats }: { stats?: HubStats }) {
  return (
    <div className="hub-status">
      <span className="hub-stat-label">Status</span>
      <span className="hub-stat-value">{stats?.requests ? percent(stats.requests - stats.errors, stats.requests) : "–"}</span>
      <HourBar stats={stats} />
    </div>
  );
}

/** Output tokens per second: "239 t/s", "42.5 t/s". */
const speed = (tps?: number) => (tps != null ? `${tps.toFixed(tps >= 100 ? 0 : 1)} t/s` : undefined);

/** How a model ran in the last 24 hours: its status bar, latency and, for chat models, speed. In the list,
 *  `speedSlot` keeps the speed's place for other models so the columns line up from row to row. */
function ModelStats({ model: m, speedSlot }: { model: HubModel; speedSlot?: boolean }) {
  const s = m.stats;
  return (
    <>
      <StatusBar stats={s} />
      <div className="hub-stat" title="Median latency of the successful requests in the last 24 hours">
        <span className="hub-stat-label">Latency</span>
        <span className="hub-stat-value">{ms(s?.p50_latency_ms)}</span>
      </div>
      {m.mode === "chat" ? (
        <div className="hub-stat" title="Output tokens per second while generating, in the last 24 hours">
          <span className="hub-stat-label">Speed</span>
          <span className="hub-stat-value">{speed(s?.tokens_per_second) ?? "–"}</span>
        </div>
      ) : (
        speedSlot && <div className="hub-stat" aria-hidden="true" />
      )}
    </>
  );
}

/** A model's vendor logo, which opens the editor for its name, vendor and description. */
export function LogoButton({ model: m, onEdit }: { model: ModelInfo; onEdit: () => void }) {
  const vendor = m.vendor ?? "";
  return (
    <button
      type="button"
      className="logo-edit"
      aria-label={`Edit ${displayName(m)}`}
      title={vendor ? `${vendor}: edit the model` : "Edit the model"}
      onClick={onEdit}
    >
      <VendorLogo vendor={vendor} fallback={m.name} />
    </button>
  );
}

/** A model as a card: who makes it (its logo, which edits it), what it can do, what it
 *  costs, and how it ran today. */
function ModelTile({
  model: m,
  keyId,
  caps,
  onCap,
  onEdit,
}: {
  model: HubModel;
  /** The hub's key, to try the model as. */
  keyId: string;
  caps: string[];
  onCap: (path: string) => void;
  onEdit: () => void;
}) {
  const name = displayName(m);
  const s = m.stats;
  return (
    <article className="card hub-tile">
      <div className="hub-tile-head">
        <LogoButton model={m} onEdit={onEdit} />
        <div className="hub-tile-title">
          <div className="hub-tile-name">
            <div className="hub-name clip" title={name === m.name ? name : `${name} (${m.name})`}>
              {name}
            </div>
            <CopyButton text={m.name} label={`Copy ${m.name}`} />
          </div>
          <div className="hub-tile-icons">
            <ModeIcon mode={m.kind === "router" ? "router" : m.mode} />
            {capabilitiesOf(m).length > 0 && <CapabilityIcons m={m} picked={caps} onPick={onCap} />}
          </div>
        </div>
        <div className="hub-tile-actions">
          <PlayButton model={m.name} keyId={keyId} />
        </div>
      </div>
      {m.target && (
        <p className="hub-tile-alias small">
          <span className="alias-icon" aria-hidden="true">
            <AliasIcon />
          </span>
          Alias of <span className="mono">{m.target}</span>
        </p>
      )}
      <div className="hub-tile-facts small">
        {m.max_input_tokens != null && m.max_input_tokens === m.max_output_tokens ? (
          <span title={`${m.max_input_tokens.toLocaleString()} input and output tokens`}>
            {compact(m.max_input_tokens)} context &amp; output
          </span>
        ) : (
          (m.max_input_tokens != null || m.max_output_tokens != null) && (
            <span>
              {[
                m.max_input_tokens != null && (
                  <span key="in" title={`${m.max_input_tokens.toLocaleString()} input tokens`}>
                    {compact(m.max_input_tokens)} context
                  </span>
                ),
                m.max_output_tokens != null && (
                  <span key="out" title={`${m.max_output_tokens.toLocaleString()} output tokens`}>
                    {compact(m.max_output_tokens)} output
                  </span>
                ),
              ]
                .filter(Boolean)
                .flatMap((s, i) => (i ? [" · ", s] : [s]))}
            </span>
          )
        )}
        <TagList tags={m.tags} />
        <CustomCapabilities names={m.custom_capabilities} picked={caps} onPick={onCap} />
      </div>
      <TilePrice model={m} />
      <div className="hub-tile-foot">
        {s?.requests ? (
          <>
            <HourBar stats={s} />
            <span className="hub-tile-stats mono small" title="Success rate, median latency and output speed in the last 24 hours">
              {[
                percent(s.requests - s.errors, s.requests),
                s.p50_latency_ms != null && ms(s.p50_latency_ms),
                m.mode === "chat" && speed(s.tokens_per_second),
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </>
        ) : (
          <span className="muted small">No requests in 24h</span>
        )}
      </div>
    </article>
  );
}

/** A model's deployments, one row each with what it charges, in the order requests try them. */
function HubDetails({ model: m, options }: { model: HubModel; options: PriceOption[] }) {
  const chat = m.mode === "chat";
  const router = m.kind === "router";
  // Some deployments serve only when the first-choice ones fail.
  const fallback = options.some((o) => !o.firstChoice);
  const facts = [
    m.target && (
      <span key="alias">
        Alias of <span className="mono">{m.target}</span>
      </span>
    ),
    router && m.routes?.length && <span key="routes">Routes to {m.routes.join(", ")}</span>,
    m.retires && <span key="retires">Retires {m.retires}</span>,
  ].filter(Boolean);
  return (
    <div className="hub-details">
      {m.metadata.description && <p className="hub-description">{m.metadata.description}</p>}
      {facts.length > 0 && <p className="small hub-facts">{facts}</p>}
      <h4>{options.length > 1 ? `Deployments: ${options.length} prices` : "Deployments"}</h4>
      {options.length > 1 && (
        <p className="muted small">
          {router
            ? "The router picks one of its models for each request, so the price depends on that model and on which of its deployments serves it."
            : fallback
              ? "Requests go to the first-choice deployments (lowest priority) by weight and fail over to the others, so the price depends on which one serves it."
              : "Requests are spread across the deployments by weight, so the price depends on which one serves it."}
        </p>
      )}
      <table className="detail-table">
        <thead>
          <tr>
            <th>Provider</th>
            <th>Upstream model</th>
            {router && <th>Model</th>}
            <th>{m.deployments.some((d) => d.custom_capabilities.length) ? "Tags and capabilities" : "Tags"}</th>
            <th className="num">Priority</th>
            <th className="num">Weight</th>
            {m.mode === "rerank" && <th className="num">Per 1K searches</th>}
            {m.mode === "transcription" && <th className="num">Per minute</th>}
            {m.mode === "speech" ? <th className="num">Per 1M characters</th> : <th className="num">Input</th>}
            {m.mode !== "embedding" && m.mode !== "rerank" && m.mode !== "speech" && <th className="num">Output</th>}
            {chat && <th className="num">Cache read</th>}
            {chat && <th className="num">Cache write</th>}
            {chat && searches(m) && <th className="num">Per 1K web searches</th>}
          </tr>
        </thead>
        <tbody>
          {m.deployments.map((d) => (
            <Fragment key={d.id}>
              <tr>
                <td>{PROVIDER_LABEL[d.provider] ?? d.provider}</td>
                <td className="mono">{d.upstream_model}</td>
                {router && <td className="mono">{d.model}</td>}
                <td>
                  <TagList tags={d.tags} capabilities={d.custom_capabilities} empty="–" />
                </td>
                <td className="num" title={fallback && d.first_choice ? "First choice" : undefined}>
                  {d.priority}
                </td>
                <td className="num">{d.weight}</td>
                {m.mode === "rerank" && <td className="num">{price(d.prices.per_k_searches)}</td>}
                {m.mode === "transcription" && <td className="num">{price(d.prices.per_audio_minute)}</td>}
                {m.mode === "speech" ? (
                  <td className="num">{price(d.prices.per_m_characters)}</td>
                ) : (
                  <td className="num">{price(d.prices.input)}</td>
                )}
                {m.mode !== "embedding" && m.mode !== "rerank" && m.mode !== "speech" && <td className="num">{price(d.prices.output)}</td>}
                {chat && <td className="num">{price(d.prices.cache_read)}</td>}
                {chat && <td className="num">{price(d.prices.cache_write)}</td>}
                {chat && searches(m) && <td className="num">{d.prices.per_k_searches ? price(d.prices.per_k_searches) : "–"}</td>}
              </tr>
              {/* Long-context prices in the same columns, on a row of their own after their threshold. */}
              {chat && d.prices.long_context_threshold != null && (
                <tr className="long-prices">
                  <td
                    colSpan={router ? 6 : 5}
                    className="num muted small"
                    title={`Above ${d.prices.long_context_threshold.toLocaleString()} input tokens`}
                  >
                    &gt; {compact(d.prices.long_context_threshold)}
                  </td>
                  <td className="num">{price(d.prices.long_input)}</td>
                  <td className="num">{price(d.prices.long_output)}</td>
                  <td className="num">{price(d.prices.long_cache_read)}</td>
                  <td className="num">{price(d.prices.long_cache_write)}</td>
                  {searches(m) && <td />}
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** A model's display name, vendor and description. Other metadata fields are kept as they are. */
export function MetadataForm({
  model,
  vendors,
  onClose,
  onSaved,
}: {
  model: ModelInfo;
  vendors: string[];
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [name, setName] = useState(model.metadata.display_name ?? "");
  // Without one yet, a guess from the model's names; the form shows it before it is saved.
  const [vendor, setVendor] = useState(model.metadata.vendor ?? model.vendor ?? "");
  const [otherVendor, setOtherVendor] = useState("");
  const [description, setDescription] = useState(model.metadata.description ?? "");
  const vendorOptions = [...new Set([...VENDORS, ...vendors, ...(vendor ? [vendor] : [])])].sort((a, b) => a.localeCompare(b));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    setBusy(true);
    try {
      const { display_name: _n, vendor: _v, description: _d, ...rest } = model.metadata;
      // A vendor typed in Other counts without Enter too.
      const chosen = otherVendor.trim() || vendor.trim();
      const metadata: ModelMetadata = {
        ...rest,
        ...(name.trim() && { display_name: name.trim() }),
        ...(chosen && { vendor: chosen }),
        ...(description.trim() && { description: description.trim() }),
      };
      await api("/model-metadata", { method: "PUT", json: { model: model.name, metadata } });
      await onSaved();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <Modal
      title={`Describe ${model.name}`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy} onClick={submit}>
            Save
          </Button>
        </>
      }
    >
      <ErrorBanner error={error} onDismiss={() => setError(null)} />
      <div className="form">
        <TextInput
          caption="Display name"
          hint="A simpler name for people, such as Claude Opus. Clients still send the model name."
          value={name}
          maxLength={100}
          onChange={(e) => setName(e.target.value)}
          placeholder={model.name}
          autoFocus
        />
        <Select
          caption="Vendor"
          hint={
            model.metadata.vendor || !vendor
              ? "Who makes the model, such as Anthropic or Google; not who hosts it."
              : "Who makes the model, such as Anthropic or Google; not who hosts it. Suggested from the model's name: check it before saving."
          }
          value={vendor}
          onChange={setVendor}
          options={[{ value: "", label: "None" }, ...vendorOptions.map((v) => ({ value: v, label: v }))]}
          footer={
            <div className="select-other">
              <TextInput
                caption="Other"
                value={otherVendor}
                maxLength={100}
                onChange={(e) => setOtherVendor(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && otherVendor.trim()) {
                    e.preventDefault();
                    setVendor(otherVendor.trim());
                    setOtherVendor("");
                  }
                }}
                placeholder="type any vendor"
              />
            </div>
          }
        />
        <TextArea
          caption="Description"
          hint="What the model is good at and what it can do: its strengths, inputs it takes, and when to pick it."
          rows={6}
          maxLength={4000}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="e.g. Strongest reasoning and coding; reads images and PDFs. Slower and pricier than Sonnet."
        />
      </div>
    </Modal>
  );
}
