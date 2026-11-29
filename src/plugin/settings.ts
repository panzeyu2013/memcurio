/**
 * DSH settings integration: the `memcurio` profile entry.
 *
 * DSH 0.1.7 moved settings onto the Loader configuration surface: a plugin's
 * exported `Config` schema IS its settings namespace (keyed by the profile
 * entry id), fields marked `.volatile()` are editable live without a remount,
 * and the running plugin reads them from the `Volatile` references the Loader
 * hands to `apply`. The pre-0.1.7 namespace registry
 * (`ctx.settings.installSection` + `<DSH home>/settings.yaml`) is gone: edits
 * land in the active profile patch through the config editor and resolve
 * through the normal Loader config path.
 *
 * Preserved semantics:
 * - the composition base is the profile config; an explicit value in the
 *   active profile patch is the user override the panel badges;
 * - `scope` applies to new sessions, `registerTools` needs a restart (a
 *   volatile write never re-runs `apply`), everything else applies live;
 * - a lone provider/model half is refused before persistence (resolution
 *   guard) and fails the plugin load when hand-edited into a profile;
 * - `root` is deployment data location: non-volatile, so the settings form
 *   never exposes it.
 *
 * This package ships its own browser panel (`settings.section`), so the
 * auto-generated page for the entry is suppressed when the settings service is
 * composed. The service is optional: without it the plugin keeps its full
 * runtime behavior and simply has no configuration page.
 */
import type { Context, Volatile } from "@deepseek-ai/cordis";
import Schema from "@deepseek-ai/schemastery";
import type {} from "@deepseek-ai/dsh-settings";

import type { SearchBackendKind } from "../core/search-backend.js";

import { normalizeWorkspaceOverrides, type WorkspaceOverrides } from "./workspace-policy.js";

/** Settings namespace: the profile entry id carried by this package's patch. */
export const SETTINGS_NAMESPACE = "memcurio";

/** Resolved settings value (composition base merged with the profile override). */
export interface MemcurioSettings {
  scope: "workspace" | "global";
  injectContext: boolean;
  registerTools: boolean;
  injectBudgetTokens?: number;
  provider?: string;
  model?: string;
  /** Lifecycle GC: minimum idle age (days, fractional allowed; 0.5 = 12h)
   *  of an orphan store before quarantine. 0 disables reclamation. */
  storeRetentionDays: number;
  /** How long a quarantined store stays restorable before it is purged. */
  storeTrashDays: number;
  /** A10 write-approval cadence (rendered by the settings panel, review R2-6). */
  writeApproval: WriteApprovalMode;
  /** A11 subagent extraction policy (rendered by the settings panel). */
  subagentExtraction: SubagentExtractionMode;
  /** B5 retrieval backend: `lexical` is the reference full-scan path (the
   *  default), `fts5` answers from the derived token index. */
  searchBackend: SearchBackendMode;
}

/** B5 retrieval backend selection; the CLI/MCP tools stay on `lexical` unless
 *  the operator opts into the index. */
export type SearchBackendMode = SearchBackendKind;

/** A10 write-approval cadence for memory notes. */
export type WriteApprovalMode = "off" | "once-per-window" | "always";
/** A11 extraction policy for subagent sessions. */
export type SubagentExtractionMode = "keep" | "skip";

/** Plugin entry config. The Loader hands `apply` a resolved object whose
 *  editable fields are stable `Volatile` references (a settings write is
 *  observed without a remount); plain values are accepted too, for direct
 *  `apply` calls and test compositions. `root` is deployment-owned, never
 *  volatile, and therefore absent from the settings form. */
