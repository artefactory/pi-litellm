import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  fetchUserBudget,
  formatBudget,
  parseKeyHeaders,
  parseUserInfo,
  registerBudget,
} from "../src/budget.ts";

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

describe("formatBudget", () => {
  it("labels the level and shows spend over cap, or spend alone when uncapped", () => {
    assert.equal(formatBudget("budget", { spend: 12.4, max: 50 }), "budget $12.40/$50.00");
    assert.equal(formatBudget("key", { spend: 0.5, max: null }), "key $0.50");
  });
});

describe("parseKeyHeaders", () => {
  it("reads spend and max from LiteLLM headers, whatever their case", () => {
    assert.deepEqual(
      parseKeyHeaders({ "X-LiteLLM-Key-Spend": "241.95", "x-litellm-key-max-budget": "250.01" }),
      { spend: 241.95, max: 250.01 },
    );
  });

  it("treats a missing or non-numeric max as uncapped", () => {
    assert.deepEqual(parseKeyHeaders({ "x-litellm-key-spend": "1.5" }), { spend: 1.5, max: null });
    assert.deepEqual(
      parseKeyHeaders({ "x-litellm-key-spend": "1", "x-litellm-key-max-budget": "None" }),
      { spend: 1, max: null },
    );
  });

  it("ignores responses without a usable spend header", () => {
    assert.equal(parseKeyHeaders({}), undefined);
    assert.equal(parseKeyHeaders({ "content-type": "application/json" }), undefined);
    assert.equal(parseKeyHeaders({ "x-litellm-key-spend": "" }), undefined);
    assert.equal(parseKeyHeaders({ "x-litellm-key-spend": "abc" }), undefined);
  });
});

describe("parseUserInfo", () => {
  it("reads spend and max_budget from /v2/user/info top-level fields", () => {
    assert.deepEqual(parseUserInfo({ spend: 102.19, max_budget: 125 }), {
      spend: 102.19,
      max: 125,
    });
    assert.deepEqual(parseUserInfo({ spend: 3, max_budget: null }), {
      spend: 3,
      max: null,
    });
  });

  it("reads spend and max_budget from /user/info user_info", () => {
    assert.deepEqual(parseUserInfo({ user_info: { spend: 241.95, max_budget: 250.01 } }), {
      spend: 241.95,
      max: 250.01,
    });
    assert.deepEqual(parseUserInfo({ user_info: { spend: 3, max_budget: null } }), {
      spend: 3,
      max: null,
    });
  });

  it("ignores malformed bodies", () => {
    assert.equal(parseUserInfo(undefined), undefined);
    assert.equal(parseUserInfo({}), undefined);
    assert.equal(parseUserInfo({ user_info: { spend: "n/a" } }), undefined);
  });
});

describe("fetchUserBudget", () => {
  const run = (fetch: (url: string) => Promise<Response>) =>
    fetchUserBudget("https://llm.example.com", "sk-test", { fetch });

  it("calls /v2/user/info first with the key as Bearer", async () => {
    const calls: { url: string; auth: string }[] = [];
    const budget = await fetchUserBudget("https://llm.example.com", "sk-test", {
      fetch: async (url, init) => {
        calls.push({ url, auth: (init?.headers as Record<string, string>).Authorization });
        return json({ spend: 3.2, max_budget: 10 });
      },
    });
    assert.deepEqual(budget, { spend: 3.2, max: 10 });
    assert.deepEqual(calls, [
      { url: "https://llm.example.com/v2/user/info", auth: "Bearer sk-test" },
    ]);
  });

  it("falls back to /user/info when /v2/user/info returns 404", async () => {
    const urls: string[] = [];
    const budget = await run(async (url) => {
      urls.push(url);
      if (url.endsWith("/v2/user/info")) return json({}, 404);
      return json({ user_info: { spend: 4.5, max_budget: 20 } });
    });
    assert.deepEqual(budget, { spend: 4.5, max: 20 });
    assert.deepEqual(urls, [
      "https://llm.example.com/v2/user/info",
      "https://llm.example.com/user/info",
    ]);
  });

  it("falls back to /user/info when /v2/user/info returns 403", async () => {
    const budget = await run(async (url) =>
      url.endsWith("/v2/user/info")
        ? json({}, 403)
        : json({ user_info: { spend: 1, max_budget: 2 } }),
    );
    assert.deepEqual(budget, { spend: 1, max: 2 });
  });

  it("reports denied for 400/401/403/404/500 and undefined for transient failures", async () => {
    for (const status of [400, 401, 403, 404, 500])
      assert.equal(await run(async () => json({}, status)), "denied");
    assert.equal(await run(async () => json({}, 503)), undefined);
    assert.equal(
      await run(async () => {
        throw new Error("offline");
      }),
      undefined,
    );
  });
});

