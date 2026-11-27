/**
 * Capacity model for the memory workspace (Track A, A12/A13).
 *
 * Everything here is a PURE function over workspace text: the provider write
 * tool, the commit-time edit validation and the engine failure classifier all
 * share one definition so the write path and the commit path cannot disagree.
 *
 * Units: UTF-8 bytes. The FTS index does not exist yet (Track B / B5) and is
 * deliberately NOT part of any budget: this model only bounds the markdown
 * files that readers and injectors actually parse.
 *
 * Two thresholds per object:
 * - soft: advisory only. Reported (audit + provider tool result) so a store
 *   growing toward the limit is visible before a write is refused.
 * - hard: enforced. A write may only exceed a hard cap when it SHRINKS the
 *   object (newSize < oldSize); that exception is what lets an operator repair
 *   a legacy oversized store (e.g. 300KB -> 200KB) instead of being locked out
 *   of it forever.
 *
 * MEMORY.md is structured as '# Task Group:' blocks. The same parser drives
 * (a) the per-group capacity checks, (b) the citation keep-set that protects
 * rollout summaries from retention pruning (A3) and (c) the provenance
 * validation in consolidate.ts. Keeping ONE parser is the point: a second
 * implementation would let the keep-set and the validator disagree about
 * which rollouts a block actually cites.
 */
import { estimateTokens } from "./budget.js";
import { utf8ByteLength } from "./utf8.js";
/** MEMORY.md soft ceiling (advisory). */
export const MEMORY_SOFT_BYTES = 128 * 1024;
/** MEMORY.md hard ceiling (enforced on growth). */
export const MEMORY_HARD_BYTES = 224 * 1024;
/** One Task Group soft ceiling (advisory). */
export const GROUP_SOFT_BYTES = 8 * 1024;
/** One Task Group hard ceiling (enforced on growth). */
export const GROUP_HARD_BYTES = 24 * 1024;
/** Task Group count soft ceiling (advisory). */
export const GROUP_COUNT_SOFT = 24;
/** Task Group count hard ceiling (enforced on growth). */
export const GROUP_COUNT_HARD = 32;
/** The ad-hoc remember group soft ceiling (it is a list, not a task group). */
export const ADHOC_SOFT_BYTES = 16 * 1024;
/** The ad-hoc remember group hard ceiling (enforced on growth). */
export const ADHOC_HARD_BYTES = 32 * 1024;
/** Capacity rejections back off for six hours: the fix is an operator/model
 *  edit, not a retry, and the normal 1h/6h provider backoff would re-run the
 *  same deterministic gate. */
export const CAPACITY_BACKOFF_MS = 6 * 60 * 60 * 1000;
/** Archived pruned content is kept for at least this many days ("one retention
 *  window") regardless of the caller's configured window. */
export const PRUNE_ARCHIVE_MIN_RETENTION_DAYS = 1;
const TASK_GROUP_LINE_RE = /^# Task Group: /;
/** Same shape as consolidate.ts provenance validation: one citation line is
 *  `- rollout_summaries/<safe-name>.md`, the name bounded to 128 chars. */
const CITATION_LINE_RE = /^\s*-\s+rollout_summaries\/([A-Za-z0-9][A-Za-z0-9._-]{0,127}\.md)(?:\s|$)/gm;
/** ONE structural parse of a MEMORY.md handbook. Provenance validation and the
 *  retention keep-set both consume this: a block is cited iff a line inside it
 *  carries a rollout_summaries/<file>.md reference. */
