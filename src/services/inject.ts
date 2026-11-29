import { estimateTokens } from "../core/budget.js";
import {
  MAX_HIT_CHARS,
  renderHitBlock,
  renderMemoryContext,
  renderReadPathInstructions,
  renderStaticContext,
} from "../core/inject.js";
import { redactSecrets } from "../core/sanitize.js";
import { searchMemory } from "../core/search.js";
import type { SearchBackendKind } from "../core/search-backend.js";

export interface SimulateHit {
  rel: string;
  line: number;
  content: string;
}

export interface SimulateResult {
  hits: SimulateHit[];
  blocked: number;
  /** Token cost the simulated dynamic context would occupy, estimated over the
   *  engine's exact hit block so the budget bar matches what
   *  buildDynamicContext would actually inject. */
  budgetTokens: number;
  /** R4C-3: the preview ran against a degraded read face (crash recovery
   *  pending): "no hits" means "unknown", never "the model would see nothing". */
  degraded: boolean;
  /** The search cut its candidate set on a budget: the preview is partial. */
  truncated: boolean;
}

/** Budget-capped summary plus read-path instructions, separately — the two
 *  pieces real injection composes (and the workbench preview keeps apart).
 *  Codex parity: the guide rides WITH the summary, so an empty store previews
 *  no instructions either (matching the empty system-prompt section). */
export function staticParts(root: string, budgetTokens?: number): { summary: string; instructions: string } {
  const summary = renderMemoryContext(root, budgetTokens);
  return {
    summary,
    instructions: summary === "" ? "" : renderReadPathInstructions(),
  };
}

/** Full static injection preview: the budget-capped summary DATA the engine
 *  injects (v1.9 keeps the guide prompt-side, so the injected message carries
 *  no instructions). Two preview caveats: the budget resolves to config
 *  budget.maxInjectTokens ?? 2500 unless the caller passes the live override,
 *  and no audit row is written (real injections audit adapter.static_context /
 *  adapter.dynamic_context). */
export function staticContext(root: string, budgetTokens?: number): { text: string } {
  return { text: renderStaticContext(root, budgetTokens) };
}

/** Injection simulator: run one arbitrary query through the real search path
 *  (re-redacted, per-hit 500-char truncation) and report what the model would
 *  see, what was blocked by the injection scan, and the token cost. The
 *  search runs with trackUsage:false — a preview must never inflate real
 *  reuse telemetry (usage_count/last_usage drive consolidation ranking).
 *
 *  B5 preview parity: `backend` is forwarded to the core search so the
 *  simulated injection matches what the live retrieval setting would inject
 *  (omitted = the core default, lexical; existing callers unchanged). */
export async function simulate(
  root: string,
  query: string,
  topK = 8,
  options: { backend?: SearchBackendKind } = {},
): Promise<SimulateResult> {
  const result = await searchMemory(root, query, topK, {
    trackUsage: false,
    ...(options.backend === undefined ? {} : { backend: options.backend }),
  });
  const hits = result.hits.map((hit) => {
    const redacted = redactSecrets(hit.content).text;
    return {
      rel: hit.rel,
      line: hit.line,
      content: redacted.length > MAX_HIT_CHARS ? `${redacted.slice(0, MAX_HIT_CHARS)}…` : redacted,
    };
  });
  return {
    hits,
    blocked: result.blocked,
    budgetTokens: estimateTokens(renderHitBlock(result.hits)),
    // R4C-3: forward the core gate verdict so the workbench can say "memory is
    // recovering" instead of rendering an empty injection as a clean preview.
    degraded: result.degraded === true,
    truncated: result.truncated === true,
  };
}
