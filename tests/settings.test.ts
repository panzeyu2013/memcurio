/**
 * Settings-surface tests for the DSH 0.1.7 model: the plugin's own `Config`
 * schema IS the settings namespace, its editable fields are volatile
 * references the Settings page can update without a remount, and the optional
 * settings service receives the page policy plus post-commit change events.
 *
 * The write path itself (schema validation → profile-patch persistence →
 * Loader reconcile) belongs to the upstream config editor; these tests cover
 * the plugin's side of the contract plus the behavior an activation honors.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { join } from "node:path";

import { Context } from "@deepseek-ai/cordis";
import type { Volatile } from "@deepseek-ai/cordis";
import type { PreStepDecision } from "@deepseek-ai/dsh-agent";
import { ToolCallId, createUserMessage } from "@deepseek-ai/dsh-llm";
import { SessionId } from "@deepseek-ai/dsh-session";

import { createTestHost, disposeTestHost, executeOne } from "./support/host.js";
import { createTempRoots } from "./support/temp.js";
import type { TestHost } from "./support/host.js";
import { writeWorkspaceText } from "../src/core/workspace.js";
import { hostBridgeForRoot } from "../src/plugin/index.js";
import { installMemcurioSettings, pinnedRoute, settingsView, workspacePolicyView } from "../src/plugin/settings.js";

const plugin = await import("../src/plugin/index.js");

const tempRoots = createTempRoots();

afterEach(() => {
  tempRoots.cleanup();
});

function temporaryRoot(): string {
  return tempRoots.root("memcurio-settings-");
}

/** Real host services, no settings provider: the plugin config IS the
 *  settings surface; the executor is still required because tool calls run
 *  through ctx.tools.execute and prompt assembly asks it for schemas. */
function harness(): Promise<TestHost> {
  return createTestHost();
}

const disposeFibers = disposeTestHost;

describe("memcurio config schema", () => {
  test("provides the composition defaults and validates every field", () => {
    const defaults = plugin.Config({}) as unknown as {
      storeRetentionDays: number;
      storeTrashDays: number;
      storeGcScope: string;
      storeEmptyStoreHours: number;
    };
    const view = settingsView(plugin.Config({}) as never);
    expect(view.storeRetentionDays).toBe(0.5);
    expect(view.storeTrashDays).toBe(7);
    expect(defaults.storeGcScope).toBe("all");
    expect(defaults.storeEmptyStoreHours).toBe(3);
    expect(view).toEqual({
      scope: "workspace",
      injectContext: true,
      registerTools: true,
      storeRetentionDays: 0.5,
      storeTrashDays: 7,
      // R2-6: both A10/A11 fields are part of the visible settings view now.
      writeApproval: "once-per-window",
      subagentExtraction: "keep",
      searchBackend: "lexical",
    });
    expect(() => plugin.Config({ injectContext: "false" } as never)).toThrow();
    expect(() => plugin.Config({ scope: "elsewhere" } as never)).toThrow();
    expect(() => plugin.Config({ injectBudgetTokens: 10 })).toThrow(/128/);
  });
});