export function parseMemoryGroups(content, opts = {}) {
    const adhoc = opts.adhocHeader?.trim() ?? "";
    const lines = content.split("\n");
    const starts = [];
    for (let i = 0; i < lines.length; i += 1) {
        if (TASK_GROUP_LINE_RE.test(lines[i] ?? "")) {
            starts.push(i);
        }
    }
    const groups = [];
    const seen = new Set();
    const citedFilenames = [];
    for (let index = 0; index < starts.length; index += 1) {
        const start = starts[index];
        const end = starts[index + 1] ?? lines.length;
        const text = lines.slice(start, end).join("\n");
        const citations = [];
        for (const match of text.matchAll(CITATION_LINE_RE)) {
            const name = match[1];
            if (!name || citations.includes(name)) {
                continue;
            }
            citations.push(name);
            if (!seen.has(name)) {
                seen.add(name);
                citedFilenames.push(name);
            }
        }
        const header = (lines[start] ?? "").trim();
        groups.push({
            header,
            lineIndex: start,
            text,
            bytes: utf8ByteLength(text),
            citations,
            adhoc: adhoc !== "" && header === adhoc,
        });
    }
    const preamble = starts.length ? lines.slice(0, starts[0]).join("\n") : content;
    return { preamble, groups, citedFilenames };
}
/** Filenames of every rollout summary cited by a MEMORY.md handbook. */
export function parseCitedRolloutFilenames(content) {
    return parseMemoryGroups(content).citedFilenames;
}
function groupLimits(group) {
    return group.adhoc
        ? { soft: ADHOC_SOFT_BYTES, hard: ADHOC_HARD_BYTES }
        : { soft: GROUP_SOFT_BYTES, hard: GROUP_HARD_BYTES };
}
/** Measure a candidate MEMORY.md against the capacity model. Growth-only
 *  enforcement: a candidate that is not larger than the previous file (per
 *  object) is always allowed, even above the hard cap. */
export function measureMemoryCapacity(content, previous = "", opts = {}) {
    const parse = parseMemoryGroups(content, opts);
    const previousParse = parseMemoryGroups(previous, opts);
    const bytes = utf8ByteLength(content);
    const previousBytes = utf8ByteLength(previous);
    const soft = [];
    const violations = [];
    if (bytes > MEMORY_SOFT_BYTES) {
        soft.push(`MEMORY.md is ${String(bytes)}B (soft ${String(MEMORY_SOFT_BYTES)}B)`);
    }
    if (bytes > MEMORY_HARD_BYTES && bytes > previousBytes) {
        violations.push({
            code: "memory-hard",
            rel: "MEMORY.md",
            message: `MEMORY.md would grow to ${String(bytes)}B (current ${String(previousBytes)}B, hard ${String(MEMORY_HARD_BYTES)}B)`,
            currentBytes: previousBytes,
            targetBytes: bytes,
            limitBytes: MEMORY_HARD_BYTES,
        });
    }
    const previousGroupBytes = new Map();
    for (const group of previousParse.groups) {
        previousGroupBytes.set(group.header, Math.max(previousGroupBytes.get(group.header) ?? 0, group.bytes));
    }
    for (const group of parse.groups) {
        const limits = groupLimits(group);
        if (group.bytes > limits.soft) {
            soft.push(`${group.header} is ${String(group.bytes)}B (soft ${String(limits.soft)}B)`);
        }
        if (group.bytes > limits.hard && group.bytes > (previousGroupBytes.get(group.header) ?? 0)) {
            violations.push({
                code: group.adhoc ? "adhoc-hard" : "group-hard",
                rel: "MEMORY.md",
                message: `${group.header} would grow to ${String(group.bytes)}B (hard ${String(limits.hard)}B)`,
                currentBytes: previousGroupBytes.get(group.header) ?? 0,
                targetBytes: group.bytes,
                limitBytes: limits.hard,
                header: group.header,
            });
        }
    }
    if (parse.groups.length > GROUP_COUNT_SOFT) {
        soft.push(`MEMORY.md has ${String(parse.groups.length)} Task Group(s) (soft ${String(GROUP_COUNT_SOFT)})`);
    }
    if (parse.groups.length > GROUP_COUNT_HARD && parse.groups.length > previousParse.groups.length) {
        violations.push({
            code: "group-count-hard",
            rel: "MEMORY.md",
            message: `MEMORY.md would have ${String(parse.groups.length)} Task Group(s) (current ${String(previousParse.groups.length)}, hard ${String(GROUP_COUNT_HARD)})`,
            currentBytes: previousBytes,
            targetBytes: bytes,
            limitBytes: GROUP_COUNT_HARD,
        });
    }
    return {
        bytes,
        previousBytes,
        groups: parse.groups.length,
        previousGroups: previousParse.groups.length,
        parse,
        soft,
        violations,
    };
}
/** Capacity verdict for one provider/commit write. Only MEMORY.md is bounded
 *  by this model; memory_summary.md has its own token budget (budget.ts) and
 *  raw/rollout artifacts are inputs the consolidator never writes. */
