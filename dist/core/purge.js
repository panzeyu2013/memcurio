import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { artifactFilenameForId } from "./artifacts.js";
import { DEFAULT_MAX_INJECT_TOKENS, evaluateSummary, preferNonGrowingSummary } from "./budget.js";
import { applyGeneration, discardGeneration, GenerationConflictError, markGenerationCommitted, prepareGeneration, RecoveryPendingError, recoverPendingGenerations, resolveConflictBundle, } from "./generation.js";
import { ConsolidationContentionError, generationApplyFence, generationRecoveryOptions, generationScope, recordPreWriteHistory, renderRawMemories, removeBlocksCitingOnly, RuleConsolidateProvider, withWorkspaceWriteLease, } from "./consolidate.js";
import { listMigrationSnapshots, removeMigrationSnapshots } from "./paths.js";
import { recordSecurityEvent } from "./security-ledger.js";
import { atomicWrite } from "./transaction.js";
import { diffWorkspace, listWorkspaceFiles, loadBaseline, readWorkspaceText } from "./workspace.js";
function snapshotWorkspace(root) {
    const present = new Set(listWorkspaceFiles(root));
    const rels = new Set([...present, "MEMORY.md", "memory_summary.md", "raw_memories.md"]);
    return Object.fromEntries([...rels].sort().map((rel) => [rel, {
            present: present.has(rel),
            content: present.has(rel) ? readWorkspaceText(root, rel) : "",
        }]));
}
function snapshotBaseline(root) {
    return Object.fromEntries(Object.entries(loadBaseline(root)).map(([rel, content]) => [rel, { present: true, content }]));
}
function baselineAfterWorkspace(workspace) {
    const baseline = {};
    for (const rel of ["MEMORY.md", "memory_summary.md", "raw_memories.md"]) {
        baseline[rel] = { present: true, content: workspace[rel]?.content ?? "" };
    }
    for (const [rel, snapshot] of Object.entries(workspace)) {
        if (rel.startsWith("rollout_summaries/") && snapshot.present) {
            baseline[rel] = { present: true, content: snapshot.content };
        }
    }
    return baseline;
}
function rawContainsManagedRow(raw, row) {
    const body = row.rawMemory.trim();
    if (!body) {
        return false;
    }
    // Match the whole DB-backed block (codex-style section: header + metadata
    // lines + body), not marker-looking lines in untrusted raw content. The
    // updated_at line may lag behind the row after a checkpoint re-upsert, so
    // it matches any timestamp. Legacy projections used the readable slug in
    // this position.
    const filenames = new Set([row.artifactFilename, row.rolloutSlug, `${row.rolloutSlug}.md`]);
    const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return [...filenames].some((filename) => new RegExp(`## Rollout \\\`${escapeRegex(row.rolloutKey)}\\\`\\nupdated_at: [^\\n]+\\nrollout_summary_file: ${escapeRegex(filename)}\\n\\n${escapeRegex(body)}`).test(raw));
}
function scrubExportText(text, rolloutKey) {
    let removed = 0;
    const lines = [];
    for (const line of text.split("\n")) {
        if (!line.trim()) {
            continue;
        }
        let keep = true;
        try {
            const value = JSON.parse(line);
            if (value.type === "stage1" && value.rolloutKey === rolloutKey) {
                keep = false;
                removed += 1;
            }
        }
        catch {
            // Do not silently rewrite a corrupt backup. The caller must fix it first.
            throw new Error("cannot hard-purge a malformed JSONL export");
        }
        if (keep) {
            lines.push(line);
        }
    }
    return { text: lines.length ? `${lines.join("\n")}\n` : "", removed };
}
/** Scrub one explicitly named JSONL export. Unknown backups and remote copies
 * are intentionally outside the local store's authority and remain manual
 * retention work. */
export function scrubExportFile(path, rolloutKey) {
    const current = readFileSync(path, "utf-8");
    const scrubbed = scrubExportText(current, rolloutKey);
    if (scrubbed.removed > 0) {
        atomicWrite(path, scrubbed.text);
    }
    return scrubbed.removed;
}
/** Physically remove one rollout from the local source store, its generated
 * artifact, extraction queue/session rows, audit references, and the managed
 * Markdown projections. The generation protocol makes the file/SQLite change
 * recoverable if the process is killed between writes. */
