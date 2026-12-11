import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fetchUserBudget, formatBudget, parseKeyHeaders, parseUserInfo } from "../src/budget.ts";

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
  it("reads spend and max_budget from user_info", () => {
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
  const run = (fetch: () => Promise<Response>) =>
    fetchUserBudget("https://llm.example.com", "sk-test", { fetch });

  it("calls /user/info with the key as Bearer", async () => {
    let call: { url: string; auth: string } | undefined;
    const budget = await fetchUserBudget("https://llm.example.com", "sk-test", {
      fetch: async (url, init) => {
        call = { url, auth: (init?.headers as Record<string, string>).Authorization };
        return json({ user_info: { spend: 3.2, max_budget: 10 } });
      },
    });
    assert.deepEqual(budget, { spend: 3.2, max: 10 });
    assert.deepEqual(call, { url: "https://llm.example.com/user/info", auth: "Bearer sk-test" });
  });

  it("reports denied for 401/403/404 and undefined for transient failures", async () => {
    for (const status of [401, 403, 404])
      assert.equal(await run(async () => json({}, status)), "denied");
    assert.equal(await run(async () => json({}, 500)), undefined);
    assert.equal(
      await run(async () => {
        throw new Error("offline");
      }),
      undefined,
    );
  });
});