describe("live settings view", () => {
  test("reads volatile references fresh, so a committed write needs no remount", () => {
    let scope: "workspace" | "global" = "workspace";
    let budget: number | undefined;
    let route: { provider?: string; model?: string } = {};
    const config = {
      root: "/tmp/live",
      scope: { get: () => scope },
      injectContext: { get: () => true },
      registerTools: { get: () => true },
      injectBudgetTokens: { get: () => budget },
      provider: { get: () => route.provider },
      model: { get: () => route.model },
    };
    expect(settingsView(config)).toEqual({
      scope: "workspace",
      injectContext: true,
      registerTools: true,
      storeRetentionDays: 0.5,
      storeTrashDays: 7,
      writeApproval: "once-per-window",
      subagentExtraction: "keep",
      searchBackend: "lexical",
    });
    scope = "global";
    budget = 900;
    route = { provider: "p", model: "m" };
    expect(settingsView(config)).toMatchObject({
      scope: "global",
      injectBudgetTokens: 900,
      provider: "p",
      model: "m",
    });
  });

  test("the B5 retrieval backend defaults to lexical, switches to fts5, and refuses a malformed value", () => {
    expect(settingsView({}).searchBackend).toBe("lexical");
    expect(settingsView({ searchBackend: "fts5" }).searchBackend).toBe("fts5");
    // A stale/unknown persisted value must not disable search: the resolver
    // falls back to the reference backend the same way the schema default does.
    expect(settingsView({ searchBackend: "bogus" as never }).searchBackend).toBe("lexical");
  });

  test("the resolved workspace policy view normalizes overrides", () => {
    const config = plugin.Config({
      defaultWorkspaceEnabled: false,
      workspaceOverrides: { "/a": { enabled: false }, "no-cwd": { enabled: true } },
    }) as never;
    expect(workspacePolicyView(config)).toEqual({
      defaultEnabled: false,
      overrides: { "/a": { enabled: false }, "no-cwd": { enabled: true } },
    });
  });

  test("plain values and absent fields fall back exactly like the Loader defaults", () => {
    expect(settingsView({ scope: "global", injectContext: false, registerTools: false })).toEqual({
      scope: "global",
      injectContext: false,
      registerTools: false,
      storeRetentionDays: 0.5,
      storeTrashDays: 7,
      writeApproval: "once-per-window",
      subagentExtraction: "keep",
      searchBackend: "lexical",
    });
    expect(settingsView({})).toEqual({
      scope: "workspace",
      injectContext: true,
      registerTools: true,
      storeRetentionDays: 0.5,
      storeTrashDays: 7,
      writeApproval: "once-per-window",
      subagentExtraction: "keep",
      searchBackend: "lexical",
    });
    // The schema accepts `null` for an absent optional half; the view treats
    // it as absent, while falsy scalars remain real values.
    expect(
      settingsView({
        scope: { get: () => null } as unknown as Volatile<"workspace">,
        provider: { get: () => "" },
        injectBudgetTokens: { get: () => 0 },
      }),
    ).toEqual({
      scope: "workspace",
      injectContext: true,
      registerTools: true,
      injectBudgetTokens: 0,
      provider: "",
      storeRetentionDays: 0.5,
      storeTrashDays: 7,
      writeApproval: "once-per-window",
      subagentExtraction: "keep",
      searchBackend: "lexical",
    });
  });
});

describe("settings service wiring", () => {
  test("suppresses the generated page and reports post-commit changes for memcurio only", async () => {
    const ctx = new Context();
    const configureCalls: Array<{ presentation: { auto?: boolean }; owner: unknown }> = [];
    const reflect = (ctx as unknown as { reflect: { provide(name: string, value: unknown): void } }).reflect;
    reflect.provide("settings", {
      configure(presentation: { auto?: boolean }, owner?: unknown) {
        configureCalls.push({ presentation, owner });
        return () => undefined;
      },
    });
    let scope: "workspace" | "global" = "workspace";
    const config = {
      scope: { get: () => scope },
      injectContext: { get: () => true },
      registerTools: { get: () => true },
    };
    const seen: unknown[] = [];
    installMemcurioSettings(ctx, config, { onChange: (next) => seen.push(next) });
    await ctx.fiber.await();
    // The shipped panel replaces the auto-generated page, and the policy is
    // registered on THIS plugin's fiber.
    expect(configureCalls).toHaveLength(1);
    expect(configureCalls[0]?.presentation).toEqual({ auto: false });
    expect(configureCalls[0]?.owner).toBe(ctx.fiber);
    // Another namespace's document change is ignored.
    ctx.emit("settings/document-updated", "other-plugin" as never, 1);
    expect(seen).toHaveLength(0);
    // Ours reports the freshly read value.
    scope = "global";
    ctx.emit("settings/document-updated", "memcurio" as never, 2);
    expect(seen).toEqual([
      {
        scope: "global",
        injectContext: true,
        registerTools: true,
        storeRetentionDays: 0.5,
        storeTrashDays: 7,
        writeApproval: "once-per-window",
        subagentExtraction: "keep",
        searchBackend: "lexical",
      },
    ]);
  });
});

