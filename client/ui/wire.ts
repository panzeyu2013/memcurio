/**
 * Wire vocabulary of the browser memory UI (G5/G6).
 *
 * The host serves these over the same-origin prefix route
 * (src/plugin/ui-transport.ts); the delta shapes mirror
 * `src/services/projector.ts` ProjectedDelta, and the snapshot is the
 * `WorkbenchSnapshot` subset the indicator consumes. No `@deepseek-ai/*`
 * import: the shipped bundle stays react-only at runtime (pack:check purity).
 *
 * @module
 */

/** Same-origin route prefix; duplicated verbatim in the host transport. */
export const UI_BASE_PATH = "/memcurio";

/** Boot-payload global the host renders into the SPA index. */
export const UI_BOOT_GLOBAL = "__MEMCURIO_UI__";

export interface UiBootConfig {
  basePath?: string;
  token?: string;
}

/**
 * Read the host-provided boot payload ({ basePath, token }); undefined when
 * the served index lacks it. Without a token the caller must NOT touch the
 * routes: the host requires one and the UI stays off instead of 401-looping.
 */
export function readBootConfig(): UiBootConfig | undefined {
  const value = (globalThis as { [key: string]: unknown })[UI_BOOT_GLOBAL];
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as { basePath?: unknown; token?: unknown };
  return {
    ...(typeof record.basePath === "string" && record.basePath !== "" ? { basePath: record.basePath } : {}),
    ...(typeof record.token === "string" && record.token !== "" ? { token: record.token } : {}),
  };
}

/**
 * The chamber desktop shell hosts N instances in ONE document and gives every
 * client plugin a per-entry base path through `ctx.get('chamberBasePath')`
 * (e.g. `/api/i/<sourceId>`). The page-global boot payload belongs to the
 * page, not necessarily to the entry asking, so a chamber entry must prefix
 * every host route with this base. Absent on a native dsh page, where the
 * boot payload's own base is authoritative.
 */
export function chamberBasePathOf(ctx: unknown): string | undefined {
  try {
    const get = (ctx as { get?: (name: string) => unknown } | null | undefined)?.get;
    const value = typeof get === "function" ? get.call(ctx, "chamberBasePath") : undefined;
    return typeof value === "string" && value !== "" ? value : undefined;
  } catch {
    // A ctx without the chamber contract (native dsh page, partial test double)
    // is simply not a chamber entry: no fallback base, never a throw.
    return undefined;
  }
}

/** Join a base with an instance-internal route prefix, tolerating either slash. */
export function joinBasePath(basePath: string, inner: string): string {
  const head = basePath.endsWith("/") ? basePath.slice(0, -1) : basePath;
  const tail = inner.startsWith("/") ? inner : `/${inner}`;
  return `${head}${tail}`;
}

/**
 * Effective UI base for one ctx.
 *
 * A native dsh page serves its own route prefix (the boot payload's base, or
 * the default); a chamber entry reaches its instance only through the
 * per-entry control-plane base, so the instance-internal prefix must ride on
 * top of it. Keeping this in one function is what stops the two call sites
 * (settings inventory, live transport) from disagreeing about the origin.
 */
export function resolveUiBasePath(
  innerBasePath: string | undefined,
  chamberBasePath: string | undefined,
): string {
  const inner = innerBasePath === undefined || innerBasePath === "" ? UI_BASE_PATH : innerBasePath;
  return chamberBasePath === undefined ? inner : joinBasePath(chamberBasePath, inner);
}

/** The injected `globalThis["__MEMCURIO_UI__"] = {...}</script>` row, exactly as
 *  `dsh-host-webserver` renders a global injection (JSON-encoded name/value). */
function bootPayloadPattern(): RegExp {
  const name = JSON.stringify(UI_BOOT_GLOBAL).replaceAll(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`globalThis\\[${name}\\]\\s*=\\s*(\\{.*?\\})\\s*<\\/script>`, "su");
}

/**
 * Parse the boot payload out of a served index document. The host renders it
 * as a structured `globalThis` injection row; anything else (a cached or
 * rewritten index, another plugin's row) reads as "no payload", never a throw.
 */
