import type { Context } from "@deepseek-ai/cordis";
import type { Message } from "@deepseek-ai/dsh-llm";
import type { AgentTurnMessage, LlmChannel } from "../api.js";
export { workspaceStoreRoot } from "./scope.js";
import { HostBridge } from "./bridge.js";
import type { Config } from "./settings.js";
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
