# Security notes: pi-litellm

|                      |                                                                                                                                                                                                                                 |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Origin               | Written in-house (Artefactory), not a fork. Surveyed `pi-provider-litellm` 4.9.0, `@odinlayer/pi-provider-litellm` 1.0.19, `@danmademe/pi-provider-litellm` 0.14.1 and `pi-litellm-hub` 0.1.2 for features; no code was copied. |
| Version              | `0.3.0`                                                                                                                                                                                                                         |
| Date                 | 2026-12-21                                                                                                                                                                                                                      |
| Reviewed by          | Sébastien Vallin, assisted by a Pi agent                                                                                                                                                                                        |
| Runtime dependencies | None. Peer: `@earendil-works/pi-ai`, `@earendil-works/pi-coding-agent` (supplied by pi).                                                                                                                                        |

This document is the reviewer-facing inventory that every merge to `main` must keep accurate.
A provider extension sees the API key, every prompt and every model response; the list below
is what it does with them.

## Inventory

| Capability                                                 | Where                                                                                  | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Network: `GET <root>/model/info`, `GET <root>/v1/models`   | `src/discover.ts` `discoverModels`                                                     | Model discovery. `Authorization: Bearer <key>`. `redirect: "error"` so the key never follows a redirect to another host. 10 s timeout, honours pi's abort signal. Only the configured root is contacted.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Network: `GET <root>/v2/user/info`, `GET <root>/user/info` | `src/budget.ts` `fetchUserBudget`                                                      | Budget display, read with the key of the current credential. Tries `/v2/user/info` first and falls back to `/user/info` on 404 (older proxy) or 403 (key only allowed the old route). `Authorization: Bearer <key>`, `redirect: "error"`, 10 s timeout, honours pi's abort signal. Only the configured root is contacted. A 400/401/403/404/500 on the final response is remembered and the route is not asked again until `/litellm-budget` or the credential changes; other failures are silent. Read-only, own data only.                                                                                                        |
| Network: model requests                                    | pi-ai built-ins (`anthropicMessagesApi`, `openAIResponsesApi`, `openAICompletionsApi`) | This extension has no stream or request code. Each model's `baseUrl` is derived from the credential root at discovery time.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Credential storage                                         | pi's `auth.json` via `ApiKeyAuth.login`                                                | `{ type: "api_key", key, env: { LITELLM_BASE_URL } }`. The extension never writes files itself.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Credential read                                            | `ApiKeyAuth.resolve` / `check`; `src/budget.ts` via `getProviderAuth`                  | Stored key, else `LITELLM_API_KEY`. Root: stored, else `LITELLM_BASE_URL`. `budget.ts` reads the resolved key and root only to call `/v2/user/info` or `/user/info`; it keeps them in memory to notice a change of proxy or key, and never stores, logs or displays them.                                                                                                                                                                                                                                                                                                                                                           |
| Child processes                                            | none                                                                                   |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| File system                                                | none (pi persists the catalog in `models-store.json`)                                  |                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| System prompt / tools / messages                           | none directly; see MCP                                                                 | No tools registered by this code, no prompt injection, no message hooks. With MCP opted in, pi lists the server in its `mcp_servers` prompt section with the `description` string set here.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| MCP server registration (opt-in)                           | `src/mcp.ts`, hooks in `src/index.ts`                                                  | `pi.registerMcpServer("litellm", { url: "<root>/mcp", auth: { provider: "litellm" }, exposure })` on `session_start` and `before_agent_start`. Only when `settings.litellm.mcp.enabled` / `LITELLM_ENABLE_MCP` is on.                                                                                                                                                                                                                                                                                                                                                                                                               |
| Settings read                                              | `src/mcp.ts` `readMcpSettings`                                                         | `pi.getSettings().litellm.mcp.{enabled,exposure}` and `LITELLM_ENABLE_MCP`. Read once at first sync.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Commands                                                   | `/litellm-refresh`, `/litellm-budget`                                                  | `/litellm-refresh` calls `ctx.modelRegistry.refresh` for provider `litellm` only. `/litellm-budget` forces one user-info read and notifies the weekly and key budgets.                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Hooks and UI                                               | `src/budget.ts`, `src/index.ts`                                                        | `session_start` starts a background user-info poll; `agent_end` schedules a debounced (15 s) background poll, deferred so automatic polls stay at least 60 s apart. Timers are `unref`'d and cleared on `session_shutdown`; polls are skipped without UI and a poll from a replaced session is discarded. `after_provider_response` reads two response headers (`x-litellm-key-spend`, `x-litellm-key-max-budget`). Both update the footer status `litellm-budget`. Handlers return nothing, so requests, the system prompt and messages are untouched. The status is built from parsed numbers; no proxy-supplied string is shown. |
| Logging                                                    | none                                                                                   | Nothing is written to stdout/stderr. Login notifications show a model count only.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## Guards

