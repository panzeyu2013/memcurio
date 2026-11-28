/**
 * Staged form model for the configuration zone.
 *
 * The model owns drafts, validation, the atomic path plan and the revision
 * fence; it is framework-free so the panel and the tests share the exact same
 * semantics. A draft is only written when Save runs: one mutate() for every
 * changed field, which makes the provider/model pair atomic and lets a refusal
 * keep every draft instead of resetting the inputs.
 */
import {
  DEFAULT_SEARCH_BACKEND,
  DEFAULT_SUBAGENT_EXTRACTION,
  DEFAULT_WRITE_APPROVAL,
  ERROR_KEYS,
  type HiddenSettingsField,
  type MemcurioSettingsController,
  type SaveOutcome,
  type SearchBackendChoice,
  type SettingsErrorCode,
  type SubagentExtractionChoice,
  type WriteApprovalChoice,
} from "./controller.js";

export type RouteMode = "default" | "pin";

export interface BudgetFace {
  text: string;
  base?: number;
  overridden: boolean;
  dirty: boolean;
  invalid: boolean;
  errorCode?: SettingsErrorCode;
}

export interface ScopeFace {
  value: "workspace" | "global";
  baseValue: "workspace" | "global";
  overridden: boolean;
  dirty: boolean;
}

export interface RouteFace {
  mode: RouteMode;
  provider: string;
  model: string;
  baseProvider?: string;
  baseModel?: string;
  /** The deployment (composition base) pins a route; the default option is
   *  then "use the deployment default", not "follow the session". */
  basePinned: boolean;
  overridden: boolean;
  dirty: boolean;
  invalid: boolean;
  errorCode?: SettingsErrorCode;
}

export interface ToolsFace {
  value: boolean;
  baseValue: boolean;
  overridden: boolean;
  dirty: boolean;
}

/** A10 cadence face (advanced zone, staged in the same atomic Save plan). */
export interface WriteApprovalFace {
  value: WriteApprovalChoice;
  baseValue: WriteApprovalChoice;
  overridden: boolean;
  dirty: boolean;
}

/** A11 subagent extraction face (advanced zone). */
export interface SubagentExtractionFace {
  value: SubagentExtractionChoice;
  baseValue: SubagentExtractionChoice;
  overridden: boolean;
  dirty: boolean;
}

/** B5 retrieval backend face (advanced zone). */
export interface SearchBackendFace {
  value: SearchBackendChoice;
  baseValue: SearchBackendChoice;
  overridden: boolean;
  dirty: boolean;
}

export interface FormShell {
  writable: boolean;
  dirty: boolean;
  invalid: boolean;
  saving: boolean;
  failed?: SettingsErrorCode;
  conflict: boolean;
  savedAt?: number;
  dirtyCount: number;
  invalidCount: number;
  overriddenCount: number;
  hiddenOverridden: readonly HiddenSettingsField[];
}

export interface FormHook {
  getSnapshot(): FormShell;
  subscribe(listener: () => void): () => void;
}

type BudgetDraft = { kind: "budget"; text: string };
type ScopeDraft = { kind: "scope"; value: "workspace" | "global" };
type RouteDraft = { kind: "route"; mode: RouteMode; provider: string; model: string };
type ToolsDraft = { kind: "tools"; value: boolean };
type WriteApprovalDraft = { kind: "writeApproval"; value: WriteApprovalChoice };
type SubagentExtractionDraft = { kind: "subagentExtraction"; value: SubagentExtractionChoice };
type SearchBackendDraft = { kind: "searchBackend"; value: SearchBackendChoice };
type Draft =
  | BudgetDraft
  | ScopeDraft
  | RouteDraft
  | ToolsDraft
  | WriteApprovalDraft
  | SubagentExtractionDraft
  | SearchBackendDraft;

type DraftKey =
  | "injectBudgetTokens"
  | "scope"
  | "route"
  | "registerTools"
  | "writeApproval"
  | "subagentExtraction"
  | "searchBackend";

const DRAFT_KEYS: readonly DraftKey[] = [
  "injectBudgetTokens",
  "scope",
  "route",
  "registerTools",
  "writeApproval",
  "subagentExtraction",
  "searchBackend",
];

