/**
 * The system-prompt guide row: pure derivations (prompt -> section -> state ->
 * view node), the registration seams, and the degradation paths. The row exists
 * because the read-path guide is a SYSTEM PROMPT section since v1.9, so the
 * injected-message row alone left its injection invisible (the same gap
 * dsh-chamber-mcp closes for MCP tools).
 */
import { describe, expect, test } from "bun:test";

import { renderReadPathInstructions } from "../src/core/inject.js";
import {
  GUIDE_NODE_KIND,
  GUIDE_SECTION_NAME,
  GUIDE_TOOL_NAMES,
  sectionUpdatesOf,
  createGuideNodeDefinition,
  extractGuideSection,
  guideDetailOf,
  guideSignature,
  promptTextOf,
  registerGuideRow,
  type GuideContextReaderLike,
  type GuideScope,
  type GuideState,
} from "../client/ui/guide-row.js";

/** The live guide text: the row must track the prompt it describes, so this
 *  suite imports the generator instead of mirroring its lines. */
const GUIDE = renderReadPathInstructions();

const PROMPT = [
  "# Harness identity",
  "",
  "You are an AI agent.",
  "",
  GUIDE,
  "",
  "## Writing code for run_code",
  "",
  "Program instructions.",
].join("\n");

function systemEvent(seq: number, text: string): { type: string; seq: number; data: unknown } {
  return { type: "system/message", seq, data: { message: { role: "system", content: [{ type: "text", text }] } } };
}

/** One incremental `system/message`: sections carry instruction offsets, not
 *  the whole prompt (0.2.3 and later). */
function deltaEvent(
  seq: number,
  sections: readonly { name: string; state?: "active" | "retired"; text?: string }[],
  options: { reset?: boolean } = {},
): { type: string; seq: number; data: unknown } {
  const content: unknown[] = [];
  const entries = sections.map((section) => {
    if (section.state === "retired") return { name: section.name, state: "retired" };
    const contentIndex = content.length;
    content.push({ type: "text", text: section.text ?? "" });
    return { name: section.name, state: "active", order: 100, contentIndex };
  });
  return {
    type: "system/message",
    seq,
    data: {
      message: {
        role: "system",
        content,
        source: { kind: "system-prompt", sections: entries, ...(options.reset === true ? { reset: true } : {}) },
      },
    },
  };
}

function readerWith(state: GuideState | undefined): GuideContextReaderLike {
  return {
    previous: <State,>(kind: string): { readonly state?: State } | undefined =>
      kind === GUIDE_NODE_KIND && state !== undefined ? { state: state as unknown as State } : undefined,
  };
}

describe("guide section extraction", () => {
  test("promptTextOf joins the text parts of a system message", () => {
    expect(promptTextOf(systemEvent(1, "abc").data)).toBe("abc");
    expect(promptTextOf({ message: { content: [{ type: "text", text: "a" }, { type: "image" }, { type: "text", text: "b" }] } })).toBe("a\nb");
    expect(promptTextOf(undefined)).toBe("");
    expect(promptTextOf({ message: {} })).toBe("");
  });

  test("extractGuideSection returns memcurio's section only, bounded at the next heading", () => {
    const section = extractGuideSection(PROMPT);
    expect(section).toBe(GUIDE);
    expect(section).not.toContain("run_code");
  });

  test("a prompt without the marker carries no section", () => {
    expect(extractGuideSection("# Harness identity\n\nno memory here\n")).toBeUndefined();
    expect(extractGuideSection("")).toBeUndefined();
  });

  test("a section at the end of the prompt is complete", () => {
    expect(extractGuideSection(`intro\n\n${GUIDE}`)).toBe(GUIDE);
  });

  test("the signature is stable, differs between sections, and the detail counts tools", () => {
    expect(guideSignature(GUIDE)).toBe(guideSignature(GUIDE));
    expect(guideSignature(GUIDE)).not.toBe(guideSignature(`${GUIDE}more`));
    const detail = guideDetailOf(GUIDE);
    expect(detail.chars).toBe(GUIDE.length);
    // The registered memory tool set: seven tools (not a scan of the text).
    expect(detail.tools).toBe(7);
    expect(GUIDE_TOOL_NAMES).toHaveLength(7);
  });
});