export interface Config {
  root?: string;
  scope?: Volatile<"workspace" | "global"> | "workspace" | "global";
  injectContext?: Volatile<boolean> | boolean;
  registerTools?: Volatile<boolean> | boolean;
  injectBudgetTokens?: Volatile<number | undefined> | number;
  provider?: Volatile<string | undefined> | string;
  model?: Volatile<string | undefined> | string;
  storeRetentionDays?: Volatile<number> | number;
  storeTrashDays?: Volatile<number> | number;
  /** Default for workspaces without an explicit override. Real workspaces are
   *  ON by default; no-cwd is a separate shared bucket and stays OFF unless
   *  explicitly enabled. */
  defaultWorkspaceEnabled?: Volatile<boolean> | boolean;
  /** Per-workspace overrides keyed by canonical path (or the reserved
   *  `no-cwd` key). Object shape leaves room for future per-workspace fields. */
  workspaceOverrides?: Volatile<WorkspaceOverrides> | WorkspaceOverrides;
  /** Reclamation scope: all (default) also reclaims stores whose workspace
   *  lived elsewhere; dsh-home keeps the orphan tier inside the DSH worktrees
   *  tree. Deployment level (not rendered by the panel), like root. */
  storeGcScope?: "dsh-home" | "all";
  /** Reclaim stores that never produced memory content once idle this many
   *  hours (default 3; 0 disables the tier). Profile level. */
  storeEmptyStoreHours?: number;
  /** Steady-state sweep cadence in ms (profile level; tests and tuning). */
  storeSweepIntervalMs?: number;
  /** How often the plugin may ask the host for a memory-WRITE approval (A10):
   *  - `off` — never ask; additive remember writes proceed with a self-audit,
   *    destructive forget/update writes fail closed;
   *  - `once-per-window` (default) — ask at most once per context window and
   *    reuse the answer for that window (host audit stays 1/window);
   *  - `always` — ask on every write: remember asks but additive denial still
   *    fails the call, destructive asks every time. */
  writeApproval?: Volatile<WriteApprovalMode> | WriteApprovalMode;
  /** A11: whether a subagent session's conversation is fed to Phase-1
   *  extraction. Default `keep` (same behavior as a top-level session); `skip`
   *  stops collecting message/tool evidence for child sessions so their turns
   *  never become rollout summaries. Static injection and the memory tools are
   *  unaffected. */
  subagentExtraction?: Volatile<SubagentExtractionMode> | SubagentExtractionMode;
  /** B5 retrieval backend. Volatile like the other behavior switches: a
   *  committed settings write applies to the next search without a remount. */
  searchBackend?: Volatile<SearchBackendMode> | SearchBackendMode;
}

const entrySchema = Schema.object({
  root: Schema.string(),
  scope: Schema.union(["workspace", "global"] as const).default("workspace").volatile(),
  injectContext: Schema.boolean().default(true).volatile(),
  registerTools: Schema.boolean().default(true).volatile(),
  injectBudgetTokens: Schema.number().step(1).min(128).volatile(),
  provider: Schema.string().volatile(),
  model: Schema.string().volatile(),
  // Reclamation is on by default; an explicit 0 disables either tier. The
  // trash window keeps quarantine recoverable before purge.
  storeRetentionDays: Schema.number().step(0.5).min(0).max(3650).default(0.5).volatile(),
  storeTrashDays: Schema.number().step(1).min(0).max(3650).default(7).volatile(),
  storeGcScope: Schema.union(["dsh-home", "all"] as const).default("all"),
  storeEmptyStoreHours: Schema.number().step(1).min(0).max(8760).default(3),
  storeSweepIntervalMs: Schema.number().step(1).min(1_000).max(3_600_000).default(300_000),
  defaultWorkspaceEnabled: Schema.boolean().default(true).volatile(),
  workspaceOverrides: Schema.dict(Schema.object({ enabled: Schema.boolean() })).default({}).volatile(),
  // A10: write-approval cadence; A11: subagent extraction policy. Both are
  // live-editable (volatile) and rendered by the settings panel in the
  // advanced zone, staged in the same atomic Save plan as the other fields
  // (review R2-6: they were schema-only and therefore uneditable).
  writeApproval: Schema.union(["off", "once-per-window", "always"] as const).default("once-per-window").volatile(),
  subagentExtraction: Schema.union(["keep", "skip"] as const).default("keep").volatile(),
  // B5: retrieval backend; default lexical keeps the reference behavior.
  searchBackend: Schema.union(["lexical", "fts5"] as const).default("lexical").volatile(),
});

/** The one settings schema: the Loader validates every write with it and the
 *  settings service projects the volatile fields into the configuration form.
 *  Annotated because schemastery's inferred schema type is not portably
 *  nameable across the resolved dependency tree (TS2742); the runtime value
 *  is `entrySchema`, which resolves to the volatile-wrapped object above. */
export const Config: Schema<Config> = entrySchema as unknown as Schema<Config>;

/** Structural check for a Loader-provided volatile reference (plain values are
 *  accepted too, so a direct `apply()` call with a hand-built config works). */
function isVolatileLike(value: unknown): value is { get(): unknown } {
  return typeof value === "object" && value !== null && typeof (value as { get?: unknown }).get === "function";
}

/** Live read of one field (a volatile reference reads fresh; a plain value is
 *  accepted so a direct `apply()` with a hand-built config works). An absent
 *  reference/value reads as undefined, including the `null` the schema
 *  accepts for the optional route halves. */
