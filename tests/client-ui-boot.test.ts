import { afterEach, describe, expect, test } from "bun:test";

import { MemcurioSettingsController } from "../client/settings/controller.js";
import {
  WorkspaceInventoryUnavailableError,
  WorkspacePolicyModel,
  createWorkspaceInventoryClient,
} from "../client/settings/workspaces.js";
import {
  chamberBasePathOf,
  fetchUiBootPayload,
  joinBasePath,
  parseBootPayload,
  resolveUiBasePath,
} from "../client/ui/wire.js";
import { FakeSettingsPort } from "./support/settings-port.js";

/** The page-global the host renders into a native dsh index. */
function setPageBoot(value: unknown): void {
  (globalThis as Record<string, unknown>).__MEMCURIO_UI__ = value;
}

function clearPageBoot(): void {
  delete (globalThis as Record<string, unknown>).__MEMCURIO_UI__;
}

/** The exact structured injection row dsh-host-webserver renders. */
function indexWithBoot(basePath: string, token: string): string {
  return [
    "<!doctype html><html><head>",
    `<script>globalThis["__MEMCURIO_UI__"] = {"basePath":${JSON.stringify(basePath)},"token":${JSON.stringify(token)}}</script>`,
    "</head><body><div id=root></div></body></html>",
  ].join("");
}

const INVENTORY = {
  at: "2026-11-29T00:00:00.000Z",
  scope: "workspace",
  defaultEnabled: true,
  workspaces: [],
};

afterEach(() => {
  clearPageBoot();
});

describe("chamber per-entry base", () => {
  test("reads the ctx service defensively", () => {
    expect(chamberBasePathOf({ get: (name: string) => (name === "chamberBasePath" ? "/api/i/local" : undefined) })).toBe(
      "/api/i/local",
    );
    expect(chamberBasePathOf({})).toBeUndefined();
    expect(chamberBasePathOf(undefined)).toBeUndefined();
    expect(chamberBasePathOf({ get: () => "" })).toBeUndefined();
    expect(
      chamberBasePathOf({
        get: () => {
          throw new Error("service not injected");
        },
      }),
    ).toBeUndefined();
  });

  test("prefixes the instance route without doubling slashes", () => {
    expect(joinBasePath("/api/i/local", "/memcurio")).toBe("/api/i/local/memcurio");
    expect(joinBasePath("/api/i/local/", "memcurio")).toBe("/api/i/local/memcurio");
    expect(resolveUiBasePath(undefined, undefined)).toBe("/memcurio");
    expect(resolveUiBasePath("/custom", undefined)).toBe("/custom");
    expect(resolveUiBasePath(undefined, "/api/i/remote-1")).toBe("/api/i/remote-1/memcurio");
    expect(resolveUiBasePath("/memcurio", "/api/i/remote-1/")).toBe("/api/i/remote-1/memcurio");
  });
});

