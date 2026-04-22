---
module: acp-poc/bridge
category: best-practices
date: 2026-04-22
problem_type: best_practice
component: transport
severity: informational
tags:
  - websocket
  - sse
  - http
  - transport
  - acp
  - json-rpc
  - csrf
  - bridge
related_components:
  - frontend
  - backend
  - tooling
---

# HTTP + SSE vs. WebSocket for an ACP chat bridge: what actually changes

## Context

The ACP PoC bridge (`acp-poc/`) was first shipped on **HTTP POST `/rpc` + SSE `/events` + side-channel HTTP endpoints** (plan 001, `docs/plans/2026-04-22-001-feat-acp-ui-requirements-plan.md`). All thirteen UI requirements worked against a live `opencode acp` subprocess. Plan 002 (`docs/plans/2026-04-22-002-refactor-websocket-transport-plan.md`) then ported the entire front-side transport to a single **WebSocket on `/ws`** with no change to the stdio side.

Both versions sit in git history, so the comparison here is from running the same ACP UI against two transports. This doc captures what actually became easier, what became harder, and what became *different-but-not-obviously-better*, recorded incrementally as each implementation unit landed — not reconstructed after the fact.

> *Scope:* single-session, local (127.0.0.1), browser-only client. Multi-session fan-out, production proxying, and binary streaming are out of scope.

## Summary table

| Dimension | HTTP + SSE | WebSocket | Net difference |
|---|---|---|---|
| **Channels the browser maintains** | Two asymmetric (POST /rpc + GET /events) plus two side-channels (GET /sessions/:id/history, POST /sessions/:id/revert) | One bidirectional (GET /ws upgrade) | WS: simpler mental model |
| **Request/response correlation** | Free from HTTP lifecycle (one fetch → one response) | Application-level id-keyed pending-promise map | HTTP+SSE: less code |
| **CSRF/Origin surface** | Two paths: strict-Origin POSTs, lenient-on-absent-Origin same-origin GETs (incl. EventSource) | One path: Origin always present on WS handshake; uniform strict policy | WS: simpler invariant |
| **Reconnect** | EventSource auto-reconnects with backoff out of the box | App must implement reconnect, backoff, and post-reconnect hydration | HTTP+SSE: meaningful infra you don't write |
| **Close-code / error clarity** | SSE `onerror` has no close code — "something went wrong" | WS close frame carries a code (1000, 1001, 1006, 1011) | WS: richer observability |
| **Backpressure model** | Per-client ReadableStream, enqueue can throw | Per-socket send queue, `.send` on non-OPEN is a no-op guard | Similar in practice |
| **curl / shell debuggability** | `curl http://.../events` streams frames; `curl POST /rpc` round-trips | Need a WS client (wscat, `ws` npm, browser DevTools) | HTTP+SSE: better for ad-hoc probing |
| **Multi-tab fan-out** | Every SSE client in `session.sseClients` gets each frame | Every WS client in `session.wsClients` gets each frame | Identical |
| **Wire framing** | `data: …\n\n` SSE envelopes with periodic `: heartbeat` comments | Native WS frames, no heartbeat needed on localhost | WS: lighter frame overhead, but negligible for this workload |
| **Middleware / stack support** | Every HTTP framework supports POST/GET natively | WS upgrade in Hono requires dropping to the underlying `http.Server` | HTTP+SSE: smoother framework integration |
| **Error shape on failed ops** | HTTP status codes (400/409/410/502) | JSON-RPC error codes in the `-32000…-32099` band | WS: consistent shape; HTTP+SSE: familiar semantics |
| **Side-channel method authoring** | New HTTP route + middleware + body parser + status-code mapping | One more branch in the WS `handleRpcFrame` switch | WS: much less per-method ceremony |

## Per-unit observations (captured during implementation)

### Unit 1 — WS server setup on the same http.Server

- **Pro (WS):** Hono's Node adapter (`@hono/node-server`) does not expose a first-class WS helper, but `serve()` returns the underlying `http.Server` in the same call. Attaching `ws`'s `WebSocketServer({ noServer: true })` with a manual `server.on("upgrade", ...)` handler is the textbook pattern and worked first try.
- **Pro (WS):** The HTTP middleware (Host/Origin allowlist) was *reusable* on the upgrade request by reading the same headers off `req.headers`. The allowlist `Set`s didn't have to change.
- **Con (WS):** Two code paths now guard origin: the Hono middleware for `GET /` and retired `POST /rpc`, and the raw `server.on("upgrade")` handler for `/ws`. They must stay in sync. That's lower-trust-than-HTTP-alone, where one middleware would cover everything.
- **Neutral:** Rejecting a bad upgrade requires manually writing an `HTTP/1.1 403 Forbidden\r\n\r\n` line to the raw socket. The `ws` library's README is explicit about this, but it is one-step-below the ergonomic API you get from frameworks.

### Unit 2 — browser→bridge JSON-RPC over WS