export function parseBootPayload(html: string): UiBootConfig | undefined {
  const match = bootPayloadPattern().exec(html);
  if (match === null) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(match[1] as string);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as { basePath?: unknown; token?: unknown };
  const payload: UiBootConfig = {
    ...(typeof record.basePath === "string" && record.basePath !== "" ? { basePath: record.basePath } : {}),
    ...(typeof record.token === "string" && record.token !== "" ? { token: record.token } : {}),
  };
  return payload.basePath === undefined && payload.token === undefined ? undefined : payload;
}

/** One entry's boot payload, memoized for the page lifetime (the token is
 *  process-scoped and constant while the served index is unchanged). */
const bootPayloadCache = new Map<string, UiBootConfig>();
/** In-flight reads, so a burst of panels shares one request. */
const bootPayloadInflight = new Map<string, Promise<UiBootConfig | undefined>>();
/** A wedged proxy must not leave the settings panel loading forever. */
const BOOT_PAYLOAD_TIMEOUT_MS = 10_000;

/**
 * Read the boot payload of the instance behind `chamberBasePath` by fetching
 * its served index through the per-entry proxy. Needed because the chamber
 * page never carries the instance's `globalThis` injection; a native page has
 * the payload locally and never calls this. An index that serves no row (or a
 * row without a token) resolves `undefined`; a transport failure, timeout or
 * non-OK response throws, so the caller can tell a retryable outage from a
 * deployment that simply has no payload for this entry.
 */
export async function fetchUiBootPayload(
  chamberBasePath: string,
  fetchImpl: typeof fetch = fetch,
  timeoutMs: number = BOOT_PAYLOAD_TIMEOUT_MS,
): Promise<UiBootConfig | undefined> {
  const cached = bootPayloadCache.get(chamberBasePath);
  if (cached !== undefined) return cached;
  const inflight = bootPayloadInflight.get(chamberBasePath);
  if (inflight !== undefined) return inflight;
  const request = (async (): Promise<UiBootConfig | undefined> => {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);
    try {
      const response = await fetchImpl(joinBasePath(chamberBasePath, "/"), {
        cache: "no-store",
        credentials: "same-origin",
        headers: { accept: "text/html" },
        signal: controller.signal,
      });
      // A served-but-unreadable index is "absent" (no payload for this entry);
      // a transport/method failure is thrown so the caller can distinguish a
      // retryable outage from a deployment without the payload.
      if (!response.ok) throw new Error(`memcurio boot payload: ${String(response.status)}`);
      const payload = parseBootPayload(await response.text());
      if (payload?.token !== undefined) bootPayloadCache.set(chamberBasePath, payload);
      return payload;
    } finally {
      clearTimeout(timer);
    }
  })();
  bootPayloadInflight.set(chamberBasePath, request);
  const settle = (): void => {
    if (bootPayloadInflight.get(chamberBasePath) === request) bootPayloadInflight.delete(chamberBasePath);
  };
  request.then(settle, settle);
  return request;
}

/** Drop one entry's memoized payload. A restarted instance mints a new token,
 *  so a refused read must not keep replaying the old one. */
export function invalidateUiBootPayload(chamberBasePath: string): void {
  bootPayloadCache.delete(chamberBasePath);
  bootPayloadInflight.delete(chamberBasePath);
}

export interface UiInjectDelta {
  kind: "inject-updated";
  sessionId: string;
  staticText?: string;
  budgetTokens?: number;
  duplicate: boolean;
}

export interface UiUsageDelta {
  kind: "usage-tick";
  sessionId: string;
  rolloutKey: string;
  count: number;
}

export interface UiCitationDelta {
  kind: "citation";
  sessionId: string;
  rolloutKeys: string[];
}

export interface UiEvidenceDelta {
  kind: "evidence";
  sessionId: string;
  partId: string;
  itemKind: string;
  text?: string;
}

export interface UiPruneDelta {
  kind: "compaction-prune";
  sessionId: string;
  seqs: number[];
}

export interface UiQueueDelta {
  kind: "queue-updated";
  sessionId?: string;
  jobId: string;
  status: string;
  attempts: number;
  lastError?: string;
}

export interface UiMemoryListDelta {
  kind: "memory-list-updated";
  sessionId?: string;
  rolloutKey?: string;
  updateKind: "rollout" | "consolidation" | "note";
}

export interface UiReceiptDelta {
  kind: "receipt";
  time: number;
  action: string;
  object?: string;
  detail: string;
}

export interface UiSnapshotReadyDelta {
  kind: "snapshot-ready";
  sessionId: string;
}

