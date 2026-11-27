#!/usr/bin/env bun
/**
 * Operator CLI for the A8 restore surface (MEMORY.md / memory_summary.md).
 *
 * This is deliberately NOT a package bin: restore is an operator action on a
 * live store, not a model tool. Run it from the repository (or from an
 * installed package's source checkout) with bun:
 *
 *   bun scripts/memcurio-restore.ts list  --root <store> [--rel MEMORY.md]
 *   bun scripts/memcurio-restore.ts plan  --root <store> --rel MEMORY.md [--source latest|<entry>]
 *   bun scripts/memcurio-restore.ts apply --root <store> --rel memory_summary.md \
 *       --source <entry> --confirm <sha12> [--dry-run] [--allow-degraded] [--actor ops]
 *
 * Exit codes: 0 success, 1 refused/failed (RestoreError), 2 usage error.
 */
import { rootDir } from "../src/core/paths.js";
import {
  RESTORE_RELS,
  RestoreError,
  executeRestore,
  listRestoreHistory,
  planRestore,
} from "../src/core/restore.js";
import type { RestoreHistoryEntry, RestorePlan, RestoreRel, RestoreResult } from "../src/core/restore.js";

const USAGE = [
  "usage: bun scripts/memcurio-restore.ts <command> [options]",
  "",
  "commands:",
  "  list    list the state/history ring entries available for restore",
  "  plan    resolve a source + current file into a CAS-bound restore plan",
  "  apply   run the plan under the workspace write lease (requires --confirm)",
  "",
  "options:",
  "  --root <dir>        store root (default: $MEMCURIO_ROOT or ~/.memcurio)",
  "  --rel <file>        MEMORY.md | memory_summary.md (required for plan/apply)",
  "  --source <name>     \"latest\" or a state/history entry name (default: latest)",
  "  --confirm <sha12>   current file sha256 prefix printed by plan (required for apply)",
  "  --actor <name>      operator identity recorded in the audit row (default: operator)",
  "  --dry-run           validate everything inside the lease, write nothing",
  "  --allow-degraded    accept history whose citations exist only as files",
  "  --json              machine-readable output",
  "  -h, --help          show this help",
].join("\n");

class UsageError extends Error {}

interface CliArgs {
  command: "list" | "plan" | "apply";
  root: string;
  rel?: RestoreRel;
  source: string;
  confirm?: string;
  actor?: string;
  dryRun: boolean;
  allowDegraded: boolean;
  json: boolean;
}

function takeValue(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (value === undefined || value.startsWith("--")) {
    throw new UsageError(`${flag} requires a value`);
  }
  return value;
}

function assertRel(value: string | undefined): RestoreRel {
  if (value === undefined) {
    throw new UsageError("--rel is required (MEMORY.md or memory_summary.md)");
  }
  if (!(RESTORE_RELS as readonly string[]).includes(value)) {
    throw new UsageError(`--rel must be one of ${RESTORE_RELS.join(", ")}`);
  }
  return value as RestoreRel;
}