export async function purgeRollout(root, rolloutKey, exportPaths = [], 
/** Live injection budget (the reader's number), so the non-growth check and
 *  the index rendering agree with what will actually be injected. Optional:
 *  this entry has no production caller yet, so it defaults to the config
 *  default. */
injectBudgetTokens) {
    return withWorkspaceWriteLease(root, async (idx, renew, owner) => {
        let generationId;
        // A crash-interrupted generation must be recovered before a purge can
        // read the workspace it plans to delete from; if recovery cannot make the
        // store safe the purge aborts (review S2).
        try {
            const recovery = recoverPendingGenerations(root, generationRecoveryOptions(idx, owner));
            if (recovery.recovered.length > 0) {
                idx.audit("recovery.generations", "-", recovery.recovered.join("; ").slice(0, 3_000));
            }
        }
        catch (recoveryErr) {
            if (recoveryErr instanceof RecoveryPendingError) {
                idx.audit("recovery.pending", "-", String(recoveryErr).slice(0, 300));
            }
            throw recoveryErr;
        }
        try {
            const row = idx.stageGet(rolloutKey);
            if (!row) {
                return null;
            }
            let exportRecords = 0;
            for (const path of exportPaths) {
                exportRecords += scrubExportFile(path, rolloutKey);
                renew();
            }
            const beforeWorkspace = snapshotWorkspace(root);
            const beforeBaseline = snapshotBaseline(root);
            const afterWorkspace = Object.fromEntries(Object.entries(beforeWorkspace).map(([rel, value]) => [rel, { ...value }]));
            const artifactNames = new Set([row.artifactFilename]);
            const legacyFilename = `${row.rolloutSlug}.md`;
            if (legacyFilename !== row.artifactFilename && idx.stageBySlug(row.rolloutSlug)?.rolloutKey === rolloutKey) {
                artifactNames.add(legacyFilename);
            }
            for (const filename of artifactNames) {
                delete afterWorkspace[`rollout_summaries/${filename}`];
            }
            const currentRaw = beforeWorkspace["raw_memories.md"]?.content ?? "";
            const remainingRows = idx.stageList().filter((candidate) => candidate.rolloutKey !== rolloutKey &&
                candidate.status !== "deleted" &&
                rawContainsManagedRow(currentRaw, candidate));
            // Truncate the projection at the workspace cap instead of throwing:
            // purge must succeed even when oversized rows exist (the read side
            // throws above 1MB). Dropped rows stay in the stage DB; planConsolidation
            // re-renders the same truncated projection through the normal path.
            const remainingRaw = renderRawMemories(remainingRows, { truncate: true });
            afterWorkspace["raw_memories.md"] = {
                present: true,
                content: remainingRaw,
            };
            // MEMORY.md, its summary, and skills can contain facts without complete
            // provenance (including output written by older providers). Rebuild the
            // aggregate documents from the surviving published raw projection,
            // independently authored applied notes, and the MEMORY.md blocks that do
            // NOT cite the purged artifact (blocks citing only it are dropped, mixed
            // and uncited user blocks are preserved). This keeps unrelated
            // hand-written content while still removing every block uniquely
            // supported by the purged rollout.
            const currentMemory = beforeWorkspace["MEMORY.md"]?.content ?? "";
            const currentSummary = beforeWorkspace["memory_summary.md"]?.content ?? "";
            // Bare filenames: removeBlocksCitingOnly compares citations (which are
            // prefixed "rollout_summaries/<file>") against this set after stripping
            // the prefix.
            const purgedRefs = new Set([row.artifactFilename]);
            if (legacyFilename !== row.artifactFilename && idx.stageBySlug(row.rolloutSlug)?.rolloutKey === rolloutKey) {
                purgedRefs.add(legacyFilename);
            }
            const report = [];
            const keptMemory = removeBlocksCitingOnly(currentMemory, purgedRefs, report);
            const rebuilt = await new RuleConsolidateProvider().consolidate({
                workspace: { "MEMORY.md": keptMemory, "memory_summary.md": currentSummary },
                diff: remainingRaw ? [diffWorkspace("raw_memories.md", "", remainingRaw)] : [],
                notes: idx.noteList()
                    .filter((note) => note.applied)
                    .map((note) => ({ kind: note.kind, filename: note.filename, content: note.content })),
                memoryRoot: root,
                injectBudgetTokens,
            });
            const rebuiltMemory = rebuilt.edits.find((edit) => edit.rel === "MEMORY.md")?.content ?? keptMemory;
            const rebuiltSummary = rebuilt.edits.find((edit) => edit.rel === "memory_summary.md")?.content ?? currentSummary;
            // A purge is a deletion: it must never grow the injected summary, never
            // introduce a contract violation and never fail because of the budget.
            // Keep the previous file when the rule rebuild is bigger or still
            // invalid; the next consolidation re-derives it.
            const evaluated = evaluateSummary(rebuiltSummary, injectBudgetTokens ?? DEFAULT_MAX_INJECT_TOKENS);
            const nextSummary = evaluated.violation
                ? currentSummary
                : preferNonGrowingSummary(currentSummary, evaluated.normalized);
            afterWorkspace["MEMORY.md"] = { present: true, content: rebuiltMemory };
            afterWorkspace["memory_summary.md"] = { present: true, content: nextSummary };
            // Skills are model-written; only remove the ones that reference the
            // purged rollout (by key, artifact id/filename, or legacy slug filename)
            // so unrelated reusable procedures survive a single-rollout purge.
            const skillRefs = new Set([rolloutKey, row.artifactId, row.artifactFilename, legacyFilename]);
            let skillsRemoved = 0;
            for (const rel of Object.keys(afterWorkspace)) {
                if (rel.startsWith("skills/") && rel.endsWith("/SKILL.md")) {
                    const content = afterWorkspace[rel]?.content ?? "";
                    if ([...skillRefs].some((ref) => ref && content.includes(ref))) {
                        delete afterWorkspace[rel];
                        skillsRemoved += 1;
                    }
                }
            }
            // R2-5: a hard purge overwrites MEMORY.md / memory_summary.md. The
            // evidence it removes is archived by the prune machinery, but the two
            // managed documents had no rollback version at all; snapshot them before
            // the generation writes (origin=purge). Best effort, audited on failure.
            const historyEntries = await recordPreWriteHistory(root, idx, beforeWorkspace, afterWorkspace, "purge");
            // Count the pre-v12 rollback images before the transaction; they are
            // removed after COMMIT (a hard purge retires them, security R4S P1).
            const snapshotPaths = listMigrationSnapshots(root);
            const generation = prepareGeneration(root, randomUUID().replaceAll("-", ""), beforeWorkspace, afterWorkspace, beforeBaseline, baselineAfterWorkspace(afterWorkspace), generationScope(idx, owner));
            generationId = generation.id;
            try {
                renew();
                applyGeneration(root, generation, "after", { fence: generationApplyFence(idx, owner) });
                renew();
                let extractionJobs = 0;
                let sessionRows = 0;
                let auditRows = 0;
                let derivedFtsRows = 0;
                let derivedBlockSources = 0;
                idx.withTransaction(() => {
                    const purged = idx.stagePurge(rolloutKey);
                    if (!purged) {
                        throw new Error(`rollout disappeared during purge: ${rolloutKey}`);
                    }
                    // R4C-2: a hard purge cascades into the v12 derived stores in the SAME
                    // transaction. Leaving the artifact's memory_fts rows, the stale
                    // fts/block meta and its memory_block_sources rows behind kept the
                    // deleted body searchable through the index and the filename in the
                    // pinned keep-set until some later backfill happened to run.
                    const derived = idx.purgeArtifactDerivedState([...artifactNames]);
                    derivedFtsRows = derived.ftsRows;
                    derivedBlockSources = derived.blockSources;
                    const separator = rolloutKey.indexOf("|");
                    const host = separator > 0 ? rolloutKey.slice(0, separator) : "";
                    const sessionId = separator > 0 ? rolloutKey.slice(separator + 1) : "";
                    if (host && sessionId) {
                        extractionJobs = idx.purgeExtractionJobs(host, sessionId);
                        sessionRows = idx.purgeSession(host, sessionId);
                    }
                    auditRows = idx.purgeAuditMatches([rolloutKey, row.artifactId, row.artifactFilename]);
                    auditRows += idx.purgeAuditExact([sessionId]);
                    idx.metaSet("consolidation_generation", generation.id);
                    idx.metaSet("consolidation_generation_seq", String(generation.seq));
                    // Record the operation without re-introducing any purged identifier.
                    idx.audit("purge.hard", "-", `exports=${exportRecords}; jobs=${extractionJobs}; sessions=${sessionRows}; audit=${auditRows}; skills=${skillsRemoved}; history=${String(historyEntries.length)}; derived_fts=${derivedFtsRows}; derived_sources=${derivedBlockSources}; snapshots=${String(snapshotPaths.length)}`);
                });
                const committed = markGenerationCommitted(root, generation);
                discardGeneration(root, committed.id);
                generationId = undefined;
                // A pre-v12 migration snapshot is a full copy of the old index and can
                // still contain the purged stage row/body. A hard purge is an
                // irreversible privacy deletion, so it also retires those snapshots
                // (security R4S P1). The live v12 store is already committed at this
                // point; only the rollback images are removed.
                const snapshotsRemoved = removeMigrationSnapshots(root).length;
                void snapshotPaths;
                // A hard purge is irreversible evidence destruction: mirror it into the
                // hash-chained ledger so the 20k audit window (which the purge itself
                // also trims) cannot erase the record. The detail repeats the audit row
                // verbatim: counts only, never the purged identifiers.
                recordSecurityEvent(root, {
                    action: "purge.hard",
                    ns: "-",
                    detail: `exports=${String(exportRecords)}; jobs=${String(extractionJobs)}; sessions=${String(sessionRows)}; audit=${String(auditRows)}; skills=${String(skillsRemoved)}; history=${String(historyEntries.length)}; derived_fts=${String(derivedFtsRows)}; derived_sources=${String(derivedBlockSources)}; snapshots=${String(snapshotsRemoved)}`,
                });
                return {
                    rolloutKey,
                    artifactId: row.artifactId,
                    artifactFilename: row.artifactFilename,
                    extractionJobs,
                    sessionRows,
                    auditRows,
                    exportRecords,
                    skillsRemoved,
                };
            }
            catch (err) {
                if (err instanceof GenerationConflictError) {
                    idx.audit("recovery.conflict", err.detail.rel, `parked ${err.detail.bundlePath}: ${err.detail.reason}`.slice(0, 3_000));
                    // The purge generation was never committed (apply runs before the
                    // transaction): converge the parked bundle so a hand edit cannot
                    // leave the store degraded with a mixed generation (R1R-2/R1R-3).
                    try {
                        await resolveConflictBundle(root, err.detail.id, "rollback-to-before", {
                            bundlePath: err.detail.bundlePath,
                            actor: "purge",
                        });
                    }
                    catch {
                        // leave the bundle for the operator
                    }
                }
                if (!(err instanceof ConsolidationContentionError)) {
                    try {
                        recoverPendingGenerations(root, generationRecoveryOptions(idx, owner));
                    }
                    catch {
                        // Keep the manifest and its degradation marker for the next
                        // adoption/sweep; the original failure below wins.
                    }
                }
                throw err;
            }
        }
        finally {
            if (generationId) {
                try {
                    recoverPendingGenerations(root, generationRecoveryOptions(idx, owner));
                }
                catch {
                    // Preserve the manifest for the next consolidation recovery.
                }
            }
        }
    });
}
/** Keep the artifact filename helper close to purge callers without exposing
 * the database implementation details. */
export { artifactFilenameForId };