export function measureWriteCapacity(rel, previous, next, opts = {}) {
    if (rel !== "MEMORY.md") {
        return undefined;
    }
    return measureMemoryCapacity(next, previous, opts);
}
/** A hard capacity rejection. Distinct from every provider/transport error so
 *  the engine can park it as blocked(capacity) without consuming the retry
 *  budget (a retry cannot change the input size). */
export class CapacityError extends Error {
    rel;
    code;
    currentBytes;
    targetBytes;
    limitBytes;
    header;
    constructor(violation) {
        super(`capacity: ${violation.message}`);
        this.name = "CapacityError";
        this.rel = violation.rel;
        this.code = violation.code;
        this.currentBytes = violation.currentBytes;
        this.targetBytes = violation.targetBytes;
        this.limitBytes = violation.limitBytes;
        if (violation.header !== undefined) {
            this.header = violation.header;
        }
    }
}
/** Narrow an unknown error to the capacity rejection marker (cross-module
 *  callers must not depend on instanceof identity alone after bundling). */
export function isCapacityError(err) {
    return err instanceof CapacityError || err?.name === "CapacityError";
}
/** A13 fail-soft: when a summary is over its token budget, drop engine-style
 *  routing lines (bullets under "## What's in Memory") until it fits. This
 *  only ever removes SUMMARY index lines — never a MEMORY.md block: capacity
 *  is never a reason to forget a fact. Returns the input unchanged when no
 *  line can be dropped. */
export function shrinkSummaryIndexToBudget(summary, maxTokens) {
    if (!summary.trim()) {
        return summary;
    }
    const marker = "## What's in Memory";
    const idx = summary.indexOf(marker);
    if (idx < 0) {
        return summary;
    }
    const head = summary.slice(0, idx).trimEnd();
    const tailLines = summary
        .slice(idx)
        .split("\n")
        .slice(1);
    // Only ENGINE-style routing bullets are droppable: "- <group>: see
    // MEMORY.md ...", the collapsed "- older topics ..." tail and the empty
    // placeholder. A model-written topic index ("- Payments: ...") is hand
    // knowledge in the injected summary and must never be trimmed as capacity
    // filler (review P2-4: this used to drop any "- " line).
    const isEngineRoutingLine = (line) => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("- ")) {
            return false;
        }
        return (trimmed.includes("see MEMORY.md") ||
            trimmed.startsWith("- (no memory yet") ||
            trimmed.startsWith("- older topics"));
    };
    const bullets = [];
    for (let i = 0; i < tailLines.length; i += 1) {
        if (isEngineRoutingLine(tailLines[i] ?? "")) {
            bullets.push(i);
        }
    }
    let dropped = 0;
    while (bullets.length > 0 && estimateTokens([head, marker, ...tailLines].join("\n").trim()) > maxTokens) {
        const at = bullets.pop();
        if (at === undefined) {
            break;
        }
        tailLines.splice(at, 1);
        dropped += 1;
    }
    if (dropped === 0) {
        return summary;
    }
    return `${head}\n\n${marker}\n${tailLines.join("\n")}`;
}
