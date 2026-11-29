/**
 * A10 write-approval policy tests.
 *
 * The plugin-side policy table decides whether one memory write asks the host
 * answerer, proceeds with plugin-written audit evidence, or fails closed. These
 * tests cover the pure table plus the host integration: never / no-channel /
 * subagent / nested subagent / concurrent windows, and the destructive
 * forget-update fail-closed rule (absence of an approval channel is NOT
 * permission; audit rows are evidence, never approval). A once-per-window
 * grant is scoped to the host-requested action (kind), so additive consent
 * can never be replayed for a destructive write.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import type { Fiber } from "@deepseek-ai/cordis";
import type { Context } from "@deepseek-ai/cordis";
import type { Message } from "@deepseek-ai/cordis";
import { CompactionId } from "@deepseek-ai/dsh-compaction";
import { ToolCallId } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";
import ApprovalService from "@deepseek-ai/dsh-user-approval";

import { Index } from "../src/core/db.js";
import { indexDb } from "../src/core/paths.js";
import { listSecurityEvents, verifySecurityLedger } from "../src/core/security-ledger.js";

import { createTestHost, executeOne } from "./support/host.js";
import { createTempRoots } from "./support/temp.js";

const plugin = await import("../src/plugin/index.js");

const tempRoots = createTempRoots();
afterEach(() => {
  tempRoots.cleanup();
});

type Session = ReturnType<Context["sessions"]["prepare"]>;

interface Harness {
  root: string;
  ctx: Context;
  session: Session;
  asked: string[];
  exec: (kind: string) => Promise<Awaited<ReturnType<typeof executeOne>>>;
  openTurn: (turn?: number) => void;
  newWindow: () => Promise<void>;
  dispose: () => Promise<void>;
}

async function setup(
  id: string,
  options: {
    mountApproval?: boolean;
    policy?: "ask" | "never";
    answer?: (request: unknown) => string | Promise<string>;
    headerMeta?: Record<string, unknown>;
    config?: Record<string, unknown>;
  } = {},
): Promise<Harness> {
  const root = tempRoots.root("memcurio-approval-");
  const host = await createTestHost();
  const fibers: Fiber[] = [...host.fibers];
  if (options.mountApproval !== false) {
    fibers.push(await host.ctx.plugin(ApprovalService, { policy: options.policy ?? "ask" }));
  }
  const session = host.ctx.sessions.prepare(SessionId(id), {
    meta: { cwd: join(root, "workspace"), ...(options.headerMeta ?? {}) } as never,
  });
  const detach = host.ctx.sessions.enter(session);
  host.ctx.sessions.announce(session);
  const pluginFiber = await host.ctx.plugin(plugin, {
    root,
    scope: "global",
    injectContext: false,
    provider: "test",
    model: "test",
    ...(options.config ?? {}),
  });
  await host.ctx.sessions.flush(session);
  const asked: string[] = [];
  if (options.answer !== undefined) {
    host.ctx.on(
      "approval/request",
      ((request: unknown) => {
        asked.push(String((request as { toolName?: unknown }).toolName));
        return options.answer?.(request);
      }) as never,
      { global: true },
    );
  }
  let counter = 0;
  const exec = (kind: string) => {
    counter += 1;
    return executeOne(host.ctx, {
      callId: ToolCallId(id + "-" + kind + "-" + String(counter)),
      name: "memory_remember",
      arguments: { content: "fact-" + kind + "-" + String(counter), kind },
      agent: { session },
    });
  };
  const openTurn = (turn = 1): void => {
    session.append("turn/start", { turn });
  };
  const newWindow = async (): Promise<void> => {
    session.append([["compaction/end", { compactionId: CompactionId(id + "-window"), turn: null }]]);
    await host.ctx.sessions.flush(session);
  };
  const dispose = async (): Promise<void> => {
    detach();
    await pluginFiber.dispose();
    for (const fiber of fibers.reverse()) await fiber.dispose();
  };
  return { root, ctx: host.ctx, session, asked, exec, openTurn, newWindow, dispose };
}

describe("A10 writeApprovalVerdict policy table", () => {
  const base = { kind: "remember" as const, hasChannel: true, policy: "ask" as const, isSubagent: false };

  test("additive remember never breaks when there is no channel", () => {
    for (const facts of [
      { ...base, mode: "once-per-window" as const, hasChannel: false },
      { ...base, mode: "once-per-window" as const, policy: "never" as const },
      { ...base, mode: "once-per-window" as const, isSubagent: true },
      { ...base, mode: "off" as const },
    ]) {
      expect(plugin.writeApprovalVerdict(facts).decision).toBe("allow");
    }
    expect(plugin.writeApprovalVerdict({ ...base, mode: "once-per-window", hasChannel: false })).toEqual({
      decision: "allow",
      audit: "allow:additive:no-channel",
    });
    expect(plugin.writeApprovalVerdict({ ...base, mode: "once-per-window", policy: "never" })).toEqual({
      decision: "allow",
      audit: "allow:additive:policy-never",
    });
    expect(plugin.writeApprovalVerdict({ ...base, mode: "once-per-window", isSubagent: true })).toEqual({
      decision: "allow",
      audit: "allow:additive:subagent",
    });
  });

  test("destructive forget/update fail closed without an interactive grant", () => {
    const destructive = { ...base, kind: "forget" as const, mode: "once-per-window" as const };
    for (const facts of [
      { ...destructive, hasChannel: false },
      { ...destructive, policy: "never" as const },
      { ...destructive, isSubagent: true },
      { ...destructive, mode: "off" as const },
      { ...destructive, window: { state: "denied" as const } },
    ]) {
      expect(plugin.writeApprovalVerdict(facts).decision).toBe("reject");
    }
    // A once-per-window grant is scoped to the requested action: it may cover
    // a repeat of its own kind, never a different write.
    expect(plugin.writeApprovalVerdict({ ...destructive, window: { state: "granted", kind: "forget" } }).decision).toBe("allow");
    expect(plugin.writeApprovalVerdict({ ...destructive, window: { state: "granted", kind: "update" } }).decision).toBe("ask");
    expect(plugin.writeApprovalVerdict({ ...destructive, window: { state: "granted", kind: "remember" } }).decision).toBe("ask");
    expect(plugin.writeApprovalVerdict({ ...destructive, mode: "always" }).decision).toBe("ask");
    expect(plugin.writeApprovalVerdict({ ...base, kind: "update", mode: "once-per-window" }).decision).toBe("ask");
  });

  test("mode off still rejects destructive writes (no fail-open)", () => {
    const verdict = plugin.writeApprovalVerdict({
      ...base,
      kind: "update",
      mode: "off",
      hasChannel: false,
    });
    expect(verdict.decision).toBe("reject");
  });
});

/** R3-S5: an evidence row is `<decision>; session=…; tool=…; call=…`, so a
 *  decision assertion matches the row prefix rather than the whole string. */