describe("boot payload parsing", () => {
  test("parses the host's structured global row", () => {
    expect(parseBootPayload(indexWithBoot("/memcurio", "abc123"))).toEqual({ basePath: "/memcurio", token: "abc123" });
    expect(parseBootPayload("<html><head></head></html>")).toBeUndefined();
    expect(
      parseBootPayload('<script>globalThis["__MEMCURIO_UI__"] = {"basePath":"/memcurio"}</script>'),
    ).toEqual({ basePath: "/memcurio" });
    expect(parseBootPayload('<script>globalThis["__MEMCURIO_UI__"] = undefined</script>')).toBeUndefined();
    expect(parseBootPayload('<script>globalThis["__MEMCURIO_UI__"] = {broken}</script>')).toBeUndefined();
    expect(parseBootPayload('<script>globalThis["__OTHER__"] = {"token":"x"}</script>')).toBeUndefined();
  });

  test("fetches once per entry and caches only a token-bearing payload", async () => {
    const calls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(indexWithBoot("/memcurio", "tok-1"), { status: 200, headers: { "content-type": "text/html" } });
    }) as typeof fetch;
    try {
      const base = "/api/i/boot-cache-1";
      expect(await fetchUiBootPayload(base)).toEqual({ basePath: "/memcurio", token: "tok-1" });
      expect(await fetchUiBootPayload(base)).toEqual({ basePath: "/memcurio", token: "tok-1" });
      expect(calls).toEqual(["/api/i/boot-cache-1/"]);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("an aborted read is a retryable failure, not an absent payload", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new Error("aborted"));
        });
      })) as unknown as typeof fetch;
    try {
      await expect(fetchUiBootPayload("/api/i/boot-timeout", undefined, 5)).rejects.toThrow("aborted");
    } finally {
      globalThis.fetch = original;
    }
  });

  test("concurrent reads share one index request", async () => {
    let calls = 0;
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = globalThis.fetch;
    globalThis.fetch = (async () => {
      calls += 1;
      await gate;
      return new Response(indexWithBoot("/memcurio", "tok-concurrent"), {
        status: 200,
        headers: { "content-type": "text/html" },
      });
    }) as unknown as typeof fetch;
    try {
      const first = fetchUiBootPayload("/api/i/boot-concurrent");
      const second = fetchUiBootPayload("/api/i/boot-concurrent");
      release?.();
      const [a, b] = await Promise.all([first, second]);
      expect(calls).toBe(1);
      expect(a).toEqual({ basePath: "/memcurio", token: "tok-concurrent" });
      expect(b).toEqual(a);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("a non-OK index throws (retryable), an unparsable one resolves undefined", async () => {
    const original = globalThis.fetch;
    try {
      globalThis.fetch = (async () => new Response("nope", { status: 502 })) as unknown as typeof fetch;
      await expect(fetchUiBootPayload("/api/i/boot-502")).rejects.toThrow("memcurio boot payload: 502");
      globalThis.fetch = (async () => new Response("<html></html>", { status: 200 })) as unknown as typeof fetch;
      expect(await fetchUiBootPayload("/api/i/boot-empty")).toBeUndefined();
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("inventory client boot resolution", () => {
  test("a native page without the payload keeps the client off", () => {
    expect(createWorkspaceInventoryClient({ sessionId: () => undefined })).toBeUndefined();
  });

  test("a native page uses its page-global base and token", async () => {
    setPageBoot({ basePath: "/memcurio", token: "page-token" });
    const calls: { url: string; token: string | null }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), token: headers.get("x-memcurio-token") });
      return new Response(JSON.stringify(INVENTORY), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const client = createWorkspaceInventoryClient({ sessionId: () => "s1" });
      if (client === undefined) throw new Error("expected client");
      await client.load();
      expect(calls).toEqual([{ url: "/memcurio/workspaces?session=s1", token: "page-token" }]);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("a chamber entry reads the instance payload and addresses the per-entry base", async () => {
    const bootCalls: string[] = [];
    const calls: { url: string; token: string | null }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), token: headers.get("x-memcurio-token") });
      return new Response(JSON.stringify(INVENTORY), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const client = createWorkspaceInventoryClient({
        sessionId: () => "s1",
        chamberBasePath: "/api/i/remote-1",
        fetchBoot: async (base) => {
          bootCalls.push(base);
          return { basePath: "/memcurio", token: "entry-token" };
        },
      });
      if (client === undefined) throw new Error("expected client");
      await client.load();
      expect(bootCalls).toEqual(["/api/i/remote-1"]);
      expect(calls).toEqual([
        { url: "/api/i/remote-1/memcurio/workspaces?session=s1", token: "entry-token" },
      ]);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("a chamber entry prefers its own payload over the page global", async () => {
    setPageBoot({ basePath: "/memcurio", token: "page-token" });
    const bootCalls: string[] = [];
    const calls: { url: string; token: string | null }[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: String(input), token: headers.get("x-memcurio-token") });
      return new Response(JSON.stringify(INVENTORY), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const client = createWorkspaceInventoryClient({
        sessionId: () => "s1",
        chamberBasePath: "/api/i/remote-3",
        fetchBoot: async (base) => {
          bootCalls.push(base);
          return { basePath: "/memcurio", token: "entry-token" };
        },
      });
      if (client === undefined) throw new Error("expected client");
      await client.load();
      expect(bootCalls).toEqual(["/api/i/remote-3"]);
      expect(calls).toEqual([
        { url: "/api/i/remote-3/memcurio/workspaces?session=s1", token: "entry-token" },
      ]);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("a chamber entry never borrows another entry's page payload", async () => {
    setPageBoot({ basePath: "/memcurio", token: "page-token" });
    const calls: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      return new Response(JSON.stringify(INVENTORY), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const client = createWorkspaceInventoryClient({
        sessionId: () => undefined,
        chamberBasePath: "/api/i/remote-4",
        fetchBoot: async () => undefined,
      });
      if (client === undefined) throw new Error("expected client");
      await expect(client.load()).rejects.toBeInstanceOf(WorkspaceInventoryUnavailableError);
      expect(calls).toEqual([]);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("a chamber entry whose payload cannot be read reports unavailable", async () => {
    const client = createWorkspaceInventoryClient({
      sessionId: () => "s1",
      chamberBasePath: "/api/i/remote-2",
      fetchBoot: async () => undefined,
    });
    if (client === undefined) throw new Error("expected client");
    await expect(client.load()).rejects.toBeInstanceOf(WorkspaceInventoryUnavailableError);
  });

  test("a 403 drops the memoized payload so the next load re-reads the index", async () => {
    const indexReads: string[] = [];
    const inventoryTokens: (string | null)[] = [];
    let version = 1;
    const original = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/")) {
        indexReads.push(url);
        return new Response(indexWithBoot("/memcurio", `tok-${String(version)}`), {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      const token = new Headers(init?.headers).get("x-memcurio-token");
      inventoryTokens.push(token);
      if (token === "tok-1") return new Response("forbidden", { status: 403 });
      return new Response(JSON.stringify(INVENTORY), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const client = createWorkspaceInventoryClient({ sessionId: () => "s1", chamberBasePath: "/api/i/remote-7" });
      if (client === undefined) throw new Error("expected client");
      await expect(client.load()).rejects.toThrow("memcurio workspaces: 403");
      version = 2;
      await client.load();
      expect(indexReads).toEqual(["/api/i/remote-7/", "/api/i/remote-7/"]);
      expect(inventoryTokens).toEqual(["tok-1", "tok-2"]);
    } finally {
      globalThis.fetch = original;
    }
  });

  test("a failed index read stays retryable (not unavailable)", async () => {
    const scope = new FakeSettingsPort({ emitOnLand: true });
    const controller = new MemcurioSettingsController(scope);
    const model = new WorkspacePolicyModel(controller, {
      load: async () => {
        throw new Error("memcurio boot payload: 502");
      },
    });
    try {
      await model.load();
      expect(model.face().status).toBe("error");
    } finally {
      model.dispose();
    }
  });

  test("the panel renders unavailable (not a retryable error) for a missing payload", async () => {
    const scope = new FakeSettingsPort({ emitOnLand: true });
    const controller = new MemcurioSettingsController(scope);
    const model = new WorkspacePolicyModel(controller, {
      load: async () => {
        throw new WorkspaceInventoryUnavailableError();
      },
    });
    try {
      await model.load();
      expect(model.face().status).toBe("unavailable");
      expect(model.face().rows).toEqual([]);
    } finally {
      model.dispose();
    }
  });
});