describe("resolved settings behaviour", () => {
  test("the injection toggle is honored on activation and after a settings update", async () => {
    const root = temporaryRoot();
    const workdir = join(root, "workspace");
    const { ctx, fibers } = await harness();
    const session = ctx.sessions.prepare(SessionId("settings-prestep"), { meta: { cwd: workdir } });
    const detach = ctx.sessions.enter(session);
    ctx.sessions.announce(session);
    const fiber = await ctx.plugin(plugin, { root, scope: "global", injectContext: true });
    await ctx.sessions.flush(session);
    // v1.9: only memory DATA is injected, so the store needs a summary.
    writeWorkspaceText(root, "memory_summary.md", "v1\n\n## Prefs\n\n- keep it short\n");

    const agent = { session, options: {} } as never;
    const userMsg = createUserMessage({ content: [{ type: "text", text: "hello" }], source: { kind: "user" } });
    const payload = {
      agent,
      messages: [userMsg],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
    } as never;
    const defaultNext = async (): Promise<PreStepDecision> => ({ kind: "enter", messages: [userMsg] });
    const carrier = { [Context.filter]: () => false } as never;

    const injected = await ctx.waterfall(carrier, "agent/pre-step", payload, defaultNext);
    if (injected.kind !== "enter") throw new Error("expected enter");
    expect(injected.messages).toHaveLength(2); // user message + memory context

    // The Settings page commits the new value; the Loader re-activates with it.
    fiber.update({ root, scope: "global", injectContext: false });
    await fiber.await();
    const skipped = await ctx.waterfall(carrier, "agent/pre-step", payload, defaultNext);
    if (skipped.kind !== "enter") throw new Error("expected enter");
    expect(skipped.messages).toHaveLength(1);

    detach();
    await fiber.dispose();
    await disposeFibers(fibers);
  });

  test("registerTools registers the native tools only when enabled", async () => {
    const offRoot = temporaryRoot();
    const off = await harness();
    const offFiber = await off.ctx.plugin(plugin, { root: offRoot, scope: "global", registerTools: false });
    expect(off.ctx.tools.get("memory_search")).toBeUndefined();
    await offFiber.dispose();
    await disposeFibers(off.fibers);

    const onRoot = temporaryRoot();
    const on = await harness();
    const onFiber = await on.ctx.plugin(plugin, { root: onRoot, scope: "global", registerTools: true });
    expect(on.ctx.tools.get("memory_search")).toBeDefined();
    await onFiber.dispose();
    await disposeFibers(on.fibers);
  });

  test("a lone route half is refused at resolution time (cross-field guard)", async () => {
    const root = temporaryRoot();
    const { ctx, fibers } = await harness();
    const fiber = await ctx.plugin(plugin, { root, scope: "global" });
    expect(() => fiber.update({ root, scope: "global", provider: "only-provider" })).toThrow(/together/);
    expect(() => fiber.update({ root, scope: "global", model: "only-model" })).toThrow(/together/);
    await fiber.dispose();
    await disposeFibers(fibers);
  });

  test("empty provider/model is refused by the resolution guard", async () => {
    const root = temporaryRoot();
    const { ctx, fibers } = await harness();
    const fiber = await ctx.plugin(plugin, { root, scope: "global" });
    expect(() => fiber.update({ root, scope: "global", provider: "", model: "" })).toThrow(/non-empty/);
    await fiber.dispose();
    await disposeFibers(fibers);
  });

  test("the guard claims only this entry and leaves with the plugin fiber", async () => {
    const root = temporaryRoot();
    const { ctx, fibers } = await harness();
    const fiber = await ctx.plugin(plugin, { root, scope: "global" });
    // `fiber.resolveConfig` is the seam a Settings write uses: the config
    // editor resolves the candidate on the entry fiber before it persists
    // anything. Driving it (instead of a hand-built waterfall call) keeps this
    // test honest across host lines whose dispatch shape differs.
    expect(() => fiber.resolveConfig({ root, scope: "global", provider: "only" })).toThrow(/together/);
    expect(() => fiber.resolveConfig({ root, scope: "global", model: "only" })).toThrow(/together/);
    // A reference-shaped candidate is unwrapped before the rule runs.
    const refHalf = { root, scope: "global", provider: { get: () => "only" } };
    expect(() => fiber.resolveConfig(refHalf)).toThrow(/together/);
    // Both the complete pair and the "neither half" default resolve.
    expect(() => fiber.resolveConfig({ root, scope: "global", provider: "p", model: "m" })).not.toThrow();
    expect(() => fiber.resolveConfig({ root, scope: "global" })).not.toThrow();
    // Another plugin may declare its own `provider` without a `model`; the
    // guard compares the dispatch owner with THIS entry's fiber and leaves it
    // alone (a wrong owner test would refuse every other plugin's config).
    const other = await ctx.plugin(
      { name: "other-provider-owner", apply: () => {} },
      { provider: "unrelated" } as never,
    );
    expect(other).toBeDefined();
    await other.dispose();
    await fiber.dispose();
    // Disposal removes the listener: the same candidate no longer trips it.
    expect(() => fiber.resolveConfig({ root, scope: "global", provider: "only" })).not.toThrow();
    await disposeFibers(fibers);
  });

  test("serves both published config-dispatch shapes", async () => {
    const root = temporaryRoot();
    const { ctx, fibers } = await harness();
    const fiber = await ctx.plugin(plugin, { root, scope: "global" });
    const half = { root, scope: "global", provider: "only" };
    const next = (): unknown => half;
    // The suite runs on the newest host line, but the peer range also covers
    // hosts whose `internal/config` still dispatches the older layout
    // (`thisArg` = owner fiber, args = raw + next) while the newer line sends
    // `thisArg` = context, args = owner fiber + next. Both layouts are
    // reachable through `waterfall` on either line, so pin both; one structural
    // type drives them because the two declarations type the list differently.
    const dispatch = (target: typeof fiber.ctx, ...args: unknown[]): unknown =>
      (target.waterfall as unknown as (...inner: unknown[]) => unknown)(...args);
    expect(() => dispatch(fiber.ctx, fiber, "internal/config", half, next)).toThrow(/together/);
    // The newer line passes no thisArg at all, so its receiver is null.
    expect(() => dispatch(fiber.ctx, null, "internal/config", fiber, next)).toThrow(/together/);
    // A dispatch without a continuation is a shape we do not know: cordis's own
    // listener calls next() before ours runs and throws there, so this asserts
    // the runtime refuses the shape — the guard's own throw is defensive and
    // unreachable on the published lines.
    expect(() => dispatch(fiber.ctx, fiber, "internal/config", half)).toThrow();
    // The candidate travels in the first argument only in the old layout, so
    // that is the one place a config carrying `uid`/`ctx` could impersonate the
    // owner. Identity ownership must still claim it (a shape-based rule would
    // skip the entry entirely).
    expect(() => dispatch(fiber.ctx, fiber, "internal/config", { ...half, uid: 1, ctx: {} }, next)).toThrow(/together/);
    // An unrelated owner is left alone in both layouts.
    const other = await ctx.plugin(
      { name: "other-dispatch-owner", apply: () => {} },
      { provider: "unrelated" } as never,
    );
    expect(() => dispatch(other.ctx, other, "internal/config", half, next)).not.toThrow();
    await other.dispose();
    await fiber.dispose();
    await disposeFibers(fibers);
  });

  test("the startup refresh seeds the audit baseline, tags read hits, and reports the resolved scope/budget", async () => {
    const root = temporaryRoot();
    writeWorkspaceText(root, "MEMORY.md", "# heading\nfact line\n");
    const { ctx, fibers } = await harness();
    // Pre-existing audit history + a live session: the plugin's startup
    // refresh must seed the baseline so historic rows never surface.
    const { Index } = await import("../src/core/db.js");
    const { indexDb } = await import("../src/core/paths.js");
    const seedIndex = await Index.create(indexDb(root));
    try {
      seedIndex.audit("adhoc.note", "dsh", "pre-existing note");
    } finally {
      seedIndex.close();
    }
    const session = ctx.sessions.prepare(SessionId("settings-live"), { meta: { cwd: join(root, "workspace") } });
    const detach = ctx.sessions.enter(session);
    ctx.sessions.announce(session);
    const fiber = await ctx.plugin(plugin, { root, scope: "global", injectBudgetTokens: 900 });
    await ctx.sessions.flush(session);

    const bridge = hostBridgeForRoot(root);
    if (!bridge) throw new Error("host bridge missing for root");
    const sink: Array<{ kind: string }> = [];
    bridge.attachSink({ deliver: (deltas) => sink.push(...deltas.map((delta) => ({ kind: delta.kind }))) });

    await bridge.refresh(root);
    expect(sink.filter((delta) => delta.kind === "receipt")).toHaveLength(0);
    expect(JSON.stringify(sink)).not.toContain("pre-existing note");

    // A memory_read now yields a usage tick (the bridge reference is not frozen).
    await executeOne(ctx, {
      callId: ToolCallId("live-memory-read"),
      name: "memory_read",
      arguments: { path: "MEMORY.md" },
      agent: { session },
    });
    expect(sink.some((delta) => delta.kind === "usage-tick")).toBe(true);

    // New audit rows after the seeded baseline do surface as receipts.
    const laterIndex = await Index.create(indexDb(root));
    try {
      laterIndex.audit("adhoc.note", "dsh", "post-enable note");
    } finally {
      laterIndex.close();
    }
    await bridge.refresh(root);
    expect(sink.some((delta) => delta.kind === "receipt")).toBe(true);

    const snapshot = await bridge.snapshot(root, session.id);
    expect(snapshot?.settings.scopeBadge).toBe("global");
    expect(snapshot?.settings.injectBudgetTokens).toBe(900);

    detach();
    await fiber.dispose();
    await disposeFibers(fibers);
  });

  test("the startup refresh seeds the whole audit tail (>500 rows) and coalesces concurrent refreshes", async () => {
    const root = temporaryRoot();
    const { ctx, fibers } = await harness();
    const { Index } = await import("../src/core/db.js");
    const { indexDb } = await import("../src/core/paths.js");
    const seedIndex = await Index.create(indexDb(root));
    try {
      for (let i = 0; i < 620; i += 1) seedIndex.audit("adhoc.note", "dsh", `historic ${i}`);
    } finally {
      seedIndex.close();
    }
    const session = ctx.sessions.prepare(SessionId("settings-seed-tail"), { meta: { cwd: join(root, "workspace") } });
    const detach = ctx.sessions.enter(session);
    ctx.sessions.announce(session);
    const fiber = await ctx.plugin(plugin, { root, scope: "global" });
    const attached = hostBridgeForRoot(root);
    if (!attached) throw new Error("host bridge missing for root");
    const sink: Array<{ kind: string }> = [];
    attached.attachSink({ deliver: (deltas) => sink.push(...deltas.map((delta) => ({ kind: delta.kind }))) });

    // Concurrent refreshes share one projection pass (same settlement).
    const [first, second] = await Promise.all([attached.refresh(root), attached.refresh(root)]);
    expect(first).toBe(second);
    // Not one of the 620 historic rows may surface as a receipt.
    expect(sink.filter((delta) => delta.kind === "receipt")).toHaveLength(0);

    const laterIndex = await Index.create(indexDb(root));
    try {
      laterIndex.audit("adhoc.note", "dsh", "post-seed note");
    } finally {
      laterIndex.close();
    }
    await attached.refresh(root);
    const receipts = sink.filter((delta) => delta.kind === "receipt");
    expect(receipts).toHaveLength(1);

    detach();
    await fiber.dispose();
    await disposeFibers(fibers);
  });
});

describe("pinned worker route rule", () => {
  test("a pinned route requires both non-empty halves", () => {
    const base = {
      scope: "workspace" as const,
      injectContext: true,
      registerTools: true,
      storeRetentionDays: 0.5,
      storeTrashDays: 30,
      writeApproval: "once-per-window" as const,
      subagentExtraction: "keep" as const,
      searchBackend: "lexical" as const,
    };
    expect(pinnedRoute(base)).toBeUndefined();
    expect(pinnedRoute({ ...base, provider: "p" })).toBeUndefined();
    expect(pinnedRoute({ ...base, provider: "p", model: "" })).toBeUndefined();
    expect(pinnedRoute({ ...base, provider: "p", model: "m" })).toEqual({ provider: "p", model: "m" });
  });
});