- **Key confinement.** `filterModels` hides any cached model whose `baseUrl` does not match the
  root of the current credential, so a catalog cached from proxy A is never offered (and the key
  for proxy B never sent) after switching proxies.
- **No `auth.baseUrl`.** pi would apply it to every model; the root travels in `env` instead,
  and per-model base URLs are fixed at discovery.
- **URL validation.** `normalizeBaseUrl` accepts `https://` only, except `http://` on
  loopback, and rejects embedded credentials, other schemes and relative input.
- **Metadata-driven transport.** `selectApi` reads `litellm_provider`, `litellm_params.model`
  and `supported_endpoints`; the operator-chosen alias is never used to pick a protocol.
- **Fail closed on discovery.** No key or root means `fetchModels` throws and nothing is listed;
  it never falls back to an unauthenticated request.

### MCP bridge (opt-in, off by default)

- **The key never passes through this code.** The server is registered with
  `auth: { provider: "litellm" }`; pi's MCP client reads the provider's current key through our
  `resolve()` on every request. The URL is `<root>/mcp` on the same root already trusted for
  completions, after `normalizeBaseUrl`, so pi's own https-or-loopback check for `auth.provider`
  passes for the same inputs we accept. Requests are made by pi's MCP client under pi's redirect
  policy, not by our `fetch` guard.
- **A new key never reaches an old root.** pi's MCP client reconnects its idle stream in the
  background with whatever the current key is, so `/login litellm` to a different proxy would
  otherwise send key B to proxy A. `login()` calls `onLoginStart` as its first statement, before
  any prompt and before pi stores anything, and `index.ts` wires it to `mcp.drop()`, which
  unregisters the server (pi closes the connection). The next turn registers the new root.
- **The proxy becomes a tool source.** Tool names, descriptions and results are proxy-controlled
  text the model reads; tool execution happens on the proxy side, nothing runs locally. Which
  servers a key may reach is decided by the LiteLLM admins (key/team/org grants). This is why the
  feature is opt-in: the default session is unchanged (no `codemode` auto-activation, no
  `mcp_servers` prompt section). pi's `/mcp` view shows the server, its tools and their exposure.
- **No probe, no extra network.** Unlike upstream, no pre-flight `initialize` is sent; a key
  without MCP grants gets pi's own "server needs attention" warning in `/mcp`.
- **Never throws out of a hook.** `getProviderAuth` rejections and `registerMcpServer` refusals
  are caught; a refusal is notified once per root, not on every turn.

### Budget display

- **Least privilege.** A key restricted with `allowed_routes` needs
  `["llm_api_routes", "/v2/user/info", "/user/info"]` for this feature (see the README). Without
  user-info access nothing breaks: the extension falls back to the key budget from response
  headers. `/key/info` and every management route stay closed.
- **Same trust, one read.** Each request goes to the root `normalizeBaseUrl` already validated,
  with the key of the current credential, `redirect: "error"` and a 10 s timeout. At most one
  fallback to `/user/info` follows a 403 or 404 on `/v2/user/info`. The key and root are read on
  each poll, so a `/login litellm` to another proxy moves the request; the previous values are
  dropped when either changes.
- **Only numbers reach the UI.** `spend`, `max_budget` (or the two response headers) are parsed
  with `Number` and dropped unless finite. The footer and notification text are formatted
  locally; no proxy string is shown.
- **A denied route is not hammered.** A 400/401/403/404/500 is remembered; the key budget from
  response headers then applies. The denial is cleared when `/litellm-budget` runs or the
  credential changes. Other failures keep the previous value and retry later.
- **Background polling cannot throw.** Poll promises catch their errors, automatic polls are
  skipped while one is in flight, and a poll still running when the session shuts down cannot
  update the next session's UI.
- **Provider not checked on headers.** `after_provider_response` does not say which provider
  answered, so a response from another provider is ignored only because it lacks
  `x-litellm-key-spend`. A non-LiteLLM server could put a figure in the footer by sending that
  header; it can do no more than that.
- **Not part of the MCP guarantee.** "The key never passes through this code" applies to the MCP
  bridge only; `budget.ts` does handle the key, within the limits above.
- **In memory only.** Values live in a closure; nothing is stored or logged.

## Trust assumptions

- The LiteLLM proxy is trusted for the metadata it returns (limits, prices, capabilities) and
  for the content of model responses, exactly as with any provider.
- pi itself is trusted: credential storage, model persistence and streaming are pi's code.

## Review checklist for changes

- `src/**` or `package*.json` change → re-read this file, update the inventory, bump the version.
- Any new `fetch`, file access, child process, tool, command or hook → must appear in the inventory.
- A dependency added → justify here; the default answer is no.
- Run `npm run check && npm test`, and `scripts/smoke.ts` against a real proxy for transport changes.