function read<T>(ref: Volatile<T> | T | undefined): T | undefined {
  const value = isVolatileLike(ref) ? (ref.get() as T | undefined) : ref;
  return value == null ? undefined : value;
}

/** Public live read of one config field (used by the workspace policy gate,
 *  which must not re-normalize on every event). */
export function configField<T>(ref: Volatile<T> | T | undefined): T | undefined {
  return read(ref);
}

/** Normalized workspace-policy view. Kept separate from settingsView so the
 *  existing form contract and its exact-shape tests stay stable. */
export interface WorkspacePolicySettingsView {
  defaultEnabled: boolean;
  overrides: WorkspaceOverrides;
}

export function workspacePolicyView(config: Config): WorkspacePolicySettingsView {
  return {
    defaultEnabled: configField(config.defaultWorkspaceEnabled) !== false,
    overrides: normalizeWorkspaceOverrides(configField(config.workspaceOverrides)),
  };
}

/** One plain read of the live settings (volatile references read fresh). */
export function settingsView(config: Config): MemcurioSettings {
  const injectBudgetTokens = read(config.injectBudgetTokens);
  const provider = read(config.provider);
  const model = read(config.model);
  return {
    scope: read(config.scope) ?? "workspace",
    injectContext: read(config.injectContext) ?? true,
    registerTools: read(config.registerTools) ?? true,
    ...(injectBudgetTokens === undefined ? {} : { injectBudgetTokens }),
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    storeRetentionDays: read(config.storeRetentionDays) ?? 0.5,
    storeTrashDays: read(config.storeTrashDays) ?? 7,
    // R2-6: the panel edits these two, so the view must expose them (defaults
    // mirror the schema; a malformed value falls back instead of leaking).
    writeApproval: writeApprovalMode(config),
    subagentExtraction: subagentExtractionMode(config),
    searchBackend: searchBackendMode(config),
  };
}

/** Live A10 write-approval cadence (default once-per-window). */
export function writeApprovalMode(config: Config): WriteApprovalMode {
  const value = read(config.writeApproval);
  return value === "off" || value === "always" || value === "once-per-window" ? value : "once-per-window";
}

/** Live A11 subagent extraction policy (default keep). */
export function subagentExtractionMode(config: Config): SubagentExtractionMode {
  return read(config.subagentExtraction) === "skip" ? "skip" : "keep";
}

/** Live B5 retrieval backend (default lexical). A malformed/stale value falls
 *  back to the reference backend instead of failing every search. */
export function searchBackendMode(config: Config): SearchBackendMode {
  return read(config.searchBackend) === "fts5" ? "fts5" : "lexical";
}

