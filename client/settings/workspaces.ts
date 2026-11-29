/**
 * Workspace policy model for the Settings panel.
 *
 * The inventory is metadata-only (paths/labels/flags) fetched from
 * /memcurio/workspaces; the effective on/off values always come from the
 * config form snapshot, so an optimistic toggle and a concurrent external
 * edit cannot disagree about the user layer.
 *
 * @module
 */
import {
  ERROR_KEYS,
  type MemcurioSettingsController,
  type SaveOutcome,
  type SettingsErrorCode,
  type WorkspaceOverrideValue,
} from "./controller.js";
import {
  fetchUiBootPayload,
  invalidateUiBootPayload,
  readBootConfig,
  resolveUiBasePath,
  type UiBootConfig,
} from "../ui/wire.js";

export interface WorkspaceInventoryEntry {
  key: string;
  path?: string;
  label: string;
  enabled: boolean;
  explicit: boolean;
  followsDefault: boolean;
  fenced: boolean;
  hasStore: boolean;
  current: boolean;
  registered: boolean;
  missing: boolean;
  sharedStore: boolean;
}

export interface WorkspaceInventory {
  at: string;
  scope: "workspace" | "global";
  defaultEnabled: boolean;
  currentKey?: string;
  workspaces: WorkspaceInventoryEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function decodeEntry(value: unknown): WorkspaceInventoryEntry | undefined {
  if (!isRecord(value) || typeof value.key !== "string" || value.key === "") return undefined;
  return {
    key: value.key,
    ...(typeof value.path === "string" && value.path !== "" ? { path: value.path } : {}),
    label: typeof value.label === "string" && value.label !== "" ? value.label : value.key,
    enabled: value.enabled === true,
    explicit: value.explicit === true,
    // Older hosts omit the derived flags: derive followsDefault from explicit
    // and keep fenced false rather than guessing a permanent fence.
    followsDefault:
      typeof value.followsDefault === "boolean" ? value.followsDefault : value.explicit !== true,
    fenced: value.fenced === true,
    hasStore: value.hasStore === true,
    current: value.current === true,
    registered: value.registered === true,
    missing: value.missing === true,
    sharedStore: value.sharedStore === true,
  };
}

/** Decode the metadata route; malformed rows are dropped, never thrown. */
export function decodeWorkspaceInventory(raw: unknown): WorkspaceInventory | undefined {
  if (!isRecord(raw) || !Array.isArray(raw.workspaces)) return undefined;
  const workspaces = raw.workspaces.map(decodeEntry).filter((entry): entry is WorkspaceInventoryEntry => entry !== undefined);
  return {
    at: typeof raw.at === "string" ? raw.at : new Date().toISOString(),
    scope: raw.scope === "global" ? "global" : "workspace",
    defaultEnabled: raw.defaultEnabled !== false,
    ...(typeof raw.currentKey === "string" && raw.currentKey !== "" ? { currentKey: raw.currentKey } : {}),
    workspaces,
  };
}

export interface WorkspaceInventoryClient {
  load(): Promise<WorkspaceInventory>;
}

/** Raised when the entry is reachable but no usable boot payload exists for
 *  it (a native page without the page global, or a chamber index that did not
 *  yield one). The panel renders the explicit "unavailable" state instead of a
 *  retryable load error: retrying cannot conjure a token. */
export class WorkspaceInventoryUnavailableError extends Error {
  constructor() {
    super("memcurio workspaces: unavailable");
    this.name = "WorkspaceInventoryUnavailableError";
  }
}

export interface WorkspaceInventoryClientOptions {
  sessionId: () => string | undefined;
  /** Explicit overrides (tests, exotic compositions). */
  basePath?: string;
  token?: string;
  /** Chamber per-entry base (`ctx.get('chamberBasePath')`); undefined on a
   *  native dsh page. When present the instance is addressed through it, so a
   *  page-global payload belonging to another entry is never trusted blindly. */
  chamberBasePath?: string;
  /** Boot-payload resolver seam (tests); defaults to the chamber index fetch. */
  fetchBoot?: (chamberBasePath: string) => Promise<UiBootConfig | undefined>;
}

/** Create the inventory client for this entry.
 *
 *  Resolution order for `{ basePath, token }`:
 *  1. explicit options (tests, exotic compositions);
 *  2. chamber per-entry base: the instance's OWN boot payload, read from its
 *     served index through the control-plane proxy. A chamber page is one
 *     document for N instances and never carries their globals, so the page
 *     payload is deliberately NOT consulted here (no cross-entry token);
 *  3. the page-global boot payload (native dsh page).
 *
 *  Undefined only when no source can ever yield a token (native page without
 *  the payload): the panel keeps its previous default-row-only rendering.
 *  A chamber entry gets a client before the payload is read, so the panel
 *  starts in "loading" and settles in "unavailable" when the index carries no
 *  payload (a deployment fact) or in a retryable "error" when the read itself
 *  fails (a transient outage). */
export function createWorkspaceInventoryClient(
  options: WorkspaceInventoryClientOptions,
): WorkspaceInventoryClient | undefined {
  const pageBoot = readBootConfig();
  const chamberBasePath = options.chamberBasePath === "" ? undefined : options.chamberBasePath;
  const explicitToken = options.token;
  const pageToken = pageBoot?.token;
  // Native page without the injected payload: no route to call, stay off
  // (unchanged behavior — the panel shows the default row only).
  if (explicitToken === undefined && chamberBasePath === undefined && pageToken === undefined) {
    return undefined;
  }
  const explicitBoot: UiBootConfig | undefined =
    explicitToken === undefined || explicitToken === ""
      ? undefined
      : {
          ...(pageBoot ?? {}),
          ...(options.basePath === undefined ? {} : { basePath: options.basePath }),
          token: explicitToken,
        };
  return {
    async load(): Promise<WorkspaceInventory> {
      const boot =
        explicitBoot !== undefined
          ? explicitBoot
          : chamberBasePath !== undefined
            ? await (options.fetchBoot ?? fetchUiBootPayload)(chamberBasePath)
            : pageBoot;
      const resolvedToken = boot?.token;
      if (resolvedToken === undefined || resolvedToken === "") {
        throw new WorkspaceInventoryUnavailableError();
      }
      const basePath = resolveUiBasePath(options.basePath ?? boot?.basePath, chamberBasePath);
      const session = options.sessionId();
      const url =
        session === undefined || session === ""
          ? `${basePath}/workspaces`
          : `${basePath}/workspaces?session=${encodeURIComponent(session)}`;
      const response = await fetch(url, {
        cache: "no-store",
        credentials: "same-origin",
        headers: { accept: "application/json", "x-memcurio-token": resolvedToken },
      });
      if (
        (response.status === 403 || response.status === 401) &&
        chamberBasePath !== undefined &&
        options.token === undefined
      ) {
        // A restarted instance mints a new token; drop the memoized payload so
        // the panel's retry re-reads the index instead of replaying a stale one.
        invalidateUiBootPayload(chamberBasePath);
      }
      if (!response.ok) throw new Error(`memcurio workspaces: ${String(response.status)}`);
      const inventory = decodeWorkspaceInventory(await response.json());
      if (inventory === undefined) throw new Error("memcurio workspaces: malformed response");
      return inventory;
    },
  };
}

export interface WorkspaceRow extends WorkspaceInventoryEntry {
  /** Exact key to write in workspaceOverrides (host-normalized). */
  configKey: string;
  effective: boolean;
  baseEffective: boolean;
  explicit: boolean;
  fenced: boolean;
}

export type WorkspaceStatus = "loading" | "ready" | "error" | "unavailable";

export interface WorkspaceFace {
  status: WorkspaceStatus;
  /** Another settings write (any zone) is in flight. */
  busy: boolean;
  rows: WorkspaceRow[];
  defaultEnabled: boolean;
  defaultBaseEnabled: boolean;
  defaultOverridden: boolean;
  pending?: { key?: string; kind: "workspace" | "default" };
  error?: { key?: string; kind: "workspace" | "default"; code: SettingsErrorCode };
  undo?: {
    key?: string;
    kind: "workspace" | "default";
    previous: boolean;
    previousExplicit: boolean;
    applied: boolean;
  };
  savedAt?: number;
  scope: "workspace" | "global";
}

export interface WorkspaceHook {
  getSnapshot(): WorkspaceFace;
  subscribe(listener: () => void): () => void;
}

const UNDO_MS = 10_000;
const SAVED_MS = 2_000;

/** Observable workspace model over the settings controller and inventory. */
export class WorkspacePolicyModel {
  private readonly controller: MemcurioSettingsController;
  private readonly client: WorkspaceInventoryClient | undefined;
  private readonly onAccepted: ((before: number | undefined) => void) | undefined;
  private inventory: WorkspaceInventory | undefined;
  private status: WorkspaceStatus;
  private pending: WorkspaceFace["pending"];
  private error: WorkspaceFace["error"];
  private undo: WorkspaceFace["undo"];
  private savedAt: number | undefined;
  private cache: WorkspaceFace | null = null;
  private readonly listeners = new Set<() => void>();
  private unsubscribeController: (() => void) | undefined;
  private startCount = 0;
  private undoTimer: ReturnType<typeof setTimeout> | undefined;
  private savedTimer: ReturnType<typeof setTimeout> | undefined;
  private loadRequest = 0;
  private disposed = false;
  private optimistic:
    | { kind: "workspace"; key: string; value: boolean }
    | { kind: "default"; value: boolean }
    | undefined;