describe("incremental system messages", () => {
  const definition = createGuideNodeDefinition();

  test("sectionUpdatesOf resolves each section's own text, retirement and reset", () => {
    const updates = sectionUpdatesOf(
      deltaEvent(3, [
        { name: "other", text: "## other\n\nbody" },
        { name: GUIDE_SECTION_NAME, text: GUIDE },
        { name: "gone", state: "retired" },
      ]).data,
    );
    expect(updates?.map((entry) => [entry.name, entry.state, entry.text.length])).toEqual([
      ["other", "active", "## other\n\nbody".length],
      [GUIDE_SECTION_NAME, "active", GUIDE.length],
      ["gone", "retired", 0],
    ]);
    expect(updates?.[0]?.reset).toBe(false);
    expect(sectionUpdatesOf(deltaEvent(4, [{ name: "x", text: "y" }], { reset: true }).data)?.[0]?.reset).toBe(true);
    // A legacy whole-prompt payload carries no sections at all.
    expect(sectionUpdatesOf(systemEvent(5, PROMPT).data)).toBeUndefined();
    expect(sectionUpdatesOf(undefined)).toBeUndefined();
  });

  test("a delta that carries the guide updates the row", () => {
    const state = definition.start(undefined, { event: deltaEvent(4, [{ name: GUIDE_SECTION_NAME, text: GUIDE }]) });
    expect(state.text).toBe(GUIDE);
    expect(state.signature).toBe(guideSignature(GUIDE));
    expect(state.unchanged).toBe(false);
  });

  test("a delta for other sources keeps the predecessor's guide", () => {
    const first = definition.start(undefined, { event: systemEvent(9, PROMPT) });
    const state = definition.start(
      undefined,
      { event: deltaEvent(10, [{ name: "other", text: "## other\n\nbody" }]) },
      readerWith(first),
    );
    expect(state.text).toBe(GUIDE);
    expect(state.unchanged).toBe(true);
  });

  test("retirement and a reset without the guide withdraw the row", () => {
    const first = definition.start(undefined, { event: systemEvent(9, PROMPT) });
    const retired = definition.start(
      undefined,
      { event: deltaEvent(11, [{ name: GUIDE_SECTION_NAME, state: "retired" }]) },
      readerWith(first),
    );
    expect(retired.text).toBe("");
    expect(retired.signature).toBe("");
    const reset = definition.start(
      undefined,
      { event: deltaEvent(12, [{ name: "other", text: "## other\n\nbody" }], { reset: true }) },
      readerWith(first),
    );
    expect(reset.text).toBe("");
  });
});

