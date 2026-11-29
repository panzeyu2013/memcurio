import type { Context } from "@deepseek-ai/cordis";
import type { Message } from "@deepseek-ai/dsh-llm";
import type { Session } from "@deepseek-ai/dsh-session";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import { MemcurioAdapter } from "../api.js";
import type { AgentTurnMessage, LlmChannel } from "../api.js";
export { workspaceStoreRoot } from "./scope.js";
import type { MemoryUsagePlan } from "../core/search.js";
import { HostBridge } from "./bridge.js";
import type { Config, WriteApprovalMode } from "./settings.js";
declare module "@deepseek-ai/dsh-llm" {
    /** DSH is a merge-extensible source vocabulary with no shared catch-all
     *  `plugin` kind (0.1.7): a producer declares its own durable source kind.
     *  `memcurio` marks this plugin's injected cross-session snapshot; the
     *  host's context row labels itself from it. */
    interface MessageSourceMap {
        memcurio: {
            kind: "memcurio";
        };
    }
}
/** Durable source kind stamped on every message this plugin injects. */
export declare const MEMCURIO_MESSAGE_KIND: "memcurio";
export declare const name = "memcurio";
/** One browser route table per process: the web server rejects a duplicate
 *  prefix, so exactly one plugin instance may mount the transport at a time.
 *  When the owner unloads, the next live instance takes over immediately
 *  instead of leaving the memory UI dark until a reload (multi-instance
 *  profiles are an expected topology: one store per workspace). */
export type UiTransportMount = () => boolean;
export declare class UiTransportRegistry {
    private readonly candidates;
    private owner;
    /** Register one instance's mount and run it when the route is free. The
     *  returned disposer releases the candidate and hands the route over. */
    register(mount: UiTransportMount): () => void;
    release(mount: UiTransportMount): void;
    /** Instance currently serving the route (observability/tests). */
    current(): UiTransportMount | undefined;
}
/** Live host bridge for a base root (present once the plugin applied; the
 *  bridge is always on — it is not configurable). */
