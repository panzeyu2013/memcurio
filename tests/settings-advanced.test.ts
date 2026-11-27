/**
 * R2-6: the A10 write-approval cadence and the A11 subagent extraction policy
 * were schema-only: they had defaults, but the settings view did not expose
 * them and the client form could not stage them. This suite pins the visible
 * contract (server view + client decode/draft/atomic plan).
 */
import { describe, expect, test } from "bun:test";

import {
  DEFAULT_SUBAGENT_EXTRACTION,
  DEFAULT_WRITE_APPROVAL,
  MemcurioSettingsController,
  decodeSettings,
  overriddenFields,
  type MemcurioSettingsView,
} from "../client/settings/controller.js";
import { SettingsFormModel } from "../client/settings/draft.js";
import { settingsView } from "../src/plugin/settings.js";
import { FakeSettingsPort } from "./support/settings-port.js";

const BASE: MemcurioSettingsView = { scope: "workspace", injectContext: true, registerTools: true };

class DraftScope extends FakeSettingsPort {
  constructor() {
    super({ emitOnLand: true });
  }
}

function model(scope: DraftScope): { form: SettingsFormModel; controller: MemcurioSettingsController } {
  const controller = new MemcurioSettingsController(scope, { writeDeadlineMs: 50 });
  const form = new SettingsFormModel(controller);
  controller.start();
  form.start();
  return { form, controller };
}

describe("settingsView exposes the advanced keys (R2-6)", () => {
  test("defaults mirror the schema and volatile references read fresh", () => {
    let approval: "off" | "once-per-window" | "always" = "off";
    let subagent: "keep" | "skip" = "keep";
    const config = {
      writeApproval: { get: () => approval },
      subagentExtraction: { get: () => subagent },
    } as never;
    expect(settingsView(config)).toMatchObject({ writeApproval: "off", subagentExtraction: "keep" });
    approval = "always";
    subagent = "skip";
    expect(settingsView(config)).toMatchObject({ writeApproval: "always", subagentExtraction: "skip" });
    expect(settingsView({}).writeApproval).toBe("once-per-window");
    expect(settingsView({}).subagentExtraction).toBe("keep");
  });
});

describe("client view decode keeps the new keys optional (older Hosts)", () => {
  test("valid values decode, malformed ones are dropped", () => {
    expect(decodeSettings({ writeApproval: "always", subagentExtraction: "skip" })).toMatchObject({
      writeApproval: "always",
      subagentExtraction: "skip",
    });
    // A partial/malformed host payload must not add invented keys.
    expect(decodeSettings({ writeApproval: "sometimes", subagentExtraction: 3 })).not.toHaveProperty("writeApproval");
    expect(decodeSettings(undefined).writeApproval).toBeUndefined();
    expect(overriddenFields({ writeApproval: "off", scope: "global" })).toEqual(["scope", "writeApproval"]);
  });
});

describe("staged form for writeApproval / subagentExtraction (R2-6)", () => {
  test("stages both selects and writes them in ONE atomic plan", async () => {
    const scope = new DraftScope();
    const { form } = model(scope);
    expect(form.writeApproval().value).toBe(DEFAULT_WRITE_APPROVAL);
    expect(form.subagentExtraction().value).toBe(DEFAULT_SUBAGENT_EXTRACTION);
    expect(form.shell().dirty).toBe(false);

    form.editWriteApproval("off");
    form.editSubagentExtraction("skip");
    expect(form.shell().dirtyCount).toBe(2);
    expect(form.writeApproval().dirty).toBe(true);
    expect(scope.mutations).toHaveLength(0);

    expect(await form.save()).toEqual({ ok: true });
    expect(scope.mutations[0]?.ops).toEqual([
      { op: "set", path: ["writeApproval"], value: "off" },
      { op: "set", path: ["subagentExtraction"], value: "skip" },
    ]);
    expect((scope.snapshot.user as Record<string, unknown>).writeApproval).toBe("off");
    expect((scope.snapshot.user as Record<string, unknown>).subagentExtraction).toBe("skip");
    expect(form.shell().dirty).toBe(false);
  });

  test("reverting to the deployment default is an unset, never a pinned duplicate", async () => {
    const scope = new DraftScope();
    scope.snapshot = {
      ...scope.snapshot,
      base: { ...BASE, writeApproval: "once-per-window" },
      value: { ...BASE, writeApproval: "always" },
      user: { writeApproval: "always" },
    };
    const { form } = model(scope);
    expect(form.writeApproval().overridden).toBe(true);
    form.editWriteApproval("once-per-window");
    expect(await form.save()).toEqual({ ok: true });
    expect(scope.mutations[0]?.ops).toEqual([{ op: "unset", path: ["writeApproval"] }]);

    form.editSubagentExtraction("skip");
    form.resetField("subagentExtraction");
    expect(form.shell().dirty).toBe(false);
    expect(form.resetVisible).toBeDefined();
  });

  test("the overridden badge follows the user layer and reset restores the base", () => {
    const scope = new DraftScope();
    scope.snapshot = {
      ...scope.snapshot,
      base: { ...BASE, subagentExtraction: "keep" },
      value: { ...BASE, subagentExtraction: "skip" },
      user: { subagentExtraction: "skip" },
    };
    const { form } = model(scope);
    expect(form.subagentExtraction()).toMatchObject({ value: "skip", baseValue: "keep", overridden: true });
    form.resetField("writeApproval");
    expect(form.writeApproval().value).toBe(DEFAULT_WRITE_APPROVAL);
    expect(form.shell().dirty).toBe(false);
  });
});