function parseArgs(argv: string[]): CliArgs {
  let command: CliArgs["command"] | undefined;
  let root: string | undefined;
  let rel: string | undefined;
  let source = "latest";
  let confirm: string | undefined;
  let actor: string | undefined;
  let dryRun = false;
  let allowDegraded = false;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "-h" || arg === "--help") {
      throw new UsageError(USAGE);
    }
    if (arg === "--root") {
      root = takeValue(argv, ++index, "--root");
      continue;
    }
    if (arg === "--rel") {
      rel = takeValue(argv, ++index, "--rel");
      continue;
    }
    if (arg === "--source") {
      source = takeValue(argv, ++index, "--source");
      continue;
    }
    if (arg === "--confirm") {
      confirm = takeValue(argv, ++index, "--confirm");
      continue;
    }
    if (arg === "--actor") {
      actor = takeValue(argv, ++index, "--actor");
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--allow-degraded") {
      allowDegraded = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg.startsWith("-")) {
      throw new UsageError(`unknown option: ${arg}`);
    }
    if (command !== undefined) {
      throw new UsageError(`unexpected argument: ${arg}`);
    }
    if (arg !== "list" && arg !== "plan" && arg !== "apply") {
      throw new UsageError(`unknown command: ${arg}`);
    }
    command = arg;
  }
  if (command === undefined) {
    throw new UsageError("missing command");
  }
  const args: CliArgs = {
    command,
    root: root?.trim() || rootDir(),
    source,
    dryRun,
    allowDegraded,
    json,
  };
  if (rel !== undefined) {
    args.rel = assertRel(rel);
  }
  if (confirm !== undefined) {
    args.confirm = confirm;
  }
  if (actor !== undefined) {
    args.actor = actor;
  }
  if ((command === "plan" || command === "apply") && args.rel === undefined) {
    throw new UsageError("--rel is required for plan/apply");
  }
  if (command === "apply" && !dryRun && args.confirm === undefined) {
    throw new UsageError("--confirm is required for apply (copy it from the plan output)");
  }
  return args;
}

function shortHash(hash: string): string {
  return `${hash.slice(0, 12)}…`;
}

function renderEntry(entry: RestoreHistoryEntry): string {
  return `${entry.rel}  ${entry.entry}  origin=${entry.origin}  created=${entry.createdAt}  ${String(entry.bytes)} B  sha256 ${shortHash(entry.sha256)}`;
}

function printList(entries: RestoreHistoryEntry[]): void {
  if (!entries.length) {
    console.log("restore history is empty (no state/history entries for the requested document)");
    return;
  }
  console.log(`restore history (${String(entries.length)} entries, newest first):`);
  for (const entry of entries) {
    console.log(`  ${renderEntry(entry)}`);
  }
}

function printPlan(plan: RestorePlan, args: CliArgs): void {
  console.log("restore plan");
  console.log(`  store       ${plan.root}`);
  console.log(`  document    ${plan.rel}`);
  console.log(`  source      ${plan.source.entry}`);
  console.log(`              origin=${plan.source.origin} created=${plan.source.createdAt} ${String(plan.source.bytes)} B sha256 ${shortHash(plan.source.sha256)}`);
  console.log(
    `  current     ${plan.current.present ? "present" : "missing"} ${String(plan.current.bytes)} B sha256 ${shortHash(plan.current.sha256)}`,
  );
  console.log(`  confirm     ${plan.confirm}`);
  console.log(`  target      ${String(plan.target.bytes)} B sha256 ${shortHash(plan.target.sha256)}`);
  const provenance = plan.provenance;
  console.log(
    `  provenance  checked=${provenance.checked ? "yes" : "n/a"} ok=${provenance.ok ? "yes" : "no"} degraded=${provenance.degraded ? "yes" : "no"}`
      + ` cited=${String(provenance.cited.length)} missing=${String(provenance.missing.length)} tombstoned=${String(provenance.tombstoned.length)} unbacked=${String(provenance.unbacked.length)}`,
  );
  for (const name of provenance.missing) {
    console.log(`              missing: rollout_summaries/${name}`);
  }
  for (const name of provenance.tombstoned) {
    console.log(`              tombstoned: rollout_summaries/${name}`);
  }
  for (const name of provenance.unbacked) {
    console.log(`              unbacked: rollout_summaries/${name}`);
  }
  const safety = plan.safety;
  console.log(`  safety      safe=${safety.safe ? "yes" : "no"} injection=${String(safety.injection.length)} secrets=${safety.secrets ? "yes" : "no"} summary_violation=${safety.summaryViolation ?? "none"}`);
  console.log(`  blockers    ${plan.blockers.length ? plan.blockers.join("; ") : "none"}`);
  for (const warning of plan.warnings) {
    console.log(`  warning     ${warning}`);
  }
  if (plan.blockers.length) {
    console.log("  next        resolve the blockers first (recovery/conflicts), then replan");
    return;
  }
  if (!plan.provenance.ok) {
    console.log("  next        provenance check blocks apply (missing/tombstoned citations); inspect the source entry");
    return;
  }
  if (plan.provenance.degraded && !args.allowDegraded) {
    console.log("  next        degraded provenance; rerun with --allow-degraded to accept the unbacked citation(s)");
    return;
  }
  const next = [
    "bun scripts/memcurio-restore.ts apply",
    `--root ${JSON.stringify(args.root)}`,
    `--rel ${plan.rel}`,
    `--source ${plan.source.entry}`,
    `--confirm ${plan.confirm}`,
  ];
  if (args.dryRun) {
    next.push("--dry-run");
  }
  if (args.allowDegraded) {
    next.push("--allow-degraded");
  }
  console.log(`  next        ${next.join(" ")}`);
}