interface Plan {
  ops: Array<{ op: "set"; path: string[]; value: unknown } | { op: "unset"; path: string[] }>;
  errors: Map<DraftKey, SettingsErrorCode>;
  dirty: Set<DraftKey>;
  overridden: Set<DraftKey>;
}

const SAVED_MS = 2_000;

function integerText(value: unknown): string {
  return typeof value === "number" && Number.isSafeInteger(value) ? String(value) : "";
}

function routePair(
  provider: string | undefined,
  model: string | undefined,
): { provider: string; model: string } | undefined {
  const p = provider?.trim();
  const m = model?.trim();
  return p && m ? { provider: p, model: m } : undefined;
}

/** Staged configuration form over one settings controller. */
export class SettingsFormModel {
  private readonly controller: MemcurioSettingsController;
  private readonly drafts = new Map<DraftKey, Draft>();
  private baselineRevision: number | undefined;
  /** Bumped by discard/dispose so an in-flight save cannot publish after the
   *  page has been left. */
  private generation = 0;
  private saving = false;
  private failed: SettingsErrorCode | undefined;
  private conflict = false;
  private savedAt: number | undefined;
  private cache: FormShell | null = null;
  private planCache: Plan | null = null;
  private readonly listeners = new Set<() => void>();
  private startCount = 0;
  private unsubscribe: (() => void) | undefined;
  private savedTimer: ReturnType<typeof setTimeout> | undefined;
  private disposed = false;

  constructor(controller: MemcurioSettingsController) {
    this.controller = controller;
  }

  /** Attach to controller notifications; refcounted for effect teardown. */
  start(): () => void {
    this.startCount += 1;
    if (this.startCount === 1) {
      this.unsubscribe = this.controller.subscribe(() => this.notify());
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.startCount -= 1;
      if (this.startCount === 0) {
        this.unsubscribe?.();
        this.unsubscribe = undefined;
      }
    };
  }