- **Con (WS):** The one-shot request/response correlation HTTP gives you for free — one `fetch`, one `await`, no id tracking required — becomes the application's problem. Built ~20 lines of `pendingRpcs: Map<id, {resolve, reject, timer}>` plus a 120-second timeout so abandoned requests don't leak forever.
- **Pro (WS):** The protocol code now reads like the JSON-RPC 2.0 spec literally says it should: a request frame has an `id`, a reply frame has a matching `id`, a notification has no `id`. Before the port, following a turn's frames meant joining the POST /rpc response with interleaved SSE frames in two browser tabs.
- **Pro (WS):** Retiring `POST /rpc` with a 410 Gone and a specific body string (`"POST /rpc is retired; use WebSocket /ws"`) gives stale probes or old browser tabs a clear failure signal instead of a silent 404.
- **Pro (WS):** `session/cancel` — a fire-and-forget notification — looks the same over WS as it did over POST /rpc: send a frame, don't wait. But now the code path for it is a single `ws.send(JSON.stringify(frame))` instead of a full POST round-trip + 204 handler.

### Unit 3 — bridge→browser notifications + SSE removal

- **Con (WS):** EventSource's auto-reconnect is gone. The browser's `ws.onclose` now needs explicit reconnect-or-banner logic (see Unit 5). For a local PoC this is fine — one reconnect attempt, then show the banner. In production the full story is: exponential backoff, jitter, max-attempts cap, resume-token. About a page of infra you don't write with EventSource.
- **Pro (WS):** Close-code inspection is how the bridge now signals `agent_died` vs clean shutdown vs abnormal. SSE's `onerror` gives you no close code at all — just "the stream ended"; the browser reloaded to recover. Now:
  - `1000` (normal) → tab closing, no action.
  - `1001` (going away) → bridge signalled agent death; banner, no retry.
  - anything else → one-shot reconnect, then banner on failure.
  That's a clarity improvement at the transport layer.
- **Pro (WS):** Pending-permission reconnect replay works *identically*. The code literally moved from the SSE `start` closure to the WS `connection` handler with no semantic change. This is a clean win: the reconnect-replay pattern is **transport-agnostic** when the server holds the truth and keys by request id.
- **Con (WS):** Deleting `GET /events` deletes roughly 50 lines of SSE plumbing (ReadableStream, TextEncoder, heartbeat interval, SseClient interface, close listeners). Setting up `ws`'s connection listener is ~15 lines. **Net −35 lines** of bridge code, which is the cleanest signal that SSE-over-HTTP was doing meaningful plumbing.

### Unit 4 — hydration + revert as `bridge/*` WS methods

- **Pro (WS):** HTTP endpoints for side-channel operations become `bridge/*` JSON-RPC methods without ceremony. One shape of request, one shape of error, all handled by the same error-propagation machinery. The revert handler went from:
  - HTTP route + middleware + `readCappedJson` body parser + status-code mapping + broadcast loop, **~40 lines**
  - to one branch in `handleRpcFrame` with inline param validation + same broadcast loop, **~20 lines**
- **Con (WS):** No more `curl POST /sessions/:id/revert | jq` for a quick manual sanity check; you need a WS client. Wrote ~60 lines of `ws-smoke.mjs` ad-hoc to stand in for what used to be one `curl`.
- **Con (WS):** Error codes now live in the `-32000…-32099` JSON-RPC server-error band. We picked:
  - `-32602` — invalid params (spec-blessed)
  - `-32000` — generic server error (spec-reserved bottom of band)
  - `-32010` — no active session (invented)
  - `-32011` — cannot revert while turn in flight (invented)
  - Inventing these is fine for one implementation but not interop-safe. The HTTP status codes (`400`/`409`/`410`) had broader semantic weight. *Note this in any cross-bridge future.*
- **Pro (WS):** Same `SessionHistory.snapshot()` result shape, same browser reducer. The only thing that changed was the transport of the request. Transport is genuinely orthogonal to wire shape here.

### Unit 5 — one-shot reconnect + exited-banner fallback

- **Pro (WS):** Close-code-driven decision tree is a clean piece of protocol-level UX. SSE's single `onerror` event conflated "network blip I could retry" with "process died, give up" — one handler, both paths.
- **Con (WS):** Had to add ~30 lines of reconnect-and-rehydrate code that EventSource didn't require. For a PoC: one retry, 500ms delay, then banner. For production: significantly more.
- **Subtlety discovered during implementation:** pre-hydration message buffering. Over SSE, the browser fetched the hydration snapshot BEFORE opening the EventSource — frames only arrived after state was seeded. Over WS, the snapshot and the live frames share one channel, so a mid-turn reconnect can deliver live notifications *before* the hydration reply. Fix: buffer non-reply frames in `preHydrationFrames` until hydration completes, then drain. ~10 extra lines. **This is a real WS-specific race** that SSE's two-phase connect accidentally prevented.