export type UiDelta =
  | UiInjectDelta
  | UiUsageDelta
  | UiCitationDelta
  | UiEvidenceDelta
  | UiPruneDelta
  | UiQueueDelta
  | UiMemoryListDelta
  | UiReceiptDelta
  | UiSnapshotReadyDelta;

/** Closed host union with the fields the store actually reads. */
export function isUiDelta(value: unknown): value is UiDelta {
  if (typeof value !== "object" || value === null) return false;
  const delta = value as Record<string, unknown>;
  switch (delta.kind) {
    case "inject-updated":
      return typeof delta.sessionId === "string" && typeof delta.duplicate === "boolean";
    case "receipt":
      // A malformed receipt must never poison a whole frame: the store builds
      // a Date from `time`, so the numeric shape is part of the contract.
      return typeof delta.time === "number" && Number.isFinite(delta.time) && typeof delta.action === "string" && typeof delta.detail === "string";
    case "usage-tick":
      return typeof delta.sessionId === "string" && typeof delta.rolloutKey === "string";
    case "citation":
      return typeof delta.sessionId === "string" && Array.isArray(delta.rolloutKeys);
    case "evidence":
      return typeof delta.sessionId === "string" && typeof delta.partId === "string" && typeof delta.itemKind === "string";
    case "compaction-prune":
      return typeof delta.sessionId === "string" && Array.isArray(delta.seqs);
    case "queue-updated":
      return (
        typeof delta.jobId === "string" &&
        typeof delta.status === "string" &&
        typeof delta.attempts === "number" &&
        Number.isFinite(delta.attempts)
      );
    case "memory-list-updated":
      return delta.updateKind === "rollout" || delta.updateKind === "consolidation" || delta.updateKind === "note";
    case "snapshot-ready":
      return typeof delta.sessionId === "string";
    default:
      return false;
  }
}

export interface UiInjectionSnapshot {
  staticSummary?: string;
  readGuide?: string;
}

export interface UiReceiptRow {
  seq: number;
  time: string;
  action: string;
  object?: string;
  detail: string;
  writePath: boolean;
  id?: string;
  ok?: boolean;
  error?: string;
  target?: string;
  sessionId?: string;
}

export interface UiSnapshot {
  at: string;
  store: { id: string; label?: string; root: string; isolated: boolean; sessionId?: string };
  injection: UiInjectionSnapshot;
  receipts: UiReceiptRow[];
  settings?: { injectBudgetTokens?: number; maxInjectTokens?: number; dataRoot?: string; version?: string };
}

export interface UiSnapshotResponse {
  seq: number;
  snapshot: UiSnapshot;
}

export interface UiEventFrame {
  seq: number;
  /** Store root the frame belongs to (host attribution; absent on old hosts). */
  root?: string;
  deltas: UiDelta[];
}

export function isUiSnapshotResponse(value: unknown): value is UiSnapshotResponse {
  if (typeof value !== "object" || value === null) return false;
  const record = value as { seq?: unknown; snapshot?: unknown };
  // A missing seq would make `undefined < n` false and silently disable the
  // client's stale-snapshot guard — require the number.
  if (typeof record.seq !== "number" || !Number.isFinite(record.seq)) return false;
  const snapshot = record.snapshot;
  if (typeof snapshot !== "object" || snapshot === null) return false;
  // The store face is dereferenced by the transport (`store.root`) and the
  // model (`store.id`): a malformed shape must be rejected here instead of
  // throwing a TypeError inside every refresh/poll tick.
  const store = (snapshot as { store?: unknown }).store;
  if (typeof store !== "object" || store === null) return false;
  const storeRecord = store as { id?: unknown; root?: unknown };
  if (typeof storeRecord.id !== "string" || typeof storeRecord.root !== "string") return false;
  const receipts = (snapshot as { receipts?: unknown }).receipts;
  const injection = (snapshot as { injection?: unknown }).injection;
  return Array.isArray(receipts) && typeof injection === "object" && injection !== null;
}

export function isUiEventFrame(value: unknown): value is UiEventFrame {
  if (typeof value !== "object" || value === null) return false;
  const record = value as { seq?: unknown; root?: unknown; deltas?: unknown };
  if (typeof record.seq !== "number" || !Number.isFinite(record.seq) || !Array.isArray(record.deltas)) return false;
  return record.root === undefined || typeof record.root === "string";
}