function hasDecision(details: readonly string[], decision: string): boolean {
  return details.some((detail) => detail.startsWith(decision));
}

describe("A10 approval integration", () => {
  test("no approval channel: additive remember allowed + self-audited, destructive rejected", async () => {
    const h = await setup("approval-no-channel", { mountApproval: false });
    h.openTurn();
    expect((await h.exec("remember")).isError).toBe(false);
    const forget = await h.exec("forget");
    expect(forget.isError).toBe(true);
    if (forget.isError) expect(forget.error.message).toContain("needs approval");
    const idx = await Index.create(indexDb(h.root));
    try {
      expect(idx.noteList().map((note) => note.kind)).toEqual(["remember"]);
      const details = idx.rawAll<{ detail: string }>("SELECT detail FROM audit WHERE action='write.approval'").map((row) => row.detail);
      expect(hasDecision(details, "allow:additive:no-channel")).toBe(true);
      expect(hasDecision(details, "reject:forget")).toBe(true);
    } finally {
      idx.close();
    }
    await h.dispose();
  });

  test("policy never: remember proceeds with evidence, destructive rejected, answerer never asked", async () => {
    const h = await setup("approval-never", { policy: "never", answer: () => "allowed-once" });
    h.openTurn();
    expect((await h.exec("remember")).isError).toBe(false);
    const forget = await h.exec("forget");
    expect(forget.isError).toBe(true);
    if (forget.isError) expect(forget.error.message).toContain("never");
    expect(h.asked).toHaveLength(0);
    const idx = await Index.create(indexDb(h.root));
    try {
      const details = idx.rawAll<{ detail: string }>("SELECT detail FROM audit WHERE action='write.approval'").map((row) => row.detail);
      expect(hasDecision(details, "allow:additive:policy-never")).toBe(true);
      expect(hasDecision(details, "reject:forget")).toBe(true);
    } finally {
      idx.close();
    }
    await h.dispose();
  });

  test("a once-per-window grant covers its own action only, never a different write", async () => {
    const h = await setup("approval-grant", { answer: () => "allowed-once" });
    h.openTurn();
    const first = await h.exec("forget");
    expect(first.isError).toBe(false);
    expect(h.asked).toEqual(["memory_remember:forget"]);
    // Same window AND same action: the cached grant is reused, no second prompt.
    expect((await h.exec("forget")).isError).toBe(false);
    expect(h.asked).toHaveLength(1);
    // A different destructive action is a different host request
    // (memory_remember:update): the grant may not authorize it.
    expect((await h.exec("update")).isError).toBe(false);
    expect(h.asked).toEqual(["memory_remember:forget", "memory_remember:update"]);
    // A new context window starts a new cadence: the host is asked again.
    await h.newWindow();
    expect((await h.exec("forget")).isError).toBe(false);
    expect(h.asked).toHaveLength(3);
    const idx = await Index.create(indexDb(h.root));
    try {
      expect(idx.noteList().map((note) => note.kind)).toEqual(["forget", "forget", "update", "forget"]);
    } finally {
      idx.close();
    }
    await h.dispose();
  });

  test("a granted additive remember never authorizes a later destructive forget (R1P-1)", async () => {
    const h = await setup("approval-kind-reuse", { answer: () => "allowed-once" });
    h.openTurn();
    // Additive remember asks and is granted; the host grant names
    // memory_remember:remember, NOT a blanket permission for memory writes.
    expect((await h.exec("remember")).isError).toBe(false);
    expect(h.asked).toEqual(["memory_remember:remember"]);
    // The destructive forget must ask for its OWN action instead of reusing
    // the remember grant (this used to slip through without a second prompt).
    expect((await h.exec("forget")).isError).toBe(false);
    expect(h.asked).toEqual(["memory_remember:remember", "memory_remember:forget"]);
    const idx = await Index.create(indexDb(h.root));
    try {
      const kinds = idx.noteList().map((note) => note.kind);
      expect(kinds).toContain("remember");
      expect(kinds).toContain("forget");
    } finally {
      idx.close();
    }
    await h.dispose();
  });

  test("concurrent additive and destructive writes do not share one host prompt", async () => {
    const h = await setup("approval-kind-single-flight", {
      answer: () => new Promise<string>((resolve) => setTimeout(() => resolve("allowed-once"), 20)),
    });
    h.openTurn();
    const [remember, forget] = await Promise.all([h.exec("remember"), h.exec("forget")]);
    expect(remember.isError).toBe(false);
    expect(forget.isError).toBe(false);
    // Different requested actions cannot share an in-flight decision, so each
    // write gets the prompt its own action requires.
    expect(h.asked.slice().sort()).toEqual(["memory_remember:forget", "memory_remember:remember"]);
    await h.dispose();
  });

  test("an ordinary fork (parentSession only) is not fail-closed as a subagent (R1P-2)", async () => {
    const h = await setup("approval-fork", {
      answer: () => "allowed-once",
      headerMeta: { parentSession: "parent-session" },
    });
    h.openTurn();
    // A fork carrying only its source id is NOT a subagent: it keeps the
    // interactive channel and asks normally instead of failing closed.
    expect((await h.exec("forget")).isError).toBe(false);
    expect(h.asked).toEqual(["memory_remember:forget"]);
    await h.dispose();
  });
  test("explicit denial fails the write and keeps the window closed", async () => {
    const h = await setup("approval-denied", { answer: () => "rejected" });
    h.openTurn();
    const remember = await h.exec("remember");
    expect(remember.isError).toBe(true);
    if (remember.isError) expect(remember.error.message).toContain("declined");
    expect(h.asked).toHaveLength(1);
    // Denied window: a destructive write does not prompt again.
    expect((await h.exec("forget")).isError).toBe(true);
    expect(h.asked).toHaveLength(1);
    const idx = await Index.create(indexDb(h.root));
    try {
      expect(idx.noteList()).toHaveLength(0);
      const details = idx.rawAll<{ detail: string }>("SELECT detail FROM audit WHERE action='write.approval'").map((row) => row.detail);
      expect(hasDecision(details, "reject:host-denied")).toBe(true);
    } finally {
      idx.close();
    }
    await h.dispose();
  });

  test("service composed but no answerer: remember allowed with evidence, destructive rejected", async () => {
    const h = await setup("approval-unavailable", { answer: undefined });
    h.openTurn();
    expect((await h.exec("remember")).isError).toBe(false);
    const forget = await h.exec("forget");
    expect(forget.isError).toBe(true);
    if (forget.isError) expect(forget.error.message).toContain("no approval answerer");
    const idx = await Index.create(indexDb(h.root));
    try {
      const details = idx.rawAll<{ detail: string }>("SELECT detail FROM audit WHERE action='write.approval'").map((row) => row.detail);
      expect(hasDecision(details, "allow:additive:no-answerer")).toBe(true);
      expect(hasDecision(details, "reject:no-answerer")).toBe(true);
    } finally {
      idx.close();
    }
    await h.dispose();
  });

  test("subagent: additive allowed with self-audit, destructive rejected, host never prompted", async () => {
    const h = await setup("approval-subagent", {
      answer: () => "allowed-once",
      headerMeta: { origin: "subagent", delegationDepth: 1 },
    });
    h.openTurn();
    expect((await h.exec("remember")).isError).toBe(false);
    expect((await h.exec("forget")).isError).toBe(true);
    expect(h.asked).toHaveLength(0);
    const idx = await Index.create(indexDb(h.root));
    try {
      const details = idx.rawAll<{ detail: string }>("SELECT detail FROM audit WHERE action='write.approval'").map((row) => row.detail);
      expect(hasDecision(details, "allow:additive:subagent")).toBe(true);
      expect(hasDecision(details, "reject:forget")).toBe(true);
    } finally {
      idx.close();
    }
    await h.dispose();
  });

  test("nested subagent (delegationDepth 2) is classified the same way", async () => {
    const h = await setup("approval-nested", {
      answer: () => "allowed-once",
      headerMeta: { origin: "subagent", delegationDepth: 2, parentSession: "child-1" },
    });
    h.openTurn();
    expect((await h.exec("remember")).isError).toBe(false);
    expect((await h.exec("forget")).isError).toBe(true);
    expect(h.asked).toHaveLength(0);
    await h.dispose();
  });

  test("mode always asks on every write; an allowed-once grant still allows the additive one", async () => {
    const h = await setup("approval-always", { answer: () => "allowed-once", config: { writeApproval: "always" } });
    h.openTurn();
    expect((await h.exec("remember")).isError).toBe(false);
    expect((await h.exec("remember")).isError).toBe(false);
    expect(h.asked).toHaveLength(2);
    expect((await h.exec("forget")).isError).toBe(false);
    expect(h.asked).toHaveLength(3);
    await h.dispose();
  });

  test("mode off: additive self-audited, destructive rejected without prompting", async () => {
    const h = await setup("approval-off", { answer: () => "allowed-once", config: { writeApproval: "off" } });
    h.openTurn();
    expect((await h.exec("remember")).isError).toBe(false);
    const forget = await h.exec("forget");
    expect(forget.isError).toBe(true);
    if (forget.isError) expect(forget.error.message).toContain("write approval is off");
    expect(h.asked).toHaveLength(0);
    await h.dispose();
  });

  test("concurrent windows: two sessions ask independently", async () => {
    const root = tempRoots.root("memcurio-approval-concurrent-");
    const host = await createTestHost();
    const fibers: Fiber[] = [...host.fibers];
    fibers.push(await host.ctx.plugin(ApprovalService, { policy: "ask" }));
    const sessions = ["concurrent-a", "concurrent-b"].map((id) => {
      const session = host.ctx.sessions.prepare(SessionId(id), { meta: { cwd: join(root, "workspace") } });
      const detach = host.ctx.sessions.enter(session);
      host.ctx.sessions.announce(session);
      return { session, detach };
    });
    const pluginFiber = await host.ctx.plugin(plugin, {
      root,
      scope: "global",
      injectContext: false,
      provider: "test",
      model: "test",
    });
    const first = sessions[0]?.session as Session;
    await host.ctx.sessions.flush(first);
    const asked: string[] = [];
    host.ctx.on("approval/request", (() => {
      asked.push("ask");
      return new Promise<string>((resolve) => setTimeout(() => resolve("allowed-once"), 10));
    }) as never, { global: true });
    for (const { session } of sessions) session.append("turn/start", { turn: 1 });
    const execFor = (session: Session, suffix: string) => executeOne(host.ctx, {
      callId: ToolCallId("concurrent-" + suffix),
      name: "memory_remember",
      arguments: { content: "concurrent fact " + suffix, kind: "forget" },
      agent: { session },
    });
    const [firstResult, secondResult] = await Promise.all([
      execFor(sessions[0]?.session as Session, "a"),
      execFor(sessions[1]?.session as Session, "b"),
    ]);
    expect(firstResult.isError).toBe(false);
    expect(secondResult.isError).toBe(false);
    expect(asked).toHaveLength(2);
    for (const { detach } of sessions) detach();
    await pluginFiber.dispose();
    for (const fiber of fibers.reverse()) await fiber.dispose();
  });

  test("concurrent writes in ONE window share a single host prompt", async () => {
    const h = await setup("approval-single-flight", { answer: () => new Promise<string>((resolve) => setTimeout(() => resolve("allowed-once"), 20)) });
    h.openTurn();
    const [first, second] = await Promise.all([h.exec("forget"), h.exec("forget")]);
    expect(first.isError).toBe(false);
    expect(second.isError).toBe(false);
    expect(h.asked).toHaveLength(1);
    await h.dispose();
  });
});