export declare function hostBridgeForRoot(root: string): HostBridge | undefined;
export declare const inject: string[];
export { Config } from "./settings.js";
interface SessionRuntime {
    session: Session;
    adapter: MemcurioAdapter;
    root: string;
    workdir: string;
    /** Canonical policy lookup keys (canonical first, original fallback). */
    policyKeys: string[];
    /** Whether memory is currently on for this workspace. Disabled runtimes keep
     *  a paused adapter (no store I/O) so re-enabling can resume in-session. */
    enabled: boolean;
    /** True once adapter.sessionCreated ran for this runtime. */
    sessionCreated: boolean;
    /** Live events at or below this seq are pre-enable history and are dropped. */
    enabledFromSeq: number;
    /** Aborted when the workspace is disabled, cancelling in-flight worker calls;
     *  replaced with a fresh controller on every enable. */
    gateAbort: AbortController;
    /** The chosen store directory belongs to a different canonical workspace
     *  (a symlink retarget raced adoption). Never adopt it; the workspace stays
     *  memory-disabled until the store selection can be proven safe. */
    storeMismatch: boolean;
    /** Monotonic enable/disable epoch; queued adoption tasks compare it so a
     *  task from a previous enablement cannot write after a disable. */
    gateEpoch: number;
    /** Event lane: fast checkpoint/event tasks (messageSeen, toolExecuted,
     *  sessionIdle, adoption). pre-step, flush and memory tools wait on this;
     *  it never contains model calls, so it drains in bounded I/O time. */
    queue: Promise<void>;
    /** Worker lane: Phase-1/Phase-2 model work (processPendingExtractions).
     *  Never awaited by pre-step/flush; failures are durable (jobs stay in
     *  SQLite) and surface at the dispose drain instead. */
    workerQueue: Promise<void>;
    /** Last event-lane failure; thrown at flush/pre-step/tool boundaries. */
    failure?: unknown;
    /** Last worker-lane failure; surfaced at the dispose drain. */
    workerFailure?: unknown;
    /** Whether this context window already received a summary snapshot. One
     *  injection per window: the session's first step, the first step after a
     *  fresh store's INIT summary lands, and again only after compaction/end
     *  opens a new window. Set exclusively by a NON-EMPTY injection, so a store
     *  that was empty when the window opened stays open until its summary
     *  exists instead of stranding the summary (and its prompt-side guide). */
    staticInjected: boolean;
    /** A5 negative latch: fingerprint (size + content hash) of the summary file
     *  as last observed EMPTY. While the fingerprint is unchanged, the pre-step
     *  skips the repeated static rebuild an empty store used to run on every
     *  step; any content change (the fresh store's INIT summary landing) is a
     *  new fingerprint, so the summary is injected exactly once in that same
     *  window (the INIT-window semantics are unchanged). */
    emptySummaryFingerprint?: string;
    /** A11: header-derived subagent classification (feature-detected; false when
     *  the host does not publish origin/delegationDepth). */
    isSubagent: boolean;
    /** A4 per-turn usage de-duplication: a MEMORY.md block and its rollout refs
     *  count once per turn even when search + read + cite all mention them. */
    usageTurn: {
        blocks: Set<string>;
        refs: Set<string>;
    };
    /** A10 per-context-window write approval. In once-per-window mode a decision
     *  spans the rest of the window and never crosses into the next one. A grant
     *  is scoped to the KIND the host approved (host grants apply only to the
     *  requested action), so it can never authorize a different write action; an
     *  in-flight ask is shared only by concurrent writes of that same kind. */
    writeApproval: {
        window?: {
            state: "granted";
            kind: MemoryWriteKind;
        } | {
            state: "denied";
        };
        inFlight?: {
            kind: MemoryWriteKind;
            decision: Promise<"granted" | "denied" | "unavailable">;
        };
    };
    route?: {
        provider: string;
        model: string;
    };
    /** Paired compaction state: the summary text plus the seqs of the messages
     *  the replacement shadows, pruned from evidence once the compaction
     *  succeeds (their content survives in the summary and the replacement). */
    pendingCompactions: Map<string, {
        summary: string;
        shadowedSeqs: number[];
    }>;
    /** Aborted once the session's final checkpoint is durable, cancelling any
     *  in-flight worker model calls so dispose stays bounded. */
    abort: AbortController;
    retirement?: Promise<void>;
    /** Bounded self-retry count for a failed retirement (transient DB errors). */
    retireAttempts: number;
    /** Retirement gave up: the adapter is disposed and the store must become
     *  sweepable again even though the runtime is still in the map. */
    retired?: boolean;
}
export declare const DSH_TOOL_PRESET: {
    readTools: string[];
    shellTools: string[];
};
/** System-prompt section order for the read-path guide: after the per-tool
 *  sections (TOOL_* end at 2900) and before the PTC SDK text (TOOLS_SDK 5000),
 *  so the memory rules read next to the tool schemas they talk about. */
export declare const MEMCURIO_READ_PATH_ORDER = 2950;
/** Registration name of the read-path section. Hosts from 0.2.3 address a
 *  system-prompt update by this name instead of shipping the whole prompt, so
 *  the browser half's GUIDE_SECTION_NAME must carry the same string. */
export declare const MEMCURIO_READ_PATH_SECTION = "memcurio-read-path";
/** A11: is this session a subagent child? Feature-detects the durable
 *  classification the host publishes (0.2.x SessionHeader): origin "subagent"
 *  or delegationDepth > 0. A bare `parentSession` link is deliberately NOT
 *  evidence — the host documents that presence alone does not classify a
 *  Session as a subagent (ordinary forks may retain their source id), and
 *  misclassifying one would quarter its injection budget, fail-close its
 *  destructive writes and skip its extraction. Ordinary forks therefore keep
 *  the parent's budget and extraction policy. */
export declare function isSubagentSession(session: Session): boolean;
/** One once-per-window approval decision. A host grant names the action it
 *  was asked for (`memory_remember:<kind>`), so a granted window is reusable
 *  only for a repeat of that same kind; a denial closes the window for every
 *  write. */
export type WriteApprovalWindow = {
    state: "granted";
    kind: "remember" | "forget" | "update";
} | {
    state: "denied";
};
/** A10 write-approval policy inputs (pure; exported for the policy-table tests). */
export interface WriteApprovalFacts {
    mode: WriteApprovalMode;
    kind: "remember" | "forget" | "update";
    /** An approval service is composed AND its request seam is callable. */
    hasChannel: boolean;
    policy: "ask" | "never";
    isSubagent: boolean;
    window?: WriteApprovalWindow;
}
/** A10 closed verdict for one memory write. */
export type WriteApprovalVerdict = {
    decision: "allow";
    audit: string;
} | {
    decision: "ask";
} | {
    decision: "reject";
    reason: string;
};
/**
 * A10 approval policy table (plugin side).
 *
 * Additive remember must never break a session that cannot ask anyone: with no
 * channel, a never policy, or a subagent, the write proceeds and the plugin
 * writes its own audit row. Destructive forget/update writes fail closed
 * unless an interactive answerer approved them — absence of a channel is NOT
 * permission, and the self-written audit is evidence, never an approval. An
 * explicit denial keeps that window closed for every write; a granted window
 * covers only a repeat of the kind the host was asked to approve.
 */