function printResult(result: RestoreResult): void {
  console.log(`restore ${result.status === "applied" ? "applied" : "validated (dry run, nothing written)"}`);
  console.log(`  store       ${result.root}`);
  console.log(`  document    ${result.rel}`);
  console.log(`  source      ${result.source.entry}`);
  console.log(`  previous    ${result.previous.present ? `present ${String(result.previous.bytes)} B sha256 ${shortHash(result.previous.sha256)}` : "missing"}`);
  console.log(`  written     ${String(result.written.bytes)} B sha256 ${shortHash(result.written.sha256)}`);
  console.log(`  backup      ${result.historyEntry ?? "none (current file was missing)"}`);
  console.log(`  degraded    ${result.degraded ? "yes" : "no"}`);
  console.log(`  actor       ${result.actor}`);
  console.log(`  audit       ${result.audit}`);
  for (const warning of result.warnings) {
    console.log(`  warning     ${warning}`);
  }
}

function printError(error: RestoreError, json: boolean): void {
  if (json) {
    console.log(JSON.stringify({ ok: false, code: error.code, message: error.message, details: error.details }, null, 2));
    return;
  }
  console.error(`restore refused (${error.code}): ${error.message}`);
  for (const [key, value] of Object.entries(error.details)) {
    console.error(`  ${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  }
}

async function main(argv: string[]): Promise<number> {
  let args: CliArgs;
  try {
    args = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      // --help is not a failure: print to stdout and exit 0. A real usage
      // error goes to stderr with the full text and exit 2.
      if (err.message.startsWith("usage:")) {
        console.log(err.message);
        return 0;
      }
      console.error(err.message);
      console.error(USAGE);
      return 2;
    }
    throw err;
  }
  try {
    if (args.command === "list") {
      const entries = listRestoreHistory(args.root, args.rel);
      if (args.json) {
        console.log(JSON.stringify(entries, null, 2));
      } else {
        printList(entries);
      }
      return 0;
    }
    const rel = args.rel;
    if (rel === undefined) {
      throw new UsageError("--rel is required for plan/apply");
    }
    const plan = await planRestore(args.root, rel, args.source);
    if (args.command === "plan") {
      if (args.json) {
        console.log(JSON.stringify(plan, null, 2));
      } else {
        printPlan(plan, args);
      }
      return 0;
    }
    const result = await executeRestore(args.root, plan, {
      // A dry run does not need the operator to echo the hash: it writes
      // nothing, and the report includes the value a real apply would need.
      confirm: args.dryRun ? (args.confirm ?? plan.confirm) : args.confirm,
      ...(args.actor === undefined ? {} : { actor: args.actor }),
      dryRun: args.dryRun,
      allowDegraded: args.allowDegraded,
    });
    if (args.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      printResult(result);
    }
    return 0;
  } catch (err) {
    if (err instanceof RestoreError) {
      printError(err, args.json);
      return 1;
    }
    throw err;
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