describe("R3-S5 write.approval evidence", () => {
  test("evidence rows are attributable to a session, tool and call", async () => {
    const h = await setup("approval-attributable", { mountApproval: false });
    h.openTurn();
    expect((await h.exec("remember")).isError).toBe(false);
    const idx = await Index.create(indexDb(h.root));
    try {
      const rows = idx.rawAll<{ detail: string }>("SELECT detail FROM audit WHERE action='write.approval'");
      expect(rows).toHaveLength(1);
      const detail = rows[0]?.detail ?? "";
      // The decision stays first (existing evidence consumers keep matching),
      // but the row is now traceable to the exact session/tool/call.
      expect(detail.startsWith("allow:additive:no-channel")).toBe(true);
      expect(detail).toContain(`session=${String(h.session.id)}`);
      expect(detail).toContain("tool=memory_remember");
      expect(detail).toContain("call=");
    } finally {
      idx.close();
    }
    await h.dispose();
  });

  test("a failed evidence write is logged and counted, never silently dropped (R3-S5)", async () => {
    const h = await setup("approval-audit-down", { answer: () => "allowed-once" });
    const logs: Message[] = [];
    h.ctx.logger.exporter({ levels: { default: 3 }, export: (message) => { logs.push(message); } });
    // Only the write.approval INSERT fails: a statement-level fault, exactly
    // the case where the write itself must not be turned into a tool error.
    const writer = await Index.create(indexDb(h.root));
    try {
      writer.driver.exec(
        "CREATE TRIGGER fail_write_approval BEFORE INSERT ON audit WHEN NEW.action = 'write.approval' BEGIN SELECT RAISE(ABORT, 'audit down'); END",
      );
    } finally {
      writer.close();
    }
    h.openTurn();
    // Audit rows are evidence, never approval: the host-approved destructive
    // write still lands, but it must leave a trace (log + durable counter).
    expect((await h.exec("forget")).isError).toBe(false);
    const idx = await Index.create(indexDb(h.root));
    try {
      expect(idx.rawAll("SELECT rowid FROM audit WHERE action='write.approval'")).toHaveLength(0);
      expect(idx.noteList().map((note) => note.kind)).toEqual(["forget"]);
      expect(idx.metaGet("write_approval_audit_failures")).toBe("1");
    } finally {
      idx.close();
    }
    const warning = logs.find((message) => message.type === "warn" && String(message.args[0]).includes("write.approval audit failed"));
    expect(warning).toBeDefined();
    // The warn itself names the kind/session/tool so the operator can scope it.
    expect(warning?.args.map(String).join(" ")).toContain(String(h.session.id));
    await h.dispose();
  });
});

