/**
 * Budget display: the user's weekly spend against the user's budget, as the Artefact AI
 * portal shows it ("$241.95 of $250.01", reset every Monday).
 *
 * - budget: `GET <root>/v2/user/info` (falling back to `/user/info` on 404 or 403),
 *   reading `spend` and `max_budget` across all the user's personal keys. Polled in the
 *   background at session start and 15 s after each agent run (LiteLLM records cost after the
 *   response). When refused or answering 400/401/403/404/500, the route is not
 *   asked again until `/litellm-budget` or the credential changes.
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
const POLL_INTERVAL_MS = 60_000;
/** Wait after `agent_end` so LiteLLM has time to record the last turn's spend. */
const AGENT_END_DELAY_MS = 15_000;
/** Statuses that repeat on every call and should stop automatic polling until `/litellm-budget` or a credential change. */
const DENIED_STATUSES = new Set([400, 401, 403, 404, 500]);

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

/**
 * Parses `GET /v2/user/info` (`{ spend, max_budget }`) or `GET /user/info`
 * (`{ user_info: { spend, max_budget } }`).
 */
export function parseUserInfo(body: unknown): Budget | undefined {
  if (!body || typeof body !== "object") return undefined;
  const record = body as {
    spend?: unknown;
    max_budget?: unknown;
    user_info?: { spend?: unknown; max_budget?: unknown };
  };
  const info = record.user_info ?? record;
  const spend = toNumber(info?.spend);
  if (spend === undefined) return undefined;
  return { spend, max: toNumber(info?.max_budget) ?? null };
}

/** `budget $12.40/$50.00`, or `budget $12.40` when uncapped. */
export function formatBudget(level: Level, { spend, max }: Budget): string {
  const usd = (n: number) => `$${n.toFixed(2)}`;
  return max === null ? `${level} ${usd(spend)}` : `${level} ${usd(spend)}/${usd(max)}`;
}

/**
 * Queries `/v2/user/info` first and falls back to `/user/info` on 404 (older proxies) or 403
 * (key only allowed the old route).
 * "denied" means a non-transient refusal/error (400/401/403/404/500); undefined is transient.
 */
export async function fetchUserBudget(
  root: string,
  apiKey: string,
  options: { fetch?: FetchLike; signal?: AbortSignal } = {},
): Promise<Budget | "denied" | undefined> {
  const fetchFn = options.fetch ?? fetch;
  const timeout = AbortSignal.timeout(10_000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const init: RequestInit = {
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
    signal,
    redirect: "error",
  };
  try {
    let response = await fetchFn(`${root}/v2/user/info`, init);
    // 404: proxy predates /v2. 403: the key's allowed_routes may list only the old path.
    if (response.status === 404 || response.status === 403) {
      response = await fetchFn(`${root}/user/info`, init);
    }
    if (DENIED_STATUSES.has(response.status)) return "denied";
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
  const activePolls = new Set<number>();
  let nextPollId = 0;
  // Poll id whose result was last applied, so an older overlapping poll cannot overwrite it.
  let latestApplied = 0;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  // Incremented on shutdown so a request still in flight cannot update the next session's UI.
  let generation = 0;
  // Proxy and key the values above belong to, to drop them after a /login elsewhere.
  let identity: string | undefined;

  function clearPendingTimer(): void {
    clearTimeout(pendingTimer);
    pendingTimer = undefined;
  }

  function render(ctx: ExtensionContext): void {
    // The user budget is the one that matters when both are known. It is kept on purpose
    // after a transient poll failure (retried at the next poll); only "denied" drops it.
    const level: Level | undefined = levels.budget ? "budget" : levels.key ? "key" : undefined;
    ctx.ui.setStatus(STATUS_KEY, level && formatBudget(level, levels[level]!));
  }

  async function poll(ctx: ExtensionContext, force: boolean): Promise<void> {
    if (!force && (!ctx.hasUI || activePolls.size > 0)) return;
    const id = ++nextPollId;
    activePolls.add(id);
    const started = generation;
    const startedAt = Date.now();
    try {
      const auth = await getAuth(ctx).catch(() => undefined);
      if (started !== generation) return;
      const current = auth && `${auth.root}\n${auth.apiKey}`;
      const changed = current !== identity;
      if (changed) {
        delete levels.budget;
        delete levels.key;
        budgetDenied = false;
        identity = current;
      }
      // Check denial and throttling after the identity comparison so a `/login` with a key
      // allowed to read user info clears a previous denial instead of being skipped forever.
      if (!force && (budgetDenied || (!changed && startedAt - lastPoll < POLL_INTERVAL_MS))) {
        return;
      }
      clearPendingTimer();
      lastPoll = startedAt;
      if (force) budgetDenied = false;
      if (!auth) return render(ctx);

      const result = await fetchUserBudget(auth.root, auth.apiKey, { signal: ctx.signal });
      if (started !== generation || current !== identity) return;
      if (result === "denied" || result) {
        if (id < latestApplied) return;
        latestApplied = id;
        if (result === "denied") {
          budgetDenied = true;
          delete levels.budget;
        } else {
          levels.budget = result;
        }
      }
      render(ctx);
    } finally {
      activePolls.delete(id);
    }
  }

  // Fire-and-forget poll for lifecycle hooks: never awaited, so a slow proxy cannot stall pi,
  // and errors (e.g. a stale ctx after the session was replaced) must not become unhandled
  // rejections, which would crash the process.
  function pollInBackground(ctx: ExtensionContext): void {
    poll(ctx, false).catch(() => {});
  }

  // Wait after agent_end for LiteLLM to record the turn, and wait out the minimum interval
  // rather than dropping the update when the previous poll was recent.
  function scheduleAgentPoll(ctx: ExtensionContext): void {
    clearPendingTimer();
    const due = Math.max(Date.now() + AGENT_END_DELAY_MS, lastPoll + POLL_INTERVAL_MS);
    const arm = (delay: number): void => {
      pendingTimer = setTimeout(
        () => {
          pendingTimer = undefined;
          if (!ctx.hasUI) return;
          const wait = Math.max(
            lastPoll + POLL_INTERVAL_MS - Date.now(),
            activePolls.size > 0 ? 1_000 : 0,
          );
          if (wait > 0) {
            arm(wait);
            return;
          }
          pollInBackground(ctx);
        },
        Math.max(0, delay),
      );
      pendingTimer.unref();
    };
    arm(due - Date.now());
  }

  pi.on("session_start", (_event, ctx) => {
    pollInBackground(ctx);
  });
  pi.on("agent_end", (_event, ctx) => {
    scheduleAgentPoll(ctx);
  });
  pi.on("session_shutdown", () => {
    clearPendingTimer();
    activePolls.clear();
    lastPoll = 0;
    generation++;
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
