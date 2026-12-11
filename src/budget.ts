/**
 * Budget display: the user's weekly spend against the user's budget, as the Artefact AI
 * portal shows it ("$241.95 of $250.01", reset every Monday).
 *
 * - budget: `GET <root>/user/info` (`spend` and `max_budget`, all the user's personal keys
 *   together). Polled at session start and after each agent run. Some proxies restrict keys
 *   to a few routes (403): the route is then not asked again until `/litellm-budget`.
 * - key: `x-litellm-key-spend` / `x-litellm-key-max-budget`, which LiteLLM puts on every
 *   completion response. pi hands them over through `after_provider_response`.
 *
 * Shown in the footer under the `litellm-budget` status key and with `/litellm-budget`.
 * Team and organization budgets are not read.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { normalizeBaseUrl, type FetchLike } from "./discover.ts";
import { ENV_BASE_URL, PROVIDER_ID } from "./provider.ts";

export const STATUS_KEY = "litellm-budget";
/** Minimum delay between two automatic polls; the command always polls. */
const POLL_INTERVAL_MS = 30_000;

export interface Budget {
  spend: number;
  /** null when there is no spending cap. */
  max: number | null;
}

type Level = "budget" | "key";

/** Parses a number from a header or JSON field; blank or non-numeric values give undefined. */
function toNumber(value: unknown): number | undefined {
  if (typeof value === "string" && !value.trim()) return undefined;
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/** Undefined when the response is not from LiteLLM or carries no usable spend. */
export function parseKeyHeaders(headers: Record<string, string>): Budget | undefined {
  const get = (name: string) =>
    Object.entries(headers).find(([key]) => key.toLowerCase() === name)?.[1];
  const spend = toNumber(get("x-litellm-key-spend"));
  if (spend === undefined) return undefined;
  return { spend, max: toNumber(get("x-litellm-key-max-budget")) ?? null };
}

/** `GET /user/info` body: `{ user_info: { spend, max_budget } }`. */
export function parseUserInfo(body: unknown): Budget | undefined {
  const info = (body as { user_info?: { spend?: unknown; max_budget?: unknown } } | undefined)
    ?.user_info;
  const spend = toNumber(info?.spend);
  if (spend === undefined) return undefined;
  return { spend, max: toNumber(info?.max_budget) ?? null };
}

/** `budget $12.40/$50.00`, or `budget $12.40` when uncapped. */
export function formatBudget(level: Level, { spend, max }: Budget): string {
  const usd = (n: number) => `$${n.toFixed(2)}`;
  return max === null ? `${level} ${usd(spend)}` : `${level} ${usd(spend)}/${usd(max)}`;
}

/** "denied" means the key may not read this route (401/403/404); undefined is a transient failure. */
export async function fetchUserBudget(
  root: string,
  apiKey: string,
  options: { fetch?: FetchLike; signal?: AbortSignal } = {},
): Promise<Budget | "denied" | undefined> {
  const fetchFn = options.fetch ?? fetch;
  const timeout = AbortSignal.timeout(10_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    const response = await fetchFn(`${root}/user/info`, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      signal,
      redirect: "error",
    });
    if ([401, 403, 404].includes(response.status)) return "denied";
    if (!response.ok) return undefined;
    return parseUserInfo(await response.json());
  } catch {
    return undefined;
  }
}

interface Auth {
  root: string;
  apiKey: string;
}

async function currentAuth(ctx: ExtensionContext): Promise<Auth | undefined> {
  const auth = await ctx.modelRegistry.getProviderAuth(PROVIDER_ID);
  const root = auth?.env?.[ENV_BASE_URL];
  if (!auth?.auth.apiKey || typeof root !== "string" || !root) return undefined;
  return { root: normalizeBaseUrl(root), apiKey: auth.auth.apiKey };
}

export function registerBudget(pi: ExtensionAPI, getAuth = currentAuth): void {
  const levels: Partial<Record<Level, Budget>> = {};
  let budgetDenied = false;
  let lastPoll = 0;
  // Proxy and key the values above belong to, to drop them after a /login elsewhere.
  let identity: string | undefined;

  function render(ctx: ExtensionContext): void {
    // The user budget is the one that matters when both are known.
    const level: Level | undefined = levels.budget ? "budget" : levels.key ? "key" : undefined;
    ctx.ui.setStatus(STATUS_KEY, level && formatBudget(level, levels[level]!));
  }

  async function poll(ctx: ExtensionContext, force: boolean): Promise<void> {
    if (!force && (budgetDenied || Date.now() - lastPoll < POLL_INTERVAL_MS)) return;
    lastPoll = Date.now();
    const auth = await getAuth(ctx).catch(() => undefined);
    const current = auth && `${auth.root}\n${auth.apiKey}`;
    if (current !== identity) {
      delete levels.budget;
      delete levels.key;
      budgetDenied = false;
      identity = current;
    }
    if (force) budgetDenied = false;
    if (!auth) return render(ctx);

    const result = await fetchUserBudget(auth.root, auth.apiKey, { signal: ctx.signal });
    if (result === "denied") {
      budgetDenied = true;
      delete levels.budget;
    } else if (result) {
      levels.budget = result;
    }
    render(ctx);
  }

  pi.on("session_start", async (_event, ctx) => {
    await poll(ctx, false);
  });
  pi.on("agent_end", async (_event, ctx) => {
    await poll(ctx, false);
  });
  pi.on("after_provider_response", (event, ctx) => {
    const key = parseKeyHeaders(event.headers);
    if (!key) return;
    levels.key = key;
    render(ctx);
  });

  pi.registerCommand("litellm-budget", {
    description: "Show the LiteLLM weekly spend and key budget",
    async handler(_args, ctx) {
      await poll(ctx, true);
      const known = (["budget", "key"] as const).flatMap((level) => {
        const budget = levels[level];
        if (!budget) return [];
        const pct = budget.max ? ` (${Math.round((budget.spend / budget.max) * 100)}%)` : "";
        return [`${formatBudget(level, budget)}${pct}`];
      });
      if (known.length === 0) {
        ctx.ui.notify("LiteLLM budget unavailable: send a message first", "warning");
      } else {
        ctx.ui.notify(`LiteLLM budget: ${known.join(" · ")}`, "info");
      }
    },
  });
}