  faceHook(): FormHook {
    return {
      getSnapshot: () => this.shell(),
      subscribe: (listener) => this.subscribe(listener),
    };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  shell(): FormShell {
    if (this.cache !== null) return this.cache;
    const face = this.controller.face();
    const plan = this.plan();
    this.cache = {
      writable: face.writable,
      dirty: plan.dirty.size > 0,
      invalid: plan.errors.size > 0,
      saving: this.saving,
      ...(this.failed === undefined ? {} : { failed: this.failed }),
      conflict: this.conflict,
      ...(this.savedAt === undefined ? {} : { savedAt: this.savedAt }),
      dirtyCount: plan.dirty.size,
      invalidCount: plan.errors.size,
      overriddenCount: plan.overridden.size,
      hiddenOverridden: face.hiddenOverridden,
    };
    return this.cache;
  }

  budget(): BudgetFace {
    const face = this.controller.face();
    const draft = this.drafts.get("injectBudgetTokens");
    const text = draft?.kind === "budget" ? draft.text : integerText(face.value.injectBudgetTokens);
    const plan = this.plan();
    return {
      text,
      ...(face.base.injectBudgetTokens === undefined ? {} : { base: face.base.injectBudgetTokens }),
      overridden: plan.overridden.has("injectBudgetTokens"),
      dirty: plan.dirty.has("injectBudgetTokens"),
      invalid: plan.errors.has("injectBudgetTokens"),
      ...(plan.errors.has("injectBudgetTokens") ? { errorCode: plan.errors.get("injectBudgetTokens") } : {}),
    };
  }

  scope(): ScopeFace {
    const face = this.controller.face();
    const draft = this.drafts.get("scope");
    const value = draft?.kind === "scope" ? draft.value : face.value.scope;
    const plan = this.plan();
    return {
      value,
      baseValue: face.base.scope,
      overridden: plan.overridden.has("scope"),
      dirty: plan.dirty.has("scope"),
    };
  }

  tools(): ToolsFace {
    const face = this.controller.face();
    const draft = this.drafts.get("registerTools");
    const value = draft?.kind === "tools" ? draft.value : face.value.registerTools;
    const plan = this.plan();
    return {
      value,
      baseValue: face.base.registerTools,
      overridden: plan.overridden.has("registerTools"),
      dirty: plan.dirty.has("registerTools"),
    };
  }

  /** A10 write-approval cadence (advanced zone). */
  writeApproval(): WriteApprovalFace {
    const face = this.controller.face();
    const draft = this.drafts.get("writeApproval");
    const plan = this.plan();
    const baseValue = face.base.writeApproval ?? DEFAULT_WRITE_APPROVAL;
    const value = draft?.kind === "writeApproval" ? draft.value : (face.value.writeApproval ?? baseValue);
    return {
      value,
      baseValue,
      overridden: plan.overridden.has("writeApproval"),
      dirty: plan.dirty.has("writeApproval"),
    };
  }

  /** A11 subagent extraction policy (advanced zone). */
  subagentExtraction(): SubagentExtractionFace {
    const face = this.controller.face();
    const draft = this.drafts.get("subagentExtraction");
    const plan = this.plan();
    const baseValue = face.base.subagentExtraction ?? DEFAULT_SUBAGENT_EXTRACTION;
    const value =
      draft?.kind === "subagentExtraction" ? draft.value : (face.value.subagentExtraction ?? baseValue);
    return {
      value,
      baseValue,
      overridden: plan.overridden.has("subagentExtraction"),
      dirty: plan.dirty.has("subagentExtraction"),
    };
  }

  /** B5 retrieval backend (advanced zone). */
  searchBackend(): SearchBackendFace {
    const face = this.controller.face();
    const draft = this.drafts.get("searchBackend");
    const plan = this.plan();
    const baseValue = face.base.searchBackend ?? DEFAULT_SEARCH_BACKEND;
    const value = draft?.kind === "searchBackend" ? draft.value : (face.value.searchBackend ?? baseValue);
    return {
      value,
      baseValue,
      overridden: plan.overridden.has("searchBackend"),
      dirty: plan.dirty.has("searchBackend"),
    };
  }

  route(): RouteFace {
    const face = this.controller.face();
    const draft = this.drafts.get("route");
    const initial = this.initialRoute(face);
    const view = draft?.kind === "route" ? draft : initial;
    const basePinned = routePair(face.base.provider, face.base.model) !== undefined;
    const plan = this.plan();
    return {
      mode: view.mode,
      provider: view.provider,
      model: view.model,
      ...(face.base.provider === undefined ? {} : { baseProvider: face.base.provider }),
      ...(face.base.model === undefined ? {} : { baseModel: face.base.model }),
      basePinned,
      overridden: plan.overridden.has("route"),
      dirty: plan.dirty.has("route"),
      invalid: plan.errors.has("route"),
      ...(plan.errors.has("route") ? { errorCode: plan.errors.get("route") } : {}),
    };
  }

  /** Fields with a validation problem, in panel order, for focus management. */
  invalidKeys(): string[] {
    const plan = this.plan();
    return DRAFT_KEYS.filter((key) => plan.errors.has(key));
  }

  editBudget(text: string): void {
    const face = this.controller.face();
    const trimmed = text.trim();
    const stored = face.overridden.includes("injectBudgetTokens");
    // Clearing a non-overridden field means "use the effective value": drop
    // the draft instead of leaving a blank input that disables Save and hides
    // the deployment default.
    if (trimmed === "" && !stored) {
      this.dropBudgetDraft();
      return;
    }
    // A value typed back to the effective budget (including leading zeros or
    // surrounding spaces) is not a change; normalize the input immediately.
    if (trimmed !== "" && /^\d+$/.test(trimmed)) {
      const value = Number(trimmed);
      if (Number.isSafeInteger(value) && value === face.value.injectBudgetTokens) {
        this.dropBudgetDraft();
        return;
      }
    }
    this.stage({ kind: "budget", text });
  }

  private dropBudgetDraft(): void {
    if (!this.drafts.delete("injectBudgetTokens")) return;
    if (this.drafts.size === 0) this.baselineRevision = undefined;
    this.failed = undefined;
    this.conflict = false;
    this.clearSaved();
    this.notify();
  }

  editScope(value: "workspace" | "global"): void {
    this.stage({ kind: "scope", value });
  }

  editTools(value: boolean): void {
    this.stage({ kind: "tools", value });
  }

  editWriteApproval(value: WriteApprovalChoice): void {
    this.stage({ kind: "writeApproval", value });
  }

  editSubagentExtraction(value: SubagentExtractionChoice): void {
    this.stage({ kind: "subagentExtraction", value });
  }

  editSearchBackend(value: SearchBackendChoice): void {
    // The union IS the wire contract: a defensive guard for an untyped caller
    // keeps a bogus literal out of the atomic plan (the schema would refuse it
    // at Save, and one bad op would refuse the whole plan).
    if (value !== "lexical" && value !== "fts5") return;
    this.stage({ kind: "searchBackend", value });
  }

  editRouteMode(mode: RouteMode): void {
    const current = this.route();
    this.stage({ kind: "route", mode, provider: current.provider, model: current.model });
  }

  editProvider(provider: string): void {
    const current = this.route();
    this.stage({ kind: "route", mode: "pin", provider, model: current.model });
  }

  editModel(model: string): void {
    const current = this.route();
    this.stage({ kind: "route", mode: "pin", provider: current.provider, model });
  }

  /** Stage the field's default (one field, visible page only). */
  resetField(key: DraftKey): void {
    const face = this.controller.face();
    if (key === "injectBudgetTokens") {
      if (!face.overridden.includes("injectBudgetTokens")) {
        this.dropBudgetDraft();
        return;
      }
      this.stage({ kind: "budget", text: "" });
      return;
    }
    if (key === "scope") {
      this.stage({ kind: "scope", value: face.base.scope });
      return;
    }
    if (key === "registerTools") {
      this.stage({ kind: "tools", value: face.base.registerTools });
      return;
    }
    if (key === "writeApproval") {
      this.stage({ kind: "writeApproval", value: face.base.writeApproval ?? DEFAULT_WRITE_APPROVAL });
      return;
    }
    if (key === "subagentExtraction") {
      this.stage({ kind: "subagentExtraction", value: face.base.subagentExtraction ?? DEFAULT_SUBAGENT_EXTRACTION });
      return;
    }
    if (key === "searchBackend") {
      this.stage({ kind: "searchBackend", value: face.base.searchBackend ?? DEFAULT_SEARCH_BACKEND });
      return;
    }
    const base = routePair(face.base.provider, face.base.model);
    this.stage({ kind: "route", mode: "default", provider: base?.provider ?? "", model: base?.model ?? "" });
  }

  /** Stage defaults for every visible field. Hidden lifecycle overrides are
   *  intentionally untouched; the panel reports them separately. */
  resetVisible(): void {
    for (const key of DRAFT_KEYS) this.resetField(key);
  }

  /** A local instant-zone write advanced the namespace revision. Keep the
   *  staged drafts but move the fence forward, so the switch and the form can
   *  be used in either order without a self-inflicted conflict. */
  rebase(fromRevision: number | undefined): void {
    if (this.disposed || this.saving || this.drafts.size === 0 || fromRevision === undefined) return;
    // Only advance the fence when no external write landed between the form's
    // first edit and this local instant write. Otherwise the later Save must
    // still report the external change as a conflict.
    if (this.baselineRevision !== undefined && this.baselineRevision !== fromRevision) return;
    const current = this.controller.revision();
    if (current === undefined || current !== fromRevision + 1) return;
    // Advance only the fence. A staged-form conflict/failure is not cleared
    // by an unrelated instant success: it must stay visible until the user
    // explicitly retries Save or discards the draft.
    this.baselineRevision = current;
    this.notify();
  }

  /** Drop every draft and pending failure; the page keeps the host values. */
  discard(): void {
    this.generation += 1;
    this.drafts.clear();
    this.baselineRevision = undefined;
    this.saving = false;
    this.failed = undefined;
    this.conflict = false;
    this.clearSaved();
    this.notify();
  }

  /** Write every staged change in ONE atomic mutation. */
  async save(): Promise<SaveOutcome> {
    if (this.disposed || this.saving) return { ok: false, code: ERROR_KEYS.notReady };
    const face = this.controller.face();
    if (!face.writable) return { ok: false, code: ERROR_KEYS.notReady };
    const plan = this.plan();
    if (plan.errors.size > 0) {
      const first = DRAFT_KEYS.find((key) => plan.errors.has(key));
      return { ok: false, code: first === undefined ? ERROR_KEYS.notReady : plan.errors.get(first) ?? ERROR_KEYS.notReady };
    }
    if (plan.ops.length === 0) {
      this.drafts.clear();
      this.baselineRevision = undefined;
      this.failed = undefined;
      this.conflict = false;
      this.notify();
      return { ok: true };
    }
    const generation = this.generation;
    this.saving = true;
    this.failed = undefined;
    this.conflict = false;
    this.clearSaved();
    this.notify();
    const revision = this.baselineRevision ?? this.controller.revision();
    const outcome = await this.controller.writeOps(plan.ops, revision);
    if (this.disposed || generation !== this.generation) return outcome;
    this.saving = false;
    if (outcome.ok) {
      this.drafts.clear();
      this.baselineRevision = undefined;
      this.savedAt = Date.now();
      this.armSavedTimer();
    } else {
      const latest = this.controller.revision();
      this.conflict = latest !== revision;
      // A real conflict must still leave a working retry: the next Save uses
      // the latest revision and applies the preserved draft explicitly.
      if (this.conflict) this.baselineRevision = latest;
      // A refusal can arrive after the write landed (or after another editor
      // produced the same values). When nothing is left to write, "Save again"
      // stays disabled and the only exit would be discarding a draft the host
      // already holds: settle on the values the host now reports.
      this.planCache = null;
      const remaining = this.plan();
      if (remaining.ops.length === 0 && remaining.errors.size === 0) {
        this.drafts.clear();
        this.baselineRevision = undefined;
        this.conflict = false;
        this.savedAt = Date.now();
        this.armSavedTimer();
        this.notify();
        return { ok: true };
      }
      this.failed = outcome.code;
    }
    this.notify();
    return outcome;
  }

  /** Stop timers/listeners with the panel fiber. */
  dispose(): void {
    this.disposed = true;
    this.generation += 1;
    this.clearSaved();
    this.listeners.clear();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  private initialRoute(face: ReturnType<MemcurioSettingsController["face"]>): RouteDraft {
    const stored = face.overridden.includes("provider") || face.overridden.includes("model");
    const base = routePair(face.base.provider, face.base.model);
    return {
      kind: "route",
      mode: stored ? "pin" : "default",
      provider: face.value.provider ?? base?.provider ?? "",
      model: face.value.model ?? base?.model ?? "",
    };
  }

  private stage(draft: Draft): void {
    const key: DraftKey =
      draft.kind === "budget" ? "injectBudgetTokens" : draft.kind === "tools" ? "registerTools" : draft.kind;
    this.drafts.set(key, draft);
    this.failed = undefined;
    this.conflict = false;
    this.clearSaved();
    // The fence is captured per *pending operation*, not per keystroke: an edit
    // that lands back on the effective value produces no op, so leaving the
    // fence at that abandoned edit's revision would make the next, unrelated
    // Save look stale and report a false conflict.
    this.planCache = null;
    const plan = this.plan();
    if (plan.ops.length === 0 && plan.errors.size === 0) {
      this.baselineRevision = undefined;
    } else if (this.baselineRevision === undefined) {
      this.baselineRevision = this.controller.revision();
    }
    this.notify();
  }

  private plan(): Plan {
    if (this.planCache !== null) return this.planCache;
    const face = this.controller.face();
    const plan: Plan = { ops: [], errors: new Map(), dirty: new Set(), overridden: new Set() };

    const budgetDraft = this.drafts.get("injectBudgetTokens");
    const budgetText = budgetDraft?.kind === "budget" ? budgetDraft.text : undefined;
    if (budgetText !== undefined) {
      const text = budgetText.trim();
      const stored = face.overridden.includes("injectBudgetTokens");
      if (text === "") {
        if (stored) {
          plan.ops.push({ op: "unset", path: ["injectBudgetTokens"] });
          plan.dirty.add("injectBudgetTokens");
        }
      } else if (!/^\d+$/.test(text)) {
        plan.errors.set("injectBudgetTokens", ERROR_KEYS.budgetRange);
        plan.dirty.add("injectBudgetTokens");
        plan.overridden.add("injectBudgetTokens");
      } else {
        const value = Number(text);
        if (!Number.isSafeInteger(value) || value < 128) {
          plan.errors.set("injectBudgetTokens", ERROR_KEYS.budgetRange);
          plan.dirty.add("injectBudgetTokens");
          plan.overridden.add("injectBudgetTokens");
        } else if (face.base.injectBudgetTokens !== undefined && value === face.base.injectBudgetTokens) {
          if (stored) {
            plan.ops.push({ op: "unset", path: ["injectBudgetTokens"] });
            plan.dirty.add("injectBudgetTokens");
          }
        } else if (value !== face.value.injectBudgetTokens) {
          plan.ops.push({ op: "set", path: ["injectBudgetTokens"], value });
          plan.dirty.add("injectBudgetTokens");
          plan.overridden.add("injectBudgetTokens");
        } else if (stored) {
          plan.overridden.add("injectBudgetTokens");
        }
      }
    } else if (face.overridden.includes("injectBudgetTokens")) {
      plan.overridden.add("injectBudgetTokens");
    }

    const scopeDraft = this.drafts.get("scope");
    if (scopeDraft?.kind === "scope") {
      const stored = face.overridden.includes("scope");
      if (scopeDraft.value === face.base.scope) {
        if (stored) {
          plan.ops.push({ op: "unset", path: ["scope"] });
          plan.dirty.add("scope");
        }
      } else if (scopeDraft.value !== face.value.scope) {
        plan.ops.push({ op: "set", path: ["scope"], value: scopeDraft.value });
        plan.dirty.add("scope");
        plan.overridden.add("scope");
      } else if (stored) {
        plan.overridden.add("scope");
      }
    } else if (face.overridden.includes("scope")) {
      plan.overridden.add("scope");
    }

    const toolsDraft = this.drafts.get("registerTools");
    if (toolsDraft?.kind === "tools") {
      const stored = face.overridden.includes("registerTools");
      if (toolsDraft.value === face.base.registerTools) {
        if (stored) {
          plan.ops.push({ op: "unset", path: ["registerTools"] });
          plan.dirty.add("registerTools");
        }
      } else if (toolsDraft.value !== face.value.registerTools) {
        plan.ops.push({ op: "set", path: ["registerTools"], value: toolsDraft.value });
        plan.dirty.add("registerTools");
        plan.overridden.add("registerTools");
      } else if (stored) {
        plan.overridden.add("registerTools");
      }
    } else if (face.overridden.includes("registerTools")) {
      plan.overridden.add("registerTools");
    }

    // R2-6: the two A10/A11 select fields live in the advanced zone but stage
    // through the SAME atomic plan; a value equal to the deployment default is
    // written as an unset (inheritance), never as a pinned duplicate.
    const writeApprovalDraft = this.drafts.get("writeApproval");
    if (writeApprovalDraft?.kind === "writeApproval") {
      const stored = face.overridden.includes("writeApproval");
      const baseValue = face.base.writeApproval ?? DEFAULT_WRITE_APPROVAL;
      const value = writeApprovalDraft.value;
      if (value === baseValue) {
        if (stored) {
          plan.ops.push({ op: "unset", path: ["writeApproval"] });
          plan.dirty.add("writeApproval");
        }
      } else if (value !== (face.value.writeApproval ?? baseValue)) {
        plan.ops.push({ op: "set", path: ["writeApproval"], value });
        plan.dirty.add("writeApproval");
        plan.overridden.add("writeApproval");
      } else if (stored) {
        plan.overridden.add("writeApproval");
      }
    } else if (face.overridden.includes("writeApproval")) {
      plan.overridden.add("writeApproval");
    }

    const subagentExtractionDraft = this.drafts.get("subagentExtraction");
    if (subagentExtractionDraft?.kind === "subagentExtraction") {
      const stored = face.overridden.includes("subagentExtraction");
      const baseValue = face.base.subagentExtraction ?? DEFAULT_SUBAGENT_EXTRACTION;
      const value = subagentExtractionDraft.value;
      if (value === baseValue) {
        if (stored) {
          plan.ops.push({ op: "unset", path: ["subagentExtraction"] });
          plan.dirty.add("subagentExtraction");
        }
      } else if (value !== (face.value.subagentExtraction ?? baseValue)) {
        plan.ops.push({ op: "set", path: ["subagentExtraction"], value });
        plan.dirty.add("subagentExtraction");
        plan.overridden.add("subagentExtraction");
      } else if (stored) {
        plan.overridden.add("subagentExtraction");
      }
    } else if (face.overridden.includes("subagentExtraction")) {
      plan.overridden.add("subagentExtraction");
    }

    // B5 retrieval backend: same base-value reset rule as the A10/A11 selects
    // (inheriting the deployment default is an unset, never a pinned copy).
    const searchBackendDraft = this.drafts.get("searchBackend");
    if (searchBackendDraft?.kind === "searchBackend") {
      const stored = face.overridden.includes("searchBackend");
      const baseValue = face.base.searchBackend ?? DEFAULT_SEARCH_BACKEND;
      const value = searchBackendDraft.value;
      if (value === baseValue) {
        if (stored) {
          plan.ops.push({ op: "unset", path: ["searchBackend"] });
          plan.dirty.add("searchBackend");
        }
      } else if (value !== (face.value.searchBackend ?? baseValue)) {
        plan.ops.push({ op: "set", path: ["searchBackend"], value });
        plan.dirty.add("searchBackend");
        plan.overridden.add("searchBackend");
      } else if (stored) {
        plan.overridden.add("searchBackend");
      }
    } else if (face.overridden.includes("searchBackend")) {
      plan.overridden.add("searchBackend");
    }

    const routeDraft = this.drafts.get("route");
    const route = routeDraft?.kind === "route" ? routeDraft : this.initialRoute(face);
    const routeStored = face.overridden.includes("provider") || face.overridden.includes("model");
    const base = routePair(face.base.provider, face.base.model);
    const effective = routePair(face.value.provider, face.value.model);
    if (route.mode === "default") {
      if (routeStored) {
        plan.ops.push({ op: "unset", path: ["provider"] }, { op: "unset", path: ["model"] });
        plan.dirty.add("route");
      }
    } else {
      const provider = route.provider.trim();
      const model = route.model.trim();
      if (provider === "" || model === "") {
        plan.errors.set("route", ERROR_KEYS.routePair);
        plan.dirty.add("route");
        plan.overridden.add("route");
      } else if (base !== undefined && provider === base.provider && model === base.model) {
        if (routeStored) {
          plan.ops.push({ op: "unset", path: ["provider"] }, { op: "unset", path: ["model"] });
          plan.dirty.add("route");
        }
      } else if (provider !== effective?.provider || model !== effective?.model) {
        plan.ops.push(
          { op: "set", path: ["provider"], value: provider },
          { op: "set", path: ["model"], value: model },
        );
        plan.dirty.add("route");
        plan.overridden.add("route");
      } else if (routeStored) {
        plan.overridden.add("route");
      }
    }

    this.planCache = plan;
    return plan;
  }

  private armSavedTimer(): void {
    this.clearSavedTimer();
    this.savedTimer = setTimeout(() => {
      this.savedAt = undefined;
      this.notify();
    }, SAVED_MS);
  }

  private clearSaved(): void {
    this.clearSavedTimer();
    this.savedAt = undefined;
  }

  private clearSavedTimer(): void {
    if (this.savedTimer !== undefined) clearTimeout(this.savedTimer);
    this.savedTimer = undefined;
  }

  private notify(): void {
    this.cache = null;
    this.planCache = null;
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        console.error("memcurio: settings form listener failed", error);
      }
    }
  }
}