describe("registerBudget", () => {
  type Handler = (event: unknown, ctx: unknown) => unknown;

  type Command = { handler: (args: string, ctx: unknown) => unknown };

  function setup(
    hasUI = true,
    getAuth = async () => ({ root: "https://llm.example.com", apiKey: "sk-test" }),
  ) {
    const handlers = new Map<string, Handler>();
    const commands = new Map<string, Command>();
    const statuses: (string | undefined)[] = [];
    const pi = {
      on: (name: string, handler: Handler) => handlers.set(name, handler),
      registerCommand: (name: string, handler: Command) => commands.set(name, handler),
    };
    const ctx = {
      hasUI,
      signal: undefined,
      ui: {
        setStatus: (_key: string, text?: string) => statuses.push(text),
        notify: () => {},
      },
    };
    registerBudget(pi as never, getAuth as never);
    return { handlers, commands, statuses, ctx };
  }

  it("polls once, 15 s after the last agent_end, and not at all without a UI", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let fetches = 0;
    t.mock.method(globalThis, "fetch", async () => {
      fetches++;
      return json({ spend: 5, max_budget: 10 });
    });
    const { handlers, statuses, ctx } = setup();
    handlers.get("agent_end")!({}, ctx);
    handlers.get("agent_end")!({}, ctx);
    t.mock.timers.tick(14_999);
    assert.equal(fetches, 0);
    t.mock.timers.tick(1);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fetches, 1);
    assert.equal(statuses.at(-1), "budget $5.00/$10.00");

    const headless = setup(false);
    headless.handlers.get("agent_end")!({}, headless.ctx);
    t.mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fetches, 1);
  });

  it("cancels the pending poll on session_shutdown", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let fetches = 0;
    t.mock.method(globalThis, "fetch", async () => {
      fetches++;
      return json({ spend: 5, max_budget: 10 });
    });
    const { handlers, ctx } = setup();
    handlers.get("agent_end")!({}, ctx);
    handlers.get("session_shutdown")!({}, ctx);
    t.mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fetches, 0);
  });

  it("clears a denied user-info route when the credential changes", async (t) => {
    let apiKey = "sk-denied";
    const urls: string[] = [];
    t.mock.method(globalThis, "fetch", async (url: string) => {
      urls.push(url);
      if (apiKey === "sk-denied") return json({}, 403);
      return json({ spend: 2, max_budget: 10 });
    });
    const { handlers, statuses, ctx } = setup(true, async () => ({
      root: "https://llm.example.com",
      apiKey,
    }));
    handlers.get("session_start")!({}, ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(statuses.at(-1), undefined);
    assert.equal(urls.length, 2);

    apiKey = "sk-allowed";
    handlers.get("session_start")!({}, ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(statuses.at(-1), "budget $2.00/$10.00");
    assert.equal(urls.at(-1), "https://llm.example.com/v2/user/info");
  });

  it("clears a denied route on agent_end after the credential changes", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let now = 1_000_000;
    t.mock.method(Date, "now", () => now);
    let apiKey = "sk-denied";
    t.mock.method(globalThis, "fetch", async () =>
      apiKey === "sk-denied" ? json({}, 403) : json({ spend: 2, max_budget: 10 }),
    );
    const { handlers, statuses, ctx } = setup(true, async () => ({
      root: "https://llm.example.com",
      apiKey,
    }));
    handlers.get("session_start")!({}, ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(statuses.at(-1), undefined);

    apiKey = "sk-allowed";
    handlers.get("agent_end")!({}, ctx);
    now += 60_000;
    t.mock.timers.tick(60_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(statuses.at(-1), "budget $2.00/$10.00");
  });

  it("does not let an old credential's poll overwrite a newer one", async (t) => {
    let apiKey = "sk-a";
    const resolvers: Array<(response: Response) => void> = [];
    t.mock.method(
      globalThis,
      "fetch",
      () => new Promise<Response>((resolve) => resolvers.push(resolve)),
    );
    const { handlers, commands, statuses, ctx } = setup(true, async () => ({
      root: "https://llm.example.com",
      apiKey,
    }));

    handlers.get("session_start")!({}, ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(resolvers.length, 1);

    apiKey = "sk-b";
    const forced = commands.get("litellm-budget")!.handler("", ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(resolvers.length, 2);

    resolvers[1]!(json({ spend: 5, max_budget: 10 }));
    await forced;
    assert.equal(statuses.at(-1), "budget $5.00/$10.00");

    resolvers[0]!(json({ spend: 1, max_budget: 10 }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(statuses.at(-1), "budget $5.00/$10.00");
  });

  it("does not let an older poll for the same credential overwrite a newer forced poll", async (t) => {
    const resolvers: Array<(response: Response) => void> = [];
    t.mock.method(
      globalThis,
      "fetch",
      () => new Promise<Response>((resolve) => resolvers.push(resolve)),
    );
    const { handlers, commands, statuses, ctx } = setup();

    handlers.get("session_start")!({}, ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(resolvers.length, 1);

    const forced = commands.get("litellm-budget")!.handler("", ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(resolvers.length, 2);

    resolvers[1]!(json({ spend: 5, max_budget: 10 }));
    await forced;
    assert.equal(statuses.at(-1), "budget $5.00/$10.00");

    resolvers[0]!(json({ spend: 1, max_budget: 10 }));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(statuses.at(-1), "budget $5.00/$10.00");
  });

  it("defers the post-agent poll to the minimum interval instead of dropping it", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let now = 1_000_000;
    t.mock.method(Date, "now", () => now);
    let fetches = 0;
    t.mock.method(globalThis, "fetch", async () => {
      fetches++;
      return json({ spend: 5, max_budget: 10 });
    });
    const { handlers, ctx } = setup();
    handlers.get("session_start")!({}, ctx);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fetches, 1);

    handlers.get("agent_end")!({}, ctx);
    now += 15_000;
    t.mock.timers.tick(15_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fetches, 1);

    now += 45_000;
    t.mock.timers.tick(45_000);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(fetches, 2);
  });
});