export declare function writeApprovalVerdict(facts: WriteApprovalFacts): WriteApprovalVerdict;
/** A4: turn a resolved usage plan into the refs this call may count, enforcing
 *  the per-turn de-duplication (same block/rollout once per turn) and the
 *  per-CALL caps (8 blocks, 8 citations per block, 32 refs overall). The turn
 *  sets are MARKED here, so a later cite in the same turn cannot double-count a
 *  block a search/read already counted; the caps count this call's additions
 *  only, so a broad second call in the same turn still gets its own window. */
export declare function collectUsageRefs(runtime: SessionRuntime, plan: MemoryUsagePlan): string[];
/** One memory note kind (mirrors AdHocNote["kind"] without importing core). */
export type MemoryWriteKind = "remember" | "forget" | "update";
/** Apply-scoped dependencies of one write-approval decision. Passed in so the
 *  A10 policy table stays pure and testable; audit/ask are the live seams. */
export interface WriteApprovalContext {
    mode: WriteApprovalMode;
    hasChannel: boolean;
    policy: "ask" | "never";
    /** Evidence seam: it runs after the decision and never throws, because the
     *  row is evidence, not a gate (a failed evidence write must neither fail nor
     *  silently bless the memory write). Receives the live execution so the row
     *  can attribute the session/tool/call (R3-S5). */
    audit: (runtime: SessionRuntime, exec: ToolExecution, kind: string, decision: string) => Promise<void>;
    ask: (runtime: SessionRuntime, exec: ToolExecution, kind: MemoryWriteKind) => Promise<"granted" | "denied" | "unavailable">;
}
/** A10: resolve one memory-write approval through the policy table, asking the
 *  host only when the table says so and writing plugin-side audit evidence for
 *  every outcome (evidence, never a decision input). */
export declare function resolveWriteApproval(context: WriteApprovalContext, runtime: SessionRuntime, exec: ToolExecution, kind: MemoryWriteKind): Promise<{
    decision: "allow";
} | {
    decision: "reject";
    reason: string;
}>;
/** A4: count a resolved usage plan through the per-turn de-duplicator. */
export declare function registerUsagePlan(runtime: SessionRuntime, plan: MemoryUsagePlan, isPaused: () => boolean): Promise<string[]>;
/** A4: turn search hits into usage locators (MEMORY.md lines + rollout files);
 *  the derived summary and skills are not reuse targets. */
export declare function usageLocatorsForHits(hits: ReadonlyArray<{
    rel: string;
    line: number;
    locators?: ReadonlyArray<{
        rel: string;
        line: number;
    }>;
}>): Array<{
    rel: string;
    line: number;
}>;
/** Map one native-loop transcript entry onto DSH's message vocabulary:
 *  plugin-sourced user text, model assistant messages carrying real
 *  tool-call blocks, and tool-result messages correlated by call id. */
export declare function dshWorkerMessage(message: AgentTurnMessage, route: {
    provider: string;
    model: string;
}): Message;
export declare function dshChannel(ctx: Context, route: () => {
    provider: string;
    model: string;
} | undefined, abortSignal: () => AbortSignal | undefined, hardCapMs?: number): LlmChannel;
/** The seven native tool names. The agent gate denies exactly this set; the
 *  tool handlers use the same policy as a backstop when per-agent restrictions
 *  are unavailable. */
export declare const MEMORY_TOOL_NAMES: readonly ["memory_search", "memory_list", "memory_read", "memory_remember", "memory_status", "memory_context", "memory_cite"];
/** Pure tool-gate predicate (also exercised by the regression suite). */
export declare function toolGateOpen(state: {
    enabled: boolean;
    gateEpoch: number;
}, epoch: number): boolean;
/** Register Memcurio lifecycle hooks and native DSH tools. */
export declare function apply(ctx: Context, config?: Config): void;
