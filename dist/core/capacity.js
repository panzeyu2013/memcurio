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
import { createHash } from "node:crypto";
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
/** THE citation grammar: one MEMORY.md citation line is
 *  `- rollout_summaries/<safe-name>.md` (a list item, one space after the
 *  dash, the name bounded to 128 chars). This is the single definition —
 *  search/restore/consolidate import {@link citationLineFilename} or build
 *  their global matcher from this source instead of re-declaring a variant
 *  (round-3 optimality O1: a divergent loose copy counted
 *  `-rollout_summaries/a.md`, which the keep-set and provenance validator did
 *  not, so one line could count as usage without being protected/validated).
 *  Non-global on purpose: line classification has no shared lastIndex state. */
export const CITATION_LINE_RE = /^\s*-\s+rollout_summaries\/([A-Za-z0-9][A-Za-z0-9._-]{0,127}\.md)(?:\s|$)/;
/** Global twin used only by the block parser below (matchAll clones it, so the
 *  exported constant's state is never mutated). */
const CITATION_BLOCK_RE = new RegExp(CITATION_LINE_RE.source, "gm");
/** Filename cited by ONE MEMORY.md citation line, or undefined for any other
 *  line. The single-line entry point of the shared grammar: the R2-7
 *  stale-citation degrader removes citation LINES, so it must classify them
 *  with the same regex the keep-set/validator use. */
export function citationLineFilename(line) {
    return CITATION_LINE_RE.exec(line)?.[1];
}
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
        for (const match of text.matchAll(CITATION_BLOCK_RE)) {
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
// ------------------------------------------------- MEMORY.md blocks (schema v12)
// Track B/B4: the handbook's Task Groups are mirrored into memory_blocks +
// memory_block_sources so the retention keep-set, the pinned-source guarantee
// and provenance checks can be answered from a table instead of re-parsing
// MEMORY.md on every destructive path. The PARSER stays here (pure, same file as
// the citation grammar); persistence lives in db.ts and the orchestration in
// engine.ts. Sharing parseMemoryGroups is the point: a second block parser
// would let the table protect a different set of rollouts than the validator
// accepts (the R3-O1 drift class).
/** Stable identity of one Task Group block: sha256 of its trimmed header,
 *  truncated to 16 hex chars. The header is the block's identity in the
 *  handbook: renaming a block creates a new block (the old one is soft-deleted
 *  with its sources intact), while edits INSIDE the block keep the identity and
 *  only change its content hash (last_reinforced_at). */
export function memoryBlockId(header) {
    return createHash("sha256").update(header.trim()).digest("hex").slice(0, 16);
}
const BLOCK_PIN_RE = /^\s*pinned:\s*(.*)$/i;
const BLOCK_STALE_RE = /^\s*stale:\s*(.*)$/i;
/** Values that mean "not set" for the boolean-looking header flags. */
const HEADER_FALSE_VALUES = new Set(["false", "0", "no", "off", "none"]);
/** Parse the header paragraph flags of ONE block (see {@link MemoryBlockFlags}). */
export function parseBlockHeaderFlags(group) {
    const lines = group.text.split("\n");
    let pinnedBy;
    let stale = false;
    for (let index = 1; index < lines.length; index += 1) {
        const line = lines[index] ?? "";
        // The header paragraph is the run of non-blank lines right under the Task
        // Group header; body facts live after the first blank line and never set
        // retention flags.
        if (line.trim() === "") {
            break;
        }
        const pin = BLOCK_PIN_RE.exec(line);
        if (pin) {
            const value = (pin[1] ?? "").trim();
            if (!HEADER_FALSE_VALUES.has(value.toLowerCase())) {
                pinnedBy = value || "user";
            }
            continue;
        }
        const staleMatch = BLOCK_STALE_RE.exec(line);
        if (staleMatch) {
            const value = (staleMatch[1] ?? "").trim().toLowerCase();
            stale = value !== "" && !HEADER_FALSE_VALUES.has(value);
        }
    }
    return {
        pinned: pinnedBy !== undefined,
        ...(pinnedBy === undefined ? {} : { pinnedBy }),
        stale,
    };
}
/** Parse every Task Group block of a handbook into backfill drafts. The ad-hoc
 *  group is included like any other block (it simply has no citations and is
 *  exempt from provenance duty elsewhere). */
export function parseMemoryBlocks(content, opts = {}) {
    return parseMemoryGroups(content, opts).groups.map((group) => ({
        blockId: memoryBlockId(group.header),
        taskGroup: group.header,
        contentHash: createHash("sha256").update(group.text).digest("hex"),
        citations: [...group.citations],
        ...parseBlockHeaderFlags(group),
    }));
}
/** Content token that drives the block-table backfill: sha256 of the raw
 *  handbook text. Equal token means memory_blocks/sources already mirror the
 *  file and no rebuild is needed (meta key `memory_blocks_content_hash`). */
export function memoryBlocksToken(content) {
    return createHash("sha256").update(content).digest("hex");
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
/** Operator-facing repair hint for a rejection caused by a PRE-EXISTING
 *  over-hard object: the write is refused because the candidate would grow an
 *  object that is ALREADY above its hard ceiling. That is a store repair
 *  condition (shrink the object), not a provider bug, and no retry can change
 *  it. R2-P2: a rule-only store used to park blocked(capacity) forever with a
 *  bare byte message, so neither the model nor the user learned what to do. */
export function overHardRepairHint(violation) {
    if (violation.currentBytes <= violation.limitBytes) {
        return undefined;
    }
    const object = violation.header ?? violation.rel;
    return `${object} is already ${String(violation.currentBytes)}B, above its ${String(violation.limitBytes)}B hard ceiling; repair: shrink it below the ceiling (remove stale or duplicate content) or run a model-enabled consolidation that rewrites it`;
}
/** A hard capacity rejection. Distinct from every provider/transport error so
 *  the engine can park it as blocked(capacity) without consuming the retry
 *  budget (a retry cannot change the input size). A rejection on an object that
 *  was ALREADY over hard additionally carries a repairHint: the operator (or
 *  the model) must shrink the store, retrying cannot help. */
export class CapacityError extends Error {
    rel;
    code;
    currentBytes;
    targetBytes;
    limitBytes;
    header;
    /** Present when the rejection is a pre-existing over-hard repair condition
     *  (current object already above its ceiling before this write). */
    repairHint;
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
        const repairHint = overHardRepairHint(violation);
        if (repairHint !== undefined) {
            this.repairHint = repairHint;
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