describe("task3b security evidence (ledger mirror, note provenance)", () => {
  test("memory_remember records the host session and channel on the note row", async () => {
    const h = await setup("approval-provenance", { mountApproval: false });
    h.openTurn();
    expect((await h.exec("remember")).isError).toBe(false);
    const idx = await Index.create(indexDb(h.root));
    try {
      const notes = idx.noteList();
      expect(notes).toHaveLength(1);
      // B7/v12 provenance: recorded evidence for later revoke/traceability,
      // never an authority input.
      expect(notes[0]).toMatchObject({
        kind: "remember",
        sessionId: String(h.session.id),
        origin: "memory_remember",
        applied: false,
        revokedAt: null,
      });
    } finally {
      idx.close();
    }
    await h.dispose();
  });

  test("write.approval is mirrored into the hash-chained security ledger", async () => {
    const h = await setup("approval-ledger", { mountApproval: false });
    h.openTurn();
    expect((await h.exec("remember")).isError).toBe(false);
    expect((await h.exec("forget")).isError).toBe(true);

    const events = listSecurityEvents(h.root, { action: "write.approval" });
    expect(events).toHaveLength(2);
    // Newest first: the refused destructive write and the additive allow.
    expect(events[0]?.ns).toBe("forget");
    expect(events[0]?.detail.startsWith("reject:forget")).toBe(true);
    expect(events[0]?.detail).toContain(`session=${String(h.session.id)}`);
    expect(events[0]?.detail).toContain("tool=memory_remember");
    expect(events[0]?.detail).toContain("call=");
    expect(events[1]?.ns).toBe("remember");
    expect(events[1]?.detail.startsWith("allow:additive:no-channel")).toBe(true);
    expect(verifySecurityLedger(h.root).ok).toBe(true);
    await h.dispose();
  });

  test("the ledger keeps the approval evidence when the audit INSERT fails", async () => {
    const h = await setup("approval-ledger-audit-down", { answer: () => "allowed-once" });
    // Only the write.approval INSERT fails: a statement-level fault. The write
    // itself must still land (audit is evidence, not approval) and the
    // hash-chained ledger must still hold the attributable decision.
    const writer = await Index.create(indexDb(h.root));
    try {
      writer.driver.exec(
        "CREATE TRIGGER fail_write_approval BEFORE INSERT ON audit WHEN NEW.action = 'write.approval' BEGIN SELECT RAISE(ABORT, 'audit down'); END",
      );
    } finally {
      writer.close();
    }
    h.openTurn();
    expect((await h.exec("forget")).isError).toBe(false);
    const idx = await Index.create(indexDb(h.root));
    try {
      expect(idx.rawAll("SELECT rowid FROM audit WHERE action='write.approval'")).toHaveLength(0);
    } finally {
      idx.close();
    }
    const events = listSecurityEvents(h.root, { action: "write.approval" });
    expect(events).toHaveLength(1);
    expect(events[0]?.detail.startsWith("allow:host-approved")).toBe(true);
    expect(events[0]?.detail).toContain(`session=${String(h.session.id)}`);
    expect(verifySecurityLedger(h.root).ok).toBe(true);
    await h.dispose();
  });
});