### Unit 6 — CSRF middleware collapse

- **Pro (WS):** The Origin-header asymmetry that bit us in plan 001 (see `origin-header-csrf-blocks-sse-eventsource-2026-04-22.md`) **structurally disappears**. Browsers always send `Origin` on WebSocket handshakes per RFC 6455 §4.1. The middleware went from:
  ```
  if (method === "POST") strict
  else if (pathname === "/events") strict   // SSE exception
  else lenient-on-absent
  ```
  to:
  ```
  if (origin present && !allowed) reject
  if (pathname !== "/" && origin absent) reject
  ```
  One branch per condition, no transport-specific carve-outs. A concrete, hard-to-argue-with simplification.
- **Neutral:** The policy is marginally *stricter* than before — `GET /` from a different Origin now returns 403, where before it was lenient-on-absent. For a single-page PoC this is correct behavior; cross-origin `GET /` is a browser-driven navigation, not a programmatic fetch, and a CSP header would be the more precise tool. Noted as a small posture change.

### Unit 7 — probe port

- **Con (WS):** Probe authoring on WS requires a small per-script framework — id-keyed pending map, notification callback registration, a `close()` that awaits the close event. Versus fetch-and-SSE where each probe just drives `fetch`. For one probe, friction. For three probes (`probe.ts`, `probe-write.ts`, and the smoke script), this factored out cleanly into `openProbeWs()`.
- **Neutral:** The `headless-probe-vs-browser-parity-2026-04-22.md` learning applies exactly: the `ws` npm library takes `headers` as constructor options, so the probe sets the same `Host` + `Origin` the browser sends and exercises the same auth path. One-line change per probe.
- **Observation:** The `second session/new` adversarial path is slightly different now. Over HTTP the bridge returned 409. Over WS the bridge returns the cached session idempotently, because the JSON-RPC reply shape doesn't carry the HTTP "conflict" semantic as naturally, and returning the cached session is what the browser actually wants anyway. Preserved as idempotent behavior; flagged in the probe's log so future readers see the intentional change.

## Verdict

For a **single-session local PoC** with one browser tab and one subprocess:

**WebSockets simplify three things that matter:**
1. One channel to reason about; JSON-RPC semantics are visible directly in the wire format.
2. One CSRF policy; the EventSource same-origin Origin-header carve-out is gone.
3. Close-code clarity; agent-died vs clean-shutdown vs abnormal-drop are all distinguishable.

**WebSockets cost one thing that matters:**
1. Reconnect infrastructure. EventSource was doing ~a page of work we now write ourselves. For the PoC this is a 10-line one-shot retry; for production it grows quickly.

**Net for the PoC:** the bridge code shrank (~35 lines net), the browser code gained ~50 lines (pending map + reconnect + hydration buffer) but that growth is almost all **protocol-visible logic**, not transport boilerplate. We would pick WebSockets again for the same constraints.

## Unresolved questions flagged for future work

- **Multi-session multiplexing.** The PoC's `activeSession` model keeps things simple; a multi-session bridge would need per-message `sessionId` dispatch on the same WS, or one WS per session. Each has real trade-offs; this PoC cannot answer which is better.
- **Compression (permessage-deflate).** Available in `ws`, not enabled here to keep the comparison honest. For larger diffs and long turns the CPU-vs-bandwidth curve matters; evaluate under a realistic payload profile.
- **Proxy and load-balancer behavior.** Untested. WebSockets through nginx default configs often idle-timeout; some load balancers strip WS ping/pong frames. A production deployment should assess this explicitly.
- **Binary frames for large content.** JSON-RPC is text by nature, but diffs or files could ride binary frames to avoid the UTF-8 encode/decode tax. Not measured here.
- **Graceful `session/prompt_async`.** The current `session/prompt` is still blocking (sponsored by plan 001 §R12). If async prompts are ever added, revisit how their "response id" travels: a WS makes this natural (reply arrives later on the same socket) in a way HTTP+SSE does not.

## References

- [RFC 6455 — The WebSocket Protocol](https://datatracker.ietf.org/doc/html/rfc6455)
- [`ws` — Node WebSocket library](https://github.com/websockets/ws)
- [MDN — WebSocket API](https://developer.mozilla.org/en-US/docs/Web/API/WebSocket)
- [Agent Client Protocol v1](https://agentclientprotocol.com/)
- `docs/plans/2026-04-22-001-feat-acp-ui-requirements-plan.md` — HTTP+SSE baseline
- `docs/plans/2026-04-22-002-refactor-websocket-transport-plan.md` — this port
- `docs/solutions/integration-issues/origin-header-csrf-blocks-sse-eventsource-2026-04-22.md` — the Origin-header asymmetry that motivated Unit 6's simplification
- `docs/solutions/best-practices/headless-probe-vs-browser-parity-2026-04-22.md` — probe header parity rule, applied in Unit 7