/** Non-empty trimmed half of the worker route. */
function routeHalf(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** Cross-field rule the schema cannot express: a fixed worker route needs BOTH
 *  halves, and each present half must be non-empty (an empty provider would
 *  block the session-route fallback and dead-end the worker). Runs on every
 *  config resolution before a write is persisted, and on apply. */
export function assertRoutePair(settings: Pick<MemcurioSettings, "provider" | "model">): void {
  const provider = routeHalf(settings.provider);
  const model = routeHalf(settings.model);
  if ((provider === undefined) !== (model === undefined)) {
    throw new Error("memcurio: provider and model must be set together");
  }
  if (settings.provider !== undefined && provider === undefined) {
    throw new Error("memcurio: provider must be non-empty when set");
  }
  if (settings.model !== undefined && model === undefined) {
    throw new Error("memcurio: model must be non-empty when set");
  }
}

/** Pinned worker route from a resolved settings value (both halves set). */
export function pinnedRoute(settings: MemcurioSettings): { provider: string; model: string } | undefined {
  const provider = routeHalf(settings.provider);
  const model = routeHalf(settings.model);
  return provider && model ? { provider, model } : undefined;
}

/** Whether one raw route half carries a value. An absent key, `undefined` and
 *  `null` mean unset; a volatile reference is unwrapped first; a non-string (an
 *  unevaluated `!!js` expression, for instance) counts as set, because only the
 *  schema can judge it — dropping it would let a pair slip through here and
 *  fail at the next activation instead. */
function rawHalfState(value: unknown): "absent" | "empty" | "present" {
  const unwrapped = isVolatileLike(value) ? value.get() : value;
  if (unwrapped === undefined || unwrapped === null) return "absent";
  if (typeof unwrapped === "string") return unwrapped.trim() === "" ? "empty" : "present";
  return "present";
}

/** The cross-field rule over one raw candidate. `assertRoutePair` owns the
 *  resolved-value form; this form runs before the schema, so it cannot assume
 *  strings and judges presence instead. */
function assertRawRoutePair(raw: unknown): void {
  const record = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  const provider = rawHalfState(record.provider);
  const model = rawHalfState(record.model);
  if ((provider === "absent") !== (model === "absent")) {
    throw new Error("memcurio: provider and model must be set together");
  }
  if (provider === "empty") {
    throw new Error("memcurio: provider must be non-empty when set");
  }
  if (model === "empty") {
    throw new Error("memcurio: model must be non-empty when set");
  }
}

/** The dispatch continuation. cordis appends it as the last argument in every
 *  published shape; anything else is a shape we do not know and must not
 *  silently accept. */
function continuation(args: readonly unknown[]): (() => unknown) | undefined {
  const last = args[args.length - 1];
  return typeof last === "function" ? (last as () => unknown) : undefined;
}

/** Resolution guard: every LATER config resolution (a Settings page write, a
 *  profile reload) runs the cross-field route rule BEFORE the Loader commits
 *  the value, so a lone half is refused instead of persisted. The initial
 *  activation is covered by `assertRoutePair` in apply.
 *
 *  This hook IS the host's pre-write verdict: `dsh-config-editor` calls
 *  `fiber.resolveConfig(candidate)` before it writes the profile patch. Both
 *  published dispatch shapes hand the candidate to `next()` and differ only in
 *  where the owner travels:
 *
 *    cordis 4.0.6-alpha.1  `waterfall(owner, 'internal/config', raw, () => raw)`
 *                          -> listener `(raw, next)` with `this` = the owner fiber
 *    cordis 4.0.6-alpha.2  `waterfall('internal/config', owner, () => raw)`
 *                          -> listener `(owner, next)` with no receiver: the
 *                             runtime passes no thisArg, so `this` is null
 *
 *  So ownership is decided by identity — the argument list contains this fiber,
 *  or `this` is this fiber — never by shape: a config object carrying
 *  `uid`/`ctx` must not impersonate the owner. A refused candidate leaves the
 *  running config untouched, although the Loader keeps the rejected raw in
 *  `entry.options.config` (measured on both lines) until the next update.
 *
 *  Boundary: the schema, and any `.transform()` it grows, runs outside this
 *  waterfall, so the guard judges the RAW candidate. A transform that changed a
 *  half's presence would have to be mirrored here. */
export function guardConfigResolution(ctx: Context): void {
  // The listener signature is line-dependent (see above), so the registration
  // is typed structurally instead of against a per-line `Events` member.
  const listen = ctx.on as unknown as (
    name: "internal/config",
    listener: (this: unknown, ...args: unknown[]) => unknown,
  ) => unknown;
  listen.call(ctx, "internal/config", function (this: unknown, ...args: unknown[]) {
    const next = continuation(args);
    if (next === undefined) {
      // Defensive: cordis's own listener calls next() first and throws on a
      // shape without one, so this is unreachable on the published lines. It
      // exists so an unknown shape can never veto a resolution silently.
      throw new Error("memcurio: internal/config arrived without a continuation");
    }
    const resolved = next();
    const owner = ctx.fiber;
    if (!args.includes(owner) && this !== owner) return resolved;
    assertRawRoutePair(resolved);
    return resolved;
  });
}

/** Structural slice of the 0.1.7 settings service (optional dependency). */
interface SettingsServiceLike {
  configure(presentation: { auto?: boolean }, owner?: unknown): () => void;
}

export interface InstallSettingsOptions {
  /** Called after a settings commit changed the namespace, with the freshly
   *  read value. */
  onChange(next: MemcurioSettings): void;
}

/** Suppress the auto-generated page (this package ships its own panel) and
 *  report post-commit value changes. No-ops in a composition without the
 *  settings service. */
export function installMemcurioSettings(ctx: Context, config: Config, options: InstallSettingsOptions): void {
  ctx.inject(["settings"], (scoped) => {
    const settings = (scoped as unknown as { settings?: SettingsServiceLike }).settings;
    if (settings === undefined) return;
    scoped.effect(
      // The owner must be the entry fiber so the policy applies to this row
      // (the service throws for a duplicate configure on the same owner).
      () => settings.configure({ auto: false }, ctx.fiber),
      "memcurio: settings page policy",
    );
    scoped.on("settings/document-updated", (ns) => {
      if (String(ns) !== SETTINGS_NAMESPACE) return;
      options.onChange(settingsView(config));
    });
  });
}