describe("guide row definition", () => {
  const definition = createGuideNodeDefinition();

  test("matches only system/message events, one start per seq", () => {
    expect(definition.match(systemEvent(9, PROMPT))).toEqual({ id: "9", role: "start" });
    expect(definition.match({ type: "user/message", seq: 3 })).toBeNull();
    expect(definition.match({})).toBeNull();
  });

  test("start carries the section facts and anchors just above the prompt", () => {
    const state = definition.start(undefined, { event: systemEvent(9, PROMPT) });
    expect(state.signature).toBe(guideSignature(GUIDE));
    expect(state.chars).toBe(GUIDE.length);
    expect(state.tools).toBe(7);
    expect(state.text).toBe(GUIDE);
    expect(state.unchanged).toBe(false);
    expect(state.anchorSeq).toBeCloseTo(8.9, 5);
  });

  test("anchors immediately before the system-prompt card (MCP placement)", () => {
    // First step: the card opens at the TURN start, so the row sits at turn - 0.1.
    const first = definition.start(undefined, {
      event: systemEvent(9, PROMPT),
      location: { kind: "step", turn: { turn: 1, start: { seq: 6 } }, step: { step: 1, start: { seq: 8 } } },
    });
    expect(first.anchorSeq).toBeCloseTo(5.9, 5);
    // A later step: the card opens at the STEP start.
    const later = definition.start(undefined, {
      event: systemEvent(41, PROMPT),
      location: { kind: "step", turn: { turn: 2, start: { seq: 30 } }, step: { step: 3, start: { seq: 40 } } },
    });
    expect(later.anchorSeq).toBeCloseTo(39.9, 5);
    // No resolved step location, or a window that lost the start events: just
    // above the system message itself.
    const sessionScoped = definition.start(undefined, { event: systemEvent(9, PROMPT), location: { kind: "session" } });
    expect(sessionScoped.anchorSeq).toBeCloseTo(8.9, 5);
    const noStart = definition.start(undefined, { event: systemEvent(9, PROMPT), location: { kind: "step", step: { step: 2 } } });
    expect(noStart.anchorSeq).toBeCloseTo(8.9, 5);
  });

  test("a predecessor with the same signature marks the state unchanged", () => {
    const first = definition.start(undefined, { event: systemEvent(9, PROMPT) });
    const again = definition.start(undefined, { event: systemEvent(20, PROMPT) }, readerWith(first));
    expect(again.unchanged).toBe(true);
    const changed = definition.start(undefined, { event: systemEvent(21, PROMPT) }, readerWith({ ...first, signature: "deadbeef" }));
    expect(changed.unchanged).toBe(false);
  });

  test("buildViewNode: silent when there is no row to show, hidden when materialized", () => {
    const state = definition.start(undefined, { event: systemEvent(9, PROMPT) });
    expect(definition.buildViewNode({ state: undefined })).toBeNull();
    // No guide in the prompt: no row, and nothing is materialized yet.
    const empty = definition.start(undefined, { event: systemEvent(9, "plain prompt") });
    expect(definition.buildViewNode({ state: empty })).toBeNull();
    // Unchanged with no materialized row: still nothing.
    expect(definition.buildViewNode({ state: { ...state, unchanged: true } })).toBeNull();

    const node = definition.buildViewNode({ state, key: "k", id: "9" });
    expect(node?.kind).toBe(GUIDE_NODE_KIND);
    expect(node?.target).toBe("chat");
    expect(node?.visibility).toBe("visible");
    expect(node).toMatchObject({ anchorSeq: 8.9, location: { kind: "session" } });
    if (node === null) throw new Error("expected a view node");
    expect((node.data as { chars: number }).chars).toBe(GUIDE.length);

    // A later evaluation that turns invisible re-emits HIDDEN instead of null,
    // and keeps the anchor the row was first materialized with.
    const hidden = definition.buildViewNode({
      state: { ...state, unchanged: true },
      key: "k",
      id: "9",
      current: new Map([["chat", { anchorSeq: 8.9 }]]),
    });
    expect(hidden?.visibility).toBe("hidden");
    expect(hidden?.anchorSeq).toBe(8.9);
  });
});

describe("guide row registration", () => {
  test("a host without the optional inject degrades silently", () => {
    expect(() => registerGuideRow({})).not.toThrow();
  });

  test("a throwing inject never escapes into apply", () => {
    expect(() => registerGuideRow({ inject: () => { throw new Error("no conversation lane"); } })).not.toThrow();
  });

  test("registers the definition and the keyed seat inside the scope", () => {
    const calls: string[] = [];
    let registered: unknown;
    const scope: GuideScope = {
      effect: (callback) => {
        calls.push("effect");
        const dispose = callback();
        if (typeof dispose === "function") {
          calls.push("effect-disposer");
          dispose();
        }
        return undefined;
      },
      slots: {
        inject: (seat, callback) => {
          calls.push(`slots.inject:${seat}`);
          callback();
          return undefined;
        },
        register: (options) => {
          calls.push(`slots.register:${String(options.key)}`);
          return undefined;
        },
      },
      uiConversation: {
        events: {
          register: (definition) => {
            registered = definition;
            calls.push("events.register");
            return () => {
              calls.push("definition-disposed");
            };
          },
        },
      },
    };
    registerGuideRow({ inject: (names, apply) => { calls.push(`inject:${names.join(",")}`); apply(scope); } });
    expect(calls).toEqual([
      "inject:uiConversation",
      "effect",
      "events.register",
      "slots.inject:conversation.chat.node",
      `slots.register:${GUIDE_NODE_KIND}`,
      "effect-disposer",
      "definition-disposed",
    ]);
    expect((registered as { kind?: string } | undefined)?.kind).toBe(GUIDE_NODE_KIND);
  });
});