  constructor(
    controller: MemcurioSettingsController,
    client: WorkspaceInventoryClient | undefined,
    onAccepted?: (before: number | undefined) => void,
  ) {
    this.controller = controller;
    this.client = client;
    this.onAccepted = onAccepted;
    this.status = client === undefined ? "unavailable" : "loading";
  }

  start(): () => void {
    this.startCount += 1;
    if (this.startCount === 1) {
      this.unsubscribeController = this.controller.subscribe(() => {
        this.syncExternal();
        this.notify();
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.startCount -= 1;
      if (this.startCount === 0) {
        this.unsubscribeController?.();
        this.unsubscribeController = undefined;
      }
    };
  }

  faceHook(): WorkspaceHook {
    return {
      getSnapshot: () => this.face(),
      subscribe: (listener) => this.subscribe(listener),
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  face(): WorkspaceFace {
    if (this.cache !== null) return this.cache;
    const settings = this.controller.workspaceFace();
    const rows = this.buildRows(settings);
    const optimisticDefault = this.optimistic?.kind === "default" ? this.optimistic.value : undefined;
    this.cache = {
      status: this.status,
      busy: this.controller.busy?.() === true,
      rows,
      defaultEnabled: optimisticDefault ?? settings.defaultEnabled,
      defaultBaseEnabled: settings.baseDefaultEnabled,
      defaultOverridden: settings.defaultOverridden,
      scope: this.inventory?.scope ?? "workspace",
      ...(this.pending === undefined ? {} : { pending: this.pending }),
      ...(this.error === undefined ? {} : { error: this.error }),
      ...(this.undo === undefined ? {} : { undo: this.undo }),
      ...(this.savedAt === undefined ? {} : { savedAt: this.savedAt }),
    };
    return this.cache;
  }

  async load(): Promise<void> {
    if (this.disposed) return;
    if (this.client === undefined) {
      this.status = "unavailable";
      this.notify();
      return;
    }
    const request = ++this.loadRequest;
    this.status = "loading";
    this.error = undefined;
    this.notify();
    try {
      const inventory = await this.client.load();
      if (this.disposed || request !== this.loadRequest) return;
      this.inventory = inventory;
      this.status = "ready";
    } catch (error) {
      if (this.disposed || request !== this.loadRequest) return;
      // A missing boot payload is a deployment fact, not a transient failure:
      // retrying cannot conjure a token, so the panel must not offer one.
      this.status = error instanceof WorkspaceInventoryUnavailableError ? "unavailable" : "error";
    }
    this.notify();
  }

  async refresh(): Promise<void> {
    await this.load();
  }

  async toggle(row: WorkspaceRow, next: boolean): Promise<SaveOutcome> {
    if (this.disposed || this.pending !== undefined || this.controller.busy?.() === true) {
      return { ok: false, code: ERROR_KEYS.notReady };
    }
    if (next === row.effective) return { ok: true };
    const face = this.controller.workspaceFace();
    const previous = row.effective;
    const previousExplicit = row.explicit;
    const before = this.controller.revision();
    this.pending = { key: row.configKey, kind: "workspace" };
    this.optimistic = { key: row.configKey, kind: "workspace", value: next };
    this.error = undefined;
    this.undo = undefined;
    this.clearSaved();
    this.notify();
    // Turning ON is always an explicit set: a fenced workspace, no-cwd, or a
    // workspace whose default is off can only be reopened by an explicit true.
    // Unsetting would inherit the same off state (and the host keeps the
    // ever-disabled fence), which used to paint On while memory stayed off.
    // Turning OFF may drop a redundant user override when off is already the
    // current default; otherwise it writes an explicit false.
    const outcome =
      next
        ? await this.controller.writeWorkspaceOverride(row.configKey, true)
        : face.defaultEnabled === false && row.explicit
          ? await this.controller.unsetWorkspaceOverride(row.configKey)
          : await this.controller.writeWorkspaceOverride(row.configKey, false);
    if (this.disposed) return outcome;
    this.pending = undefined;
    this.optimistic = undefined;
    if (outcome.ok) {
      this.undo = {
        key: row.configKey,
        kind: "workspace",
        previous,
        previousExplicit,
        // The user's intended value, not the post-write snapshot: an external
        // writer during the pending window must make syncExternal() drop undo.
        applied: next,
      };
      this.savedAt = Date.now();
      this.armTimers();
      this.onAccepted?.(before);
    } else {
      this.error = { key: row.configKey, kind: "workspace", code: outcome.code };
    }
    // An external writer may have landed while this write was pending; the
    // notification was skipped then, so re-check before exposing undo.
    this.syncExternal();
    this.notify();
    return outcome;
  }

  async toggleDefault(next: boolean): Promise<SaveOutcome> {
    if (this.disposed || this.pending !== undefined || this.controller.busy?.() === true) {
      return { ok: false, code: ERROR_KEYS.notReady };
    }
    const face = this.controller.workspaceFace();
    const previous = face.defaultEnabled;
    const previousExplicit = face.defaultOverridden;
    if (next === previous) return { ok: true };
    const before = this.controller.revision();
    this.pending = { kind: "default" };
    this.optimistic = { kind: "default", value: next };
    this.error = undefined;
    this.undo = undefined;
    this.clearSaved();
    this.notify();
    const outcome = await this.controller.writeWorkspaceDefault(next);
    if (this.disposed) return outcome;
    this.pending = undefined;
    this.optimistic = undefined;
    if (outcome.ok) {
      this.undo = {
        kind: "default",
        previous,
        previousExplicit,
        applied: next,
      };
      this.savedAt = Date.now();
      this.armTimers();
      this.onAccepted?.(before);
    } else {
      this.error = { kind: "default", code: outcome.code };
    }
    this.syncExternal();
    this.notify();
    return outcome;
  }

  async undoLast(): Promise<SaveOutcome> {
    const undo = this.undo;
    if (undo === undefined || this.pending !== undefined || this.controller.busy?.() === true) {
      return { ok: false, code: ERROR_KEYS.notReady };
    }
    const before = this.controller.revision();
    this.pending = {
      kind: undo.kind,
      ...(undo.key === undefined ? {} : { key: undo.key }),
    };
    this.optimistic =
      undo.kind === "default"
        ? { kind: "default", value: undo.previous }
        : undo.key === undefined
          ? undefined
          : { kind: "workspace", key: undo.key, value: undo.previous };
    this.error = undefined;
    this.clearSaved();
    this.clearTimers();
    this.notify();
    let outcome: SaveOutcome;
    if (undo.kind === "default") {
      outcome = undo.previousExplicit
        ? await this.controller.writeWorkspaceDefault(undo.previous)
        : await this.controller.unsetWorkspaceDefault();
    } else if (undo.key !== undefined) {
      // Undo restores the previous VALUE explicitly. Unsetting here would hit
      // the same fence/no-cwd default that makes "unset" mean "still off", so
      // the undo would silently fail. reset-all remains the way to drop a
      // redundant override.
      outcome = await this.controller.writeWorkspaceOverride(undo.key, undo.previous);
    } else {
      outcome = { ok: false, code: ERROR_KEYS.notReady };
    }
    if (this.disposed) return outcome;
    this.pending = undefined;
    this.optimistic = undefined;
    if (outcome.ok) {
      this.undo = undefined;
      this.savedAt = Date.now();
      this.armTimers();
      this.onAccepted?.(before);
    } else {
      this.undo = undo;
      this.error = { kind: undo.kind, ...(undo.key === undefined ? {} : { key: undo.key }), code: outcome.code };
    }
    this.syncExternal();
    this.notify();
    return outcome;
  }

  async resetAll(): Promise<SaveOutcome> {
    if (this.disposed || this.pending !== undefined || this.controller.busy?.() === true) {
      return { ok: false, code: ERROR_KEYS.notReady };
    }
    const face = this.controller.workspaceFace();
    const keys = face.overriddenKeys;
    if (keys.length === 0 && !face.defaultOverridden) return { ok: true };
    const before = this.controller.revision();
    this.pending = { kind: "workspace" };
    this.error = undefined;
    this.clearSaved();
    this.clearTimers();
    this.notify();
    const outcome = await this.controller.resetWorkspacePolicy(keys, face.defaultOverridden);
    if (this.disposed) return outcome;
    this.pending = undefined;
    if (outcome.ok) {
      this.undo = undefined;
      // Reset removed the explicit overrides; the cached inventory still shows
      // their old followsDefault/enabled flags. Reload it before painting, or a
      // default-off workspace would keep looking On while the runtime is Off.
      this.inventory = undefined;
      await this.load();
      if (this.disposed) return outcome;
      this.savedAt = Date.now();
      this.armTimers();
      this.onAccepted?.(before);
    } else {
      this.error = { kind: "workspace", code: outcome.code };
    }
    this.notify();
    return outcome;
  }

  dispose(): void {
    this.disposed = true;
    this.loadRequest += 1;
    this.clearTimers();
    this.listeners.clear();
    this.unsubscribeController?.();
    this.unsubscribeController = undefined;
  }

  private buildRows(settings: ReturnType<MemcurioSettingsController["workspaceFace"]>): WorkspaceRow[] {
    if (this.inventory === undefined) return [];
    const globalDefault = this.optimistic?.kind === "default" ? this.optimistic.value : settings.defaultEnabled;
    const rows: WorkspaceRow[] = this.inventory.workspaces.map((entry) => {
      // "Set here" is a USER-layer fact. The resolved overrides map also
      // contains deployment/base pins; treating those as user overrides makes a
      // base-off workspace look explicitly configured and unable to turn on.
      const explicit = settings.overriddenKeys.includes(entry.key);
      const value: WorkspaceOverrideValue | undefined = settings.overrides[entry.key];
      const baseValue = settings.baseOverrides[entry.key];
      const optimistic =
        this.optimistic?.kind === "workspace" && this.optimistic.key === entry.key
          ? this.optimistic.value
          : undefined;
      // The host inventory is the authority for rows that do not follow the
      // global default (no-cwd, an explicit override, or an ever-disabled
      // fence). Recomputing from the default would paint a fenced workspace
      // "On" while the runtime stays off.
      let effective: boolean;
      if (optimistic !== undefined) {
        effective = optimistic;
      } else if (value !== undefined) {
        effective = value.enabled;
      } else if (entry.fenced) {
        effective = false;
      } else if (!entry.followsDefault) {
        effective = entry.enabled;
      } else {
        effective = globalDefault;
      }
      return {
        ...entry,
        configKey: entry.key,
        effective,
        baseEffective: baseValue === undefined ? settings.baseDefaultEnabled : baseValue.enabled,
        explicit,
        fenced: entry.fenced,
      };
    });
    rows.sort((a, b) => {
      if (a.current !== b.current) return a.current ? -1 : 1;
      return a.label.localeCompare(b.label);
    });
    return rows;
  }

  private currentEffective(key: string): boolean {
    const face = this.controller.workspaceFace();
    return face.overrides[key]?.enabled ?? face.defaultEnabled;
  }

  /** Clear an undo affordance when someone else changed the value it would
   *  overwrite. Runs on every controller notification; own writes are pending
   *  and therefore skipped. */
  private syncExternal(): void {
    if (this.pending !== undefined || this.undo === undefined) return;
    const current =
      this.undo.kind === "default"
        ? this.controller.workspaceFace().defaultEnabled
        : this.currentEffective(this.undo.key ?? "");
    if (current === this.undo.applied) return;
    this.undo = undefined;
    this.error = undefined;
    this.savedAt = undefined;
    this.clearTimers();
  }

  private armTimers(): void {
    this.clearTimers();
    this.undoTimer = setTimeout(() => {
      this.undo = undefined;
      this.notify();
    }, UNDO_MS);
    this.savedTimer = setTimeout(() => {
      this.savedAt = undefined;
      this.notify();
    }, SAVED_MS);
  }

  private clearSaved(): void {
    this.savedAt = undefined;
  }

  private clearTimers(): void {
    if (this.undoTimer !== undefined) clearTimeout(this.undoTimer);
    if (this.savedTimer !== undefined) clearTimeout(this.savedTimer);
    this.undoTimer = undefined;
    this.savedTimer = undefined;
  }

  private notify(): void {
    this.cache = null;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        console.error("memcurio: workspace listener failed", error);
      }
    }
  }
}
