---
title: "refactor: Replace HTTP + SSE transport with a single WebSocket, capture transport trade-offs inline"
type: refactor
status: completed
date: 2026-04-22
origin: docs/plans/2026-04-22-001-feat-acp-ui-requirements-plan.md
---

# refactor: Replace HTTP + SSE transport with a single WebSocket, capture transport trade-offs inline

## Overview

The ACP PoC bridge (`acp-poc/bridge/src/index.ts`) currently speaks to the browser over two asymmetric channels: HTTP POST `/rpc` for browser→bridge JSON-RPC (requests, notifications, and replies to agent-initiated RPCs), and HTTP GET `/events` as a long-lived SSE stream for bridge→browser JSON-RPC frames (notifications and agent-initiated requests). Two side-channels — HTTP GET `/sessions/:id/history` (hydration snapshot) and HTTP POST `/sessions/:id/revert` (bridge-synthesized revert) — ride the same HTTP surface. This plan collapses **all four** of those endpoints into a single WebSocket on path `/ws`, re-implementing the exact same ACP-bridge semantics (cold start, hydration, pending-permission replay, revert, cancel, agent-died banner, thirteen UI requirements) on top of one bidirectional message stream.

The exercise is **research, not productionization**: the primary deliverable is a faithful port that lets us answer *"what actually changes when you pick WebSockets over HTTP+SSE for an ACP-shaped chat bridge?"*. The secondary deliverable is `docs/solutions/best-practices/http-sse-vs-websockets-acp-bridge-2026-04-22.md`, a living document that captures pros, cons, and real gotchas as we hit them during implementation — not as retrospective theorizing. Every implementation unit below names one or more entries that should land in that doc.

The stdio-facing side of the bridge (`acp-poc/bridge/src/acp-stdio.ts`) is **untouched**. This is strictly a front-side transport swap.

## Problem Frame

Plan 001 shipped all thirteen UI requirements over HTTP+SSE and surfaced two transport-layer papercuts worth noting:

1. **Asymmetric same-origin semantics bit us.** The `origin-header-csrf-blocks-sse-eventsource-2026-04-22.md` learning documents the 403-on-EventSource incident: browsers omit `Origin` on same-origin GETs per the Fetch spec, so a uniform CSRF middleware silently broke the SSE channel while leaving POST /rpc working. The POST-strict / GET-lenient split is now load-bearing. A WebSocket handshake is always an HTTP GET that **does** carry `Origin` (per RFC 6455 for browsers), so strict-Origin can be reinstated uniformly on the WS upgrade.
2. **The direction of each frame is encoded in *which endpoint it came from*, not in the frame itself.** Browser→bridge is POST /rpc; bridge→browser is SSE. A reader of the code has to mentally join those two channels to reconstruct one JSON-RPC session. Collapsing to one socket makes the JSON-RPC semantics of the protocol visible at a glance.

Neither papercut is fatal — plan 001 is complete and works. The research question is: *if we had started with WebSockets, what would have been easier? What would have been harder? What would have been different but not obviously better or worse?* The only way to answer that credibly is to port the PoC and note each decision as we make it.

## Requirements Trace

This is a transport-equivalence refactor. The user-visible behavior must remain identical; every row of the origin plan's coverage table must still be exercisable after the port. The plan adds two research-output requirements on top:

- R1. **Functional parity with plan 001**: all thirteen UI requirements continue to work — agent-exited banner, revert, diff rendering, tool `failed` state, pending-permission reconnect replay, thinking/acting indicator, plan panel, streaming deltas, part-id upsert, hydration on reconnect, cancel, blocking prompt, fs/terminal refusal.
- R2. **One WebSocket replaces all four endpoints** (`POST /rpc`, `GET /events`, `GET /sessions/:id/history`, `POST /sessions/:id/revert`). After the port, `GET /` (static HTML) and `GET /ws` (WS upgrade) are the only surfaces the browser consumes. No HTTP JSON endpoints remain besides the page load.
- R3. **Every unit produces one or more entries** in `docs/solutions/best-practices/http-sse-vs-websockets-acp-bridge-2026-04-22.md`. The doc is authored incrementally during implementation; it is not a retrospective write-up.
- R4. **The CSRF middleware is simplified**: with no same-origin browser GETs besides the HTML page and the WS upgrade (which always carries `Origin` for browsers), Origin can be required uniformly on every non-`GET /` request. The POST-strict / GET-lenient split becomes unnecessary.
- R5. **Pending-permission reconnect replay** (origin plan R5) still works: on a new WS connection the bridge re-emits any outstanding `session/request_permission` frames keyed by their original id, the same way the SSE `start` handler does today.

## Scope Boundaries

- **No changes to `acp-poc/bridge/src/acp-stdio.ts`.** The stdio side of the bridge — line buffering, spawn, `onNotification`, `onAgentRequest`, `onDeath` — stays verbatim. Plan 001's invariant holds.
- **No new product features.** This plan does not add thirteen-and-a-first-row or touch the reducer semantics. `SessionHistory` is unchanged except where revert's call-site moves from an HTTP handler to a WS message handler.
- **No authentication or session multiplexing work.** Still one bridge, one opencode subprocess, one browser tab expected. If a second tab opens a WS, it joins the same session — same as SSE today.
- **No WebSocket sub-protocol negotiation.** We will use `ws`'s default sub-protocol (none). If a future iteration wants `Sec-WebSocket-Protocol: acp.v1`, that's a separate plan.
- **No binary frames.** All messages are UTF-8 JSON text frames; ACP is a JSON-RPC protocol, binary is out of scope.
- **No compression.** `permessage-deflate` is available in `ws` but adds CPU and non-trivial interaction with small-message workloads; we ship without it to keep the comparison honest.
- **No graceful degradation fallback to SSE.** If the WS handshake fails the UI shows the same `exited` banner it uses for subprocess death. The research question is not "WebSockets are strictly better"; it's "here is what WebSockets cost and save."

### Deferred to Separate Tasks

- **Reconnect-with-backoff**: the PoC will do one reconnect attempt on `ws.onclose` and then show the exited banner. Full exponential backoff + retry-until-success is a separate plan; EventSource handled this for us, WS does not. The exercise of doing it manually is part of the pros/cons doc (see Unit 5).
- **WebSocket over a proxy (nginx, Cloudflare, etc.)**: local-only PoC, not tested through any proxy. The pros/cons doc will mention the class of issues (frame timeout on idle sockets, some proxies strip ping/pong) as a known-unknown.
- **Binary streaming for large diffs or files**: future optimization, not needed for the thirteen UI requirements.

## Context & Research

### Relevant Code and Patterns

- `acp-poc/bridge/src/index.ts` — four endpoints to collapse. The `SseClient` interface, `session.sseClients` Set, `fanOut` helper, and `/events` ReadableStream are the SSE primitives being replaced. The `/rpc` handler's three branches (`session/prompt`, `session/new`, agent-reply) move to a single WS `message` handler that switches on `method`/`id` in the same way.
- `acp-poc/bridge/src/acp-stdio.ts` — `onNotification` / `onAgentRequest` / `onDeath` callbacks. Untouched; their output simply goes into a WS `send` instead of an SSE `controller.enqueue`.
- `acp-poc/bridge/src/history.ts` — `SessionHistory`. Untouched except that `resolvePermission` is now called from the WS message handler instead of the HTTP reply handler (same trigger — a JSON-RPC `id`+`result`/`error` frame from the browser).
- `acp-poc/web/index.html` — the `rpc()` helper (promise-returning fetch) and the `EventSource` in `init()` are replaced by a single `WebSocket` and an id-keyed promise map. The reducer (`applyFrame`, `applySessionUpdate`, and friends) is reused wholesale; it only cares about the JSON shape, which is unchanged.
- `acp-poc/bridge/src/probe.ts` / `probe-write.ts` / `verify-stdio.ts` — existing headless probes. They currently use `fetch` for both POST /rpc and GET /events. The plan adds a small WS-based probe helper so the same probes keep working.

### Institutional Learnings

- `docs/solutions/integration-issues/origin-header-csrf-blocks-sse-eventsource-2026-04-22.md` — the POST-strict / GET-lenient Origin rule exists because EventSource omits `Origin` on same-origin GETs. WebSocket browser handshakes (per [RFC 6455 §4.1](https://datatracker.ietf.org/doc/html/rfc6455#section-4.1) and the HTML spec's WebSocket constructor) always include `Origin`. This means R4 is a real simplification — the doc's open question *"is there a case where the split is still needed?"* gets a concrete answer in this plan's pros/cons deliverable: **no, for a browser-only bridge, collapsing to WS removes the need for the split entirely.**
- `docs/solutions/best-practices/headless-probe-vs-browser-parity-2026-04-22.md` — any probe added for the WS port must mirror the browser's handshake shape: `Origin: http://127.0.0.1:3001`, `Host: 127.0.0.1:3001`. The `ws` npm package takes these as constructor options.

### External References

- [RFC 6455 — The WebSocket Protocol](https://datatracker.ietf.org/doc/html/rfc6455) — frame format, handshake, ping/pong, close codes. Close codes 1000 (normal), 1001 (going away), 1006 (abnormal — never sent over the wire, inferred locally), 1008 (policy violation — used for origin rejection), and 1011 (server error) are the ones this plan's close path uses.
- [ws — Node.js WebSocket library](https://github.com/websockets/ws) — the chosen server-side WS implementation. Integrates with the Node `http.Server` via the `server.on('upgrade', ...)` hook; does not require swapping Hono's `@hono/node-server` serve() call. Browser client is the native `WebSocket` global — no client-side dependency.
- [Agent Client Protocol v1 (stdio)](https://agentclientprotocol.com/) — the ACP JSON-RPC shape does not care about transport. The thirteen UI requirements' "is this pure ACP / extension / synthesized?" disposition from `acp-poc/README.md` §"UI requirements verdict" does not change; what changes is only how the JSON frames hit the wire.
- MDN — [WebSocket client API](https://developer.mozilla.org/en-US/docs/Web/API/WebSocket). Notes: `readyState` has four values (CONNECTING=0, OPEN=1, CLOSING=2, CLOSED=3). `.send()` while not OPEN throws. `.close(code, reason)` is synchronous-to-send, async-to-observe via `onclose`.

## Key Technical Decisions

- **One path, `/ws`, carries every JSON-RPC frame.** Frames in both directions use the same `{jsonrpc, method?, id?, params?, result?, error?}` shape the HTTP and SSE surfaces already use. No new envelope, no binary frames, no sub-protocol. *Rationale:* the research question is "what changes when we swap transports?" — adding a second change (envelope evolution) confounds the answer. Keeping the wire shape identical lets the pros/cons doc isolate the transport-layer deltas.
- **`session/prompt` over WS is still logically blocking.** The browser's `rpc("session/prompt", …)` still resolves when the matching `id` arrives in a `result`/`error` frame. The WS does not change `turnInFlight` semantics; the server-side single-in-flight guard stays identical. *Rationale:* origin plan §Row 12 accepts blocking for v1. The WS port is not the place to also introduce `session/prompt_async`. That's a separate plan.
- **Bridge-proprietary methods use a `bridge/` prefix**: `bridge/get_history` and `bridge/revert` replace `GET /sessions/:id/history` and `POST /sessions/:id/revert`. The `bridge/agent_died` notification name is **kept** unchanged for wire continuity. *Rationale:* `bridge/` prefix mirrors the convention already used for `bridge/agent_died`. No cross-ACP-implementer compatibility concern — these are bridge-internal semantics, and the ACP spec's "unknown methods must be tolerated" rule applies.
- **Session affinity is implicit, not negotiated.** A WS client that opens `/ws` before `session/new` has returned is attached to the (single) active session as soon as one exists. There is no `sessionId` query parameter the way `GET /events?sessionId=` required. *Rationale:* the bridge is already single-session (documented in plan 001 Scope Boundaries). Adding session-id dispatch on the WS would be premature for a single-session PoC. The pros/cons doc will note that multi-session bridges would need per-message dispatch or a per-connection attach frame.
- **Origin + Host are enforced on the upgrade handshake, not on individual messages.** `ws`'s `verifyClient` callback inspects the HTTP request headers before completing the upgrade; a reject there yields HTTP 403 (or equivalent WS close code 1008 if upgrade has already been accepted). *Rationale:* the handshake is the only time those headers exist. Per-message auth would require a different mechanism (a token in the first frame), out of scope.
- **The bridge does not fire pings.** We rely on TCP keepalive and the browser's idle-socket behavior. *Rationale:* the existing 3-second SSE heartbeat exists to defeat idle-connection proxies in typical deployments. The PoC runs on `127.0.0.1` where no proxy is involved, so no active keepalive is needed. The pros/cons doc will call this out: WS ping/pong is available if we want it, but for a local PoC it's noise. If this were production we would revisit.
- **Graceful close uses code 1001 (going away)** for bridge-initiated shutdown on agent death, and code 1000 (normal) for browser tab close. *Rationale:* it matches the semantics the UI already encodes (`bridge/agent_died` frame + close). The browser's `onclose` handler inspects `event.code` to decide whether to auto-retry; on 1001 it does, on 1000 it doesn't.
- **Reconnect replays pending permissions on every new WS connection.** Identical to the current SSE behavior at `start` in `GET /events`. The code literally moves from one callback to another. *Rationale:* R5 parity.
- **No permessage-deflate compression.** *Rationale:* eliminates a variable. A fair transport comparison ships minimal options on both sides.

## Open Questions

### Resolved During Planning

- *Do we need to ship both transports side-by-side and switch via a flag?* No. This is a research-scope PoC; carrying both triples the maintenance surface for no research benefit. Plan 001 remains in git history as the HTTP+SSE baseline; after this refactor the only way to compare is to `git checkout` plan 001's terminal commit. Documented in the pros/cons doc as an explicit trade: "we took the harder lossy swap because we wanted one artifact to reason about, not two."
- *Does `session/prompt` need a streaming RPC variant?* No for this plan. The existing shape — one request, many mid-stream `session/update` notifications, one terminating result — maps to WS exactly the same way it maps to HTTP: the browser sends one request frame, then waits for the one `{id, result}` frame while reading interleaved notification frames.
- *How does hydration interact with a mid-turn reconnect?* Same as today: after `session/new` returns, the browser calls `bridge/get_history`, resets state, then starts consuming WS frames. The reducer tolerates post-hydration frames the same way it tolerates post-SSE-connect frames.
- *Do we need to worry about WebSocket message fragmentation?* No for our message sizes. `ws` handles fragmentation transparently for text frames; JSON-RPC envelopes in this PoC are all kilobytes or smaller.
- *Should the bridge accept multiple WebSocket connections?* Yes — same as SSE today, `session.sseClients` becomes `session.wsClients`. Multi-tab is a real failure mode: if the second tab joins and both are "live", incoming notifications fan out to both. The single-session-in-flight guard means only one tab can have `session/prompt` running, so no confused state results. Documented in pros/cons (it was already this way for SSE; the WS port inherits it).

### Deferred to Implementation

- Exact reconnect delay / backoff shape. The plan says "one attempt"; the pros/cons doc captures what we actually ship.
- Whether to expose `ws.binaryType` anywhere. Default is `"blob"` in browsers, `"nodebuffer"` in `ws` Node. We never send binary, so the setting is cosmetic.
- Whether to log the size of WS close frames' reason strings when emitting them. Low-stakes observability decision, settle at the call site.

## High-Level Technical Design

> *This illustrates the intended approach and is directional guidance for review, not implementation specification. The implementing agent should treat it as context, not code to reproduce.*

### Before (current HTTP + SSE topology)

```mermaid
sequenceDiagram
    participant B as Browser
    participant BR as Bridge (Hono)
    participant OC as opencode (stdio)

    B->>BR: GET /                (page load)
    BR-->>B: HTML
    B->>BR: POST /rpc            (initialize)
    BR->>OC: initialize
    OC-->>BR: result
    BR-->>B: 200 {result}
    B->>BR: POST /rpc            (session/new)
    BR->>OC: session/new
    OC-->>BR: {sessionId}
    BR-->>B: 200 {sessionId}
    B->>BR: GET /sessions/:id/history
    BR-->>B: 200 {snapshot}
    B->>BR: GET /events?sessionId=  (SSE stream opens)
    BR-->>B: ": connected"
    B->>BR: POST /rpc            (session/prompt)
    BR->>OC: session/prompt
    OC-->>BR: session/update x N
    BR-->>B: data: session/update x N   (via SSE)
    OC-->>BR: {id, result}
    BR-->>B: 200 {result}        (HTTP, not SSE)
    note over BR,B: Browser-side correlator joins POST response with<br/>interleaved SSE frames for one logical turn.
```

### After (WebSocket topology)

```mermaid
sequenceDiagram
    participant B as Browser
    participant BR as Bridge (Hono + ws)
    participant OC as opencode (stdio)

    B->>BR: GET /
    BR-->>B: HTML
    B->>BR: GET /ws (Upgrade: websocket, Origin: ...)
    BR-->>B: 101 Switching Protocols
    B->>BR: {jsonrpc, method: initialize, id: 1}
    BR->>OC: initialize
    OC-->>BR: result
    BR-->>B: {id: 1, result}
    B->>BR: {jsonrpc, method: session/new, id: 2}
    BR->>OC: session/new
    OC-->>BR: {sessionId}
    BR-->>B: {id: 2, result}
    B->>BR: {jsonrpc, method: "bridge/get_history", id: 3}
    BR-->>B: {id: 3, result: snapshot}
    B->>BR: {jsonrpc, method: session/prompt, id: 4}
    BR->>OC: session/prompt
    OC-->>BR: session/update x N
    BR-->>B: session/update x N     (same WS)
    OC-->>BR: {id, result}
    BR-->>B: {id: 4, result}         (same WS)
    note over BR,B: One logical channel. The id=4 frame just<br/>arrives in the same stream as the notifications.
```

### Bridge state delta

```
// Before:
session.sseClients: Set<SseClient>
fanOut(session, frame) {
  session.history.append(frame);
  for (const c of session.sseClients) c.write(frame);  // enqueue to ReadableStream
}

// After:
session.wsClients: Set<WebSocket>
fanOut(session, frame) {
  session.history.append(frame);
  const line = JSON.stringify(frame);
  for (const c of session.wsClients) {
    if (c.readyState === c.OPEN) c.send(line);
  }
}
```

### Browser RPC helper delta

```
// Before: one-shot fetch-per-call.
async function rpc(body) {
  const res = await fetch("/rpc", { method: "POST", body: JSON.stringify(body) });
  if (res.status === 204) return null;
  return await res.json();   // resolves this one call
}

// After: id-keyed promise map against a shared socket.
const pending = new Map<number|string, {resolve, reject}>();
ws.onmessage = (ev) => {
  const frame = JSON.parse(ev.data);
  if (frame.id !== undefined && !frame.method) {   // reply branch
    const entry = pending.get(frame.id);
    if (entry) {
      pending.delete(frame.id);
      if (frame.error) entry.reject(new Error(frame.error.message));
      else entry.resolve(frame.result ?? null);
    }
    return;
  }
  applyFrame(frame);   // everything else still goes through the reducer
  render();
};
function rpc(body) {
  return new Promise((resolve, reject) => {
    pending.set(body.id, {resolve, reject});
    ws.send(JSON.stringify(body));
  });
}
```

## Implementation Units

- [x] **Unit 1: WebSocket server setup (handshake + per-connection wiring, no protocol yet)**

**Goal:** Install `ws`, expose a single `GET /ws` endpoint that performs the upgrade, enforces Host + Origin on the handshake, and records each open socket into `session.wsClients`. No JSON-RPC routing yet — this unit just proves the handshake and the fan-out point. Fan-out code in `acpEnsure` is not yet switched over.

**Requirements:** R2, R4

**Dependencies:** None.

**Files:**
- Modify: `acp-poc/bridge/package.json` (add `ws` and `@types/ws`)
- Modify: `acp-poc/bridge/src/index.ts` (wire upgrade handler onto the HTTP server returned by `@hono/node-server`'s `serve()`)
- Create: `docs/solutions/best-practices/http-sse-vs-websockets-acp-bridge-2026-04-22.md` (seeded with frontmatter + headers for each upcoming section, first entry from this unit)

**Approach:**
- `@hono/node-server`'s `serve()` returns a `http.Server`. Attach a `ws.Server({ noServer: true })` and hook `server.on('upgrade', ...)` to hand matching upgrades to `wss.handleUpgrade`. Reject non-`/ws` upgrade paths and any upgrade whose Host/Origin fails the allowlist; on reject, write `HTTP/1.1 403 Forbidden\r\n\r\n` to the raw socket and destroy it (the ws library pattern for pre-upgrade rejection).
- Add a `session.wsClients: Set<WebSocket>` field (new) alongside the existing `sseClients` field. Do not remove `sseClients` yet — Unit 6 does that. This lets Unit 1 be reviewed independently without breaking the running app.
- On `wss.connection`, push the socket into `session.wsClients` if there is an active session; register `close` to remove it. No `message` handler yet — messages are dropped on the floor and logged at debug.
- Seed the pros/cons doc with: *"(Unit 1) Hono's Node adapter does not expose a first-class WS helper; the underlying `http.Server` is accessible via `serve()`'s callback, which is the path we take. This is more mechanical than plugging into Express' `upgrade` or Fastify's websocket plugin, but not worse than Node's stdlib http. First pro: the HTTP middleware (Host/Origin allowlist) was reusable on the upgrade request by reading the same headers off `req.headers`."*

**Patterns to follow:**
- `acp-poc/bridge/src/index.ts`'s existing middleware structure for the Host/Origin check — the allowlist `Set`s are reused as-is.
- The `Session` interface gains `wsClients`; mirror its shape to `sseClients`.

**Test scenarios:**
- Happy path: `curl --include -H "Host: 127.0.0.1:3001" -H "Origin: http://127.0.0.1:3001" -H "Upgrade: websocket" -H "Connection: Upgrade" -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: AAAAAAAAAAAAAAAAAAAAAA==" http://127.0.0.1:3001/ws` returns `101 Switching Protocols` and then hangs (as expected; curl is not a WS client).
- Edge case: request to `/ws` missing `Upgrade: websocket` returns HTTP 426 or 400 (whichever `ws` emits by default; do not fight it).
- Edge case: request with a bad `Origin` returns HTTP 403 *before* the upgrade completes. Verify with `curl -I -H "Origin: http://evil.example.com"`.
- Edge case: request with a bad `Host` returns HTTP 403 similarly.
- Edge case: request to `/ws-other` returns HTTP 404 (path mismatch).
- Integration: a real `new WebSocket("ws://127.0.0.1:3001/ws")` from a browser opens, logs a "connected" line to the bridge stderr, and disconnects cleanly on tab close. No runtime error in the browser console.

**Verification:**
- `npm run dev` from `acp-poc/bridge` starts without error after the port change.
- Manual: open the browser page, paste `new WebSocket("ws://127.0.0.1:3001/ws")` into DevTools, confirm `readyState === 1`.
- Pros/cons doc has the Unit 1 entry committed.

- [x] **Unit 2: Move browser→bridge JSON-RPC onto the WebSocket**

**Goal:** Replace the browser's `rpc(body)` fetch helper with a WS-backed version. Replace the bridge's POST `/rpc` handler's *method-forwarding* and *agent-reply* branches with a single `ws.on('message', ...)` switch. At the end of this unit, the browser sends `initialize`, `session/new`, `session/prompt`, `session/cancel`, and agent-reply frames over WS; incoming notifications still arrive via the old SSE stream (Unit 3 flips that).

**Requirements:** R1, R2

**Dependencies:** Unit 1.

**Files:**
- Modify: `acp-poc/bridge/src/index.ts` — add `ws.on('message', ...)` handler; keep `POST /rpc` handler registered but returning 410 Gone with a note to use WS
- Modify: `acp-poc/web/index.html` — replace `rpc()` implementation

**Approach:**
- Build an id-keyed `pending` Map in the browser (`Map<string|number, {resolve, reject}>`). `rpc(body)` assigns an id if the body doesn't have one (for notifications it uses fire-and-forget, no pending entry), `ws.send(JSON.stringify(body))`, and returns a Promise that the WS `onmessage` resolves when a matching reply arrives. Timeout after 30s with a rejection to avoid leaks if the bridge drops a frame.
- On the bridge, port each branch of the POST /rpc handler into a function `handleRpcFrame(ws, frame)`:
  - Agent-reply branch (`id` + `result`/`error`, no `method`) → same code, but errors reply *via WS* as `{id, error}` instead of an HTTP 400 JSON body.
  - `session/prompt` branch → same `turnInFlight` guard, same try/finally; success result is sent as `{id, result}` over the initiating WS (not broadcast). Error as `{id, error: {code: -32000, message}}`.
  - `session/new` branch → same idempotency; result sent as `{id, result}` on the initiating WS.
  - Other methods (`initialize`, `session/cancel`, any other forward) → `sendRequest` or `sendNotification` on the stdio ACP; reply shape same.
- Retire the `POST /rpc` endpoint: return 410 Gone with body `"POST /rpc is retired; use WebSocket /ws"`. Having a clear error is more useful than 404 if something desynchronizes.
- Add pros/cons entry: *"(Unit 2) The request/response correlation that HTTP gives you for free — one HTTP request, one response, no id tracking required — becomes your problem on a WS. You build a pending-promises map. It's 20 lines of code, but it is code, and it can leak if you don't time it out. First real con: lose the built-in HTTP lifecycle; gain explicit JSON-RPC id semantics visible at the transport layer. Pro: the code that reads the protocol now looks exactly like the JSON-RPC spec — request has id, response has matching id, notifications have no id. Before the port it took three file-jumps to see that."*

**Patterns to follow:**
- The existing POST /rpc handler's three branches (agent-reply / session-prompt / session-new / method-forward) translate one-to-one; read the current shape and move it.
- `rpc()` in the browser already returns a Promise; preserve the call-site API so `init()` and the Send button don't have to change.

**Test scenarios:**
- Happy path: page loads, `initialize` + `session/new` round-trip over WS, session id displays. Prompt works, `stopReason=end_turn` returns.
- Happy path: agent requests permission; browser clicks Allow; reply round-trips over WS; agent-side gets the reply and the turn continues.
- Edge case: concurrent `session/prompt` from the same tab returns `{id, error: {message: "a turn is already in flight"}}` — same 409-semantics, now over WS as an error frame.
- Edge case: `session/new` called twice from the same tab returns the cached `newResponse` (idempotency preserved).
- Edge case: WS closed mid-prompt: the pending entry times out after 30s and rejects; the UI shows the exited banner if the close was from the server.
- Error path: malformed JSON frame received by the bridge → log at stderr, ignore; no crash.
- Integration: old `POST /rpc` returns 410 with the helpful body.

**Verification:**
- Manual: send a prompt that calls a tool requiring permission. Confirm the permission prompt arrives (still via SSE in this unit), click Allow, confirm the reply returns via WS and the turn continues.
- DevTools Network tab shows zero `POST /rpc` entries after Unit 2 ships (only the one WS upgrade row).
- Pros/cons doc has the Unit 2 entry committed.

- [x] **Unit 3: Move bridge→browser notifications off SSE onto the WebSocket**

**Goal:** Remove the SSE `/events` endpoint entirely. Every notification and agent-initiated request that previously went through `session.sseClients` now goes through `session.wsClients`. Pending-permission replay on new WS connect is wired identically to the SSE version.

**Requirements:** R1, R2, R5

**Dependencies:** Unit 2. (If Unit 3 lands without Unit 2, the browser can't reply to agent requests — it would receive them but have no way back.)

**Files:**
- Modify: `acp-poc/bridge/src/index.ts`
- Modify: `acp-poc/web/index.html`

**Approach:**
- In `acpEnsure`'s `onNotification` / `onAgentRequest` callbacks, the `fanOut(session, frame)` call is unchanged in shape — but `fanOut` now iterates `session.wsClients` with `.send(JSON.stringify(frame))`. `SessionHistory.append` is called first as today (ordering invariant preserved).
- Delete the `GET /events` route and its `ReadableStream`, `encoder`, `heartbeat setInterval`, and the `SseClient` interface.
- In the WS `connection` handler, after adding the socket to `session.wsClients`, re-emit each `session.history.getPendingPermissions()` entry as `{jsonrpc, id: pr.id, method: "session/request_permission", params: pr.params}`. This is the literal move of the code from the SSE `start` handler.
- On `onDeath`, the bridge iterates `session.wsClients` and calls `ws.close(1001, "agent_subprocess_died")` after writing the `bridge/agent_died` notification frame. Browser's `onclose` with code 1001 triggers the exited banner (same UI path as today).
- Browser: remove the `EventSource` construction and its `onmessage` / `onerror` handlers. The WS `onmessage` handler already routes replies to the pending map (Unit 2); extend it so notifications (`method` set, `id` unset) and agent-initiated requests (`method` set, `id` set, no `result`/`error`) go through `applyFrame` exactly like the SSE path did.
- Add pros/cons entry: *"(Unit 3) EventSource's auto-reconnect is gone. The browser's `ws.onclose` now needs explicit reconnect-or-banner logic. For a local PoC this is fine — we chose to show the banner and let the user reload. In production this is a real operational cost, and it's a case where the HTTP+SSE stack was doing meaningful work for us. Pro: one socket means there's exactly one place to observe connection health. Con: the connection-health semantics we have to reimplement aren't trivial: distinguishing transient drop from agent death requires close-code inspection (1001 for agent death, 1000 for clean shutdown, everything else for abnormal)."*
- Add pros/cons entry: *"(Unit 3) Pending-permission replay works identically. The code moved from an SSE `start` closure to a WS `connection` closure with no semantic change. This is a clean win for the comparison: the reconnect-replay pattern is transport-agnostic when you hold the truth on the server."*

**Patterns to follow:**
- SSE's `start` handler was where the `pr of session.history.getPendingPermissions()` loop lived — literal move of this code, same shape.
- `fanOut` signature is unchanged.

**Test scenarios:**
- Happy path: open page, send prompt, see tool pills update in place as `tool_call_update` frames arrive via WS.
- Happy path: permission prompt during a turn renders, Allow is clicked, turn continues — all traffic on one WS row in DevTools.
- Reconnect: with a pending permission outstanding, close and re-open the WS (browser: `ws.close(); new WebSocket(...)` in DevTools; or refresh the page). The new WS connection receives the `session/request_permission` frame within the first 100ms.
- Edge case: `kill -9 <opencode-pid>` → bridge writes `bridge/agent_died` notification, then `ws.close(1001, ...)`. Browser sees the frame, sets `state.agentExited = true`, shows the banner. Close code 1001 triggers the "banner + don't auto-retry" path.
- Integration: all thirteen origin-plan UI requirements still exercisable against a live opencode. Spot-check the five most load-bearing (streaming deltas, tool pills, permission, plan panel, revert) manually.

**Verification:**
- Manual: full smoke test of plan 001's thirteen rows.
- DevTools Network tab shows one WS row; no `/events` row ever.
- `GET /events` returns 404 (route is gone).
- Pros/cons doc has the Unit 3 entries committed.

- [x] **Unit 4: Move hydration and revert onto WebSocket methods**

**Goal:** Replace `GET /sessions/:id/history` with `bridge/get_history` and `POST /sessions/:id/revert` with `bridge/revert`. Retire both HTTP endpoints.

**Requirements:** R1, R2

**Dependencies:** Unit 2 (hydration and revert are both client-initiated RPC calls — they use the same pending-promises plumbing).

**Files:**
- Modify: `acp-poc/bridge/src/index.ts` — add two new method branches in `handleRpcFrame`; remove the two HTTP routes
- Modify: `acp-poc/web/index.html` — replace the `fetch("/sessions/.../history")` and `fetch("/sessions/.../revert")` calls with `rpc({method: "bridge/get_history", ...})` / `rpc({method: "bridge/revert", ...})`

**Approach:**
- `handleRpcFrame` switches on `frame.method`. Add:
  - `method === "bridge/get_history"`: require an active session; validate `params.sessionId === activeSession.id`; reply with `{id, result: activeSession.history.snapshot()}`. If no active session, reply `{id, error: {code: -32010, message: "no active session"}}` (the equivalent of today's 410 Gone).
  - `method === "bridge/revert"`: same structure; validate `params.sessionId`, `params.partId` (string, ≤ 256 chars — same cap as today); reject with `{code: -32010, message}` if `turnInFlight`. On success, call `history.removeFromPart(partId)`, emit one `{jsonrpc, method: "session/update", params: {sessionId, update: {sessionUpdate: "x_part_removed", partId}}}` per removed part to all WS clients (not just the caller — the fan-out mirrors today's SSE behavior), then reply `{id, result: {removed}}`.
- Delete the two HTTP routes. The CSRF middleware's POST-strict branch now has no consumers besides `POST /rpc` (which Unit 2 made 410); Unit 6 cleans that up.
- Browser: `hydrateFromSnapshot` is reused wholesale; only the fetch call that feeds it changes to `rpc({method: "bridge/get_history", params: {sessionId}})`. `revertFromPart` similarly changes its fetch to an `rpc({method: "bridge/revert", params: {sessionId, partId}})` call.
- Add pros/cons entry: *"(Unit 4) HTTP endpoints for side-channel operations become `bridge/*` JSON-RPC methods without ceremony. The code paths are simpler — one shape of request, one shape of error, all handled by the same error-propagation machinery. Con: no more `curl POST /sessions/.../revert | jq` for a quick manual sanity check; you need a WS client. Pro: the request-cap, partId-length validation, and turnInFlight guard all collapsed to one consistent branch instead of three (POST body parser, query param parser, HTTP status code mapping). Much fewer places for an error-shape inconsistency to hide."*

**Patterns to follow:**
- The existing HTTP revert/history handlers' validation order (session check → param check → turn check → action) maps one-to-one.
- Error codes: we pick `-32010` for "no active session" and `-32011` for "cannot revert while turn in flight"; these are in the JSON-RPC server-error band (-32000 to -32099). Document in the pros/cons doc that this was a place we invented numbers — there's no spec for bridge-internal errors.

**Test scenarios:**
- Happy path: refresh page mid-turn, hydration snapshot arrives via WS, UI rehydrates, SSE-era regression tests pass.
- Happy path: revert on first user message, two `x_part_removed` frames arrive at the WS, state prunes, input pre-fills.
- Edge case: revert attempted during `turnInFlight === true` → reply has `error.code === -32011`. Browser shows "cannot revert while a turn is in flight".
- Edge case: revert with `partId` > 256 chars → reply `error.code === -32602` (invalid params). Not today's exact 400 code, but JSON-RPC-idiomatic. Call this out in the pros/cons doc as an *explicit trade*.
- Edge case: `bridge/get_history` called when no active session → `error.code === -32010`. Browser catches and shows the exited banner (same UX as today's 410).
- Integration: after Unit 4, the only HTTP routes the bridge serves are `GET /` (HTML) and the WS upgrade at `GET /ws`.

**Verification:**
- Manual: confirm refresh-mid-turn and revert both work end-to-end.
- `curl http://127.0.0.1:3001/sessions/xxx/history` returns 404.
- Pros/cons doc has the Unit 4 entry committed.

- [x] **Unit 5: One-attempt reconnect + exited-banner fallback**

**Goal:** When the WS drops unexpectedly (not code 1000, not code 1001), the browser attempts exactly one reconnect after 500ms. If that fails, the exited banner shows. The point is *not* to build a good reconnect story; it is to document what the work looks like when EventSource's auto-reconnect isn't doing it for you.

**Requirements:** R1 (banner parity for unrecoverable drops)

**Dependencies:** Unit 3.

**Files:**
- Modify: `acp-poc/web/index.html`

**Approach:**
- `ws.onclose = (ev) => { ... }` inspects `ev.code`:
  - `1000` (normal — browser tab is closing): do nothing, page is unloading.
  - `1001` (going away — bridge on agent death): set `state.agentExited = true`; render. Do not retry.
  - Anything else (`1006` = abnormal, `1011` = server error, etc.): attempt one reconnect via `setTimeout(openWs, 500)`. If the reconnect's `onopen` fires, resume as normal. If the reconnect's `onclose` fires before `onopen`, set `state.agentExited = true`; render.
- Add pros/cons entry: *"(Unit 5) EventSource auto-reconnect was doing more work than we noticed. Its built-in exponential backoff, automatic re-issue of the GET with Last-Event-ID (if the server set one), and graceful `onerror→reconnect` flow are all things we get to reimplement on WS. We chose one-shot retry for the PoC, which is about 10 lines and is fine for localhost. A real production version would want backoff, jitter, a max-attempts cap, and probably a resume-token mechanism. None of that is hard, but it adds up. Net: the WS port lost us one page of infra that EventSource gave us for free."*
- Add pros/cons entry: *"(Unit 5) Close-code inspection is how the bridge now signals `agent_died` vs `clean shutdown` to the browser. This is a nice piece of protocol-level clarity the SSE surface did not have (SSE's `onerror` gives you no close code at all — just "something went wrong"). Pro for WS."*

**Patterns to follow:**
- The existing `bridge/agent_died` frame continues to arrive before the close; the close is just a follow-up. The reducer still sets `state.agentExited` on the frame — the close-code handling is defense-in-depth.

**Test scenarios:**
- Happy path: normal page close → code 1000 → no reconnect, no banner.
- Happy path: bridge stops (Ctrl-C in the bridge terminal) → server sends `bridge/agent_died` then closes with 1001 → banner appears, no reconnect attempted.
- Edge case: drop the WS via DevTools `ws.close(4001)` (abnormal code) → one reconnect attempt 500ms later; if bridge is alive, the session resumes (history is rehydrated). If bridge is dead, banner after the retry fails.
- Edge case: network blip simulation via `tc qdisc` or just killing the bridge and restarting it in < 500ms. The reconnect gets a fresh session id (the bridge lost state); hydration returns an empty snapshot. UI resets. Document in pros/cons as a limit of the PoC.

**Verification:**
- Manual: exercise all three paths above and confirm the banner timing.
- Pros/cons doc has the Unit 5 entries committed.

- [x] **Unit 6: Simplify CSRF middleware, retire POST-strict / GET-lenient split**

**Goal:** With no SSE GET and no browser-issued non-page GETs, the only HTTP requests the bridge handles from a browser are `GET /` (page load, no credentials, no cross-origin risk) and `GET /ws` (WS upgrade — always carries Origin for browser clients). The complex POST-strict / GET-lenient-on-absent-Origin split becomes unnecessary. Collapse the middleware to: "every non-`GET /` request must have a matching Host and a matching Origin."

**Requirements:** R4

**Dependencies:** Units 2, 3, 4 (all three must have removed their HTTP consumers).

**Files:**
- Modify: `acp-poc/bridge/src/index.ts`
- Modify: `docs/solutions/integration-issues/origin-header-csrf-blocks-sse-eventsource-2026-04-22.md` (add a "Follow-up (WebSocket port)" section noting this simplification is now possible)

**Approach:**
- The middleware's `if (method === "POST") { strict } else { lenient-on-absent }` block becomes `if (url.pathname !== "/") { strict-origin }`. One branch, one policy.
- The Origin check on the WS upgrade in Unit 1 stays as-is (same allowlist).
- Add pros/cons entry: *"(Unit 6) One of the real pros: the Origin-header asymmetry problem that bit us on SSE (documented in the origin-header-csrf learning) disappears. WebSocket browser handshakes always send Origin per RFC 6455; there's no `GET /events` with a missing Origin to special-case. The middleware gets smaller and the mental model is cleaner: every non-page-load request carries credentials and the same CSRF policy applies. For a team picking transports, this is a concrete 'WS simplifies some security invariants' data point."*

**Patterns to follow:**
- The allowlist `Set<string>` types for Host and Origin remain; only the branching around them changes.

**Test scenarios:**
- Happy path: `GET /` with no Origin (same-origin page load) succeeds.
- Happy path: WS upgrade from the page succeeds (Origin present).
- Error path: any cross-origin WS upgrade (different Origin header value) is rejected at 403 during the upgrade. Exercise with `curl -H "Origin: http://evil.example.com" ...`.
- Error path: `GET /` from a different Origin (synthetic test) is 403. This is a behavior change from plan 001, where `GET /` was lenient-on-absent. We want strict on any cross-origin `GET /` as well; the CSP angle is for a future plan.

**Verification:**
- Manual: the PoC still loads and runs end-to-end.
- The origin-header-csrf learning doc has a one-paragraph follow-up pointing at the WS port.
- Pros/cons doc has the Unit 6 entry committed.

- [x] **Unit 7: Probe parity — update the headless probes to use WebSocket**

**Goal:** The `acp-poc/bridge/src/probe.ts` / `probe-write.ts` / `verify-stdio.ts` probes currently use `fetch`. Port them to use the `ws` client library so they continue to verify end-to-end behavior against the new transport. The `headless-probe-vs-browser-parity-2026-04-22.md` learning says probes must send the same Host/Origin shape the browser sends; apply that rule to the WS upgrade.

**Requirements:** R1

**Dependencies:** Units 2, 3, 4.

**Files:**
- Modify: `acp-poc/bridge/src/probe.ts`
- Modify: `acp-poc/bridge/src/probe-write.ts`
- Modify: `acp-poc/bridge/src/verify-stdio.ts`

**Approach:**
- Extract a small helper `openProbeWs(): Promise<WebSocket>` that creates `new WebSocket("ws://127.0.0.1:3001/ws", { headers: { Host: "127.0.0.1:3001", Origin: "http://127.0.0.1:3001" } })` and resolves on `open`. Each probe builds a small `rpc()` helper on top (the same pending-promises pattern the browser uses) and issues its calls through that.
- Where a probe previously read SSE frames by iterating `fetch('/events').body!.getReader()`, it now pushes incoming messages onto a queue in `ws.on('message', ...)` and dequeues them.
- Probes assert the same outcomes they did before (e.g., "a fabricated-id agent reply returns a bridge error").
- Add pros/cons entry: *"(Unit 7) Probe authoring on WS requires a tiny framework — the id-keyed pending map, the queue for push frames — versus HTTP-and-SSE where each probe just drives fetch. For one-off probes this is friction. For a suite of probes it's refactored into a shared helper and disappears. Small real-world cost to note, not a showstopper."*

**Patterns to follow:**
- Existing probe structure (sequence of assertions). Keep assertion shape unchanged.
- `headless-probe-vs-browser-parity-2026-04-22.md`: the `ws` npm lib lets you pass explicit `headers`, so the Host/Origin parity rule applies exactly as it did to fetch.

**Test scenarios:**
- Happy path: `npx tsx acp-poc/bridge/src/probe.ts` exercises the full happy-path turn and exits 0.
- Happy path: `npx tsx acp-poc/bridge/src/probe-write.ts` drives a write-capable turn and asserts the expected side effects.
- Happy path: `npx tsx acp-poc/bridge/src/verify-stdio.ts` verifies stdio lifecycle unchanged.
- Edge case: a probe with a bad Origin fails to open the WS and exits with a clear message, not a hang.

**Verification:**
- All three probes run to completion against a running bridge and print their expected PASS output.
- Pros/cons doc has the Unit 7 entry committed.

- [x] **Unit 8: Final documentation — finalize the pros/cons doc, update the README**

**Goal:** Roll up the incrementally-captured entries in `docs/solutions/best-practices/http-sse-vs-websockets-acp-bridge-2026-04-22.md` into a coherent document with a summary table, an honest verdict, and a list of what each transport is actually better at. Update `acp-poc/README.md` to note the transport swap and point at the doc.

**Requirements:** R3

**Dependencies:** Units 1–7 complete (so all observed entries are captured).

**Files:**
- Modify: `docs/solutions/best-practices/http-sse-vs-websockets-acp-bridge-2026-04-22.md`
- Modify: `acp-poc/README.md`
- Modify: `docs/plans/2026-04-22-002-refactor-websocket-transport-plan.md` (this plan — mark `status: completed`)

**Approach:**
- The pros/cons doc gains three final sections at this unit:
  - **Summary table.** Rows: `Connection model`, `Request/response correlation`, `Reconnect behavior`, `CSRF surface`, `Back-channel discovery via curl`, `Close-code / error clarity`, `Operational cost`, `Multi-tab fan-out`. Each with "HTTP+SSE", "WebSocket", and "Net difference".
  - **Verdict.** One paragraph: for a single-session local PoC, WebSockets simplify three real things (one channel, one CSRF policy, close-code clarity) and cost us one meaningful thing (reconnect logic). For a production multi-session bridge we would revisit: the single-socket model has real proxy and operational tradeoffs the PoC can't answer.
  - **Unresolved questions flagged for future work.** Compression (permessage-deflate), session multiplexing (one socket per tab vs one socket per session), binary frames for large diffs.
- `acp-poc/README.md`: add one paragraph in the UI requirements verdict section noting that the bridge was ported to WebSockets after plan 001 completed, and pointing at the comparison doc.

**Patterns to follow:**
- `acp-poc/README.md` voice — "Verdict: … with caveats" style.
- `docs/solutions/best-practices/headless-probe-vs-browser-parity-2026-04-22.md` as a frontmatter + sections template.

**Test scenarios:**
- Test expectation: none — documentation-only unit.

**Verification:**
- A colleague reading the pros/cons doc cold can answer "should we pick WS or HTTP+SSE for an ACP bridge?" in a specific context without needing to read the code diff.
- `acp-poc/README.md`'s UI requirements verdict table is unchanged; a short paragraph below it mentions the WS port.

## System-Wide Impact

- **Interaction graph:** The Hono app loses three HTTP routes (`POST /rpc`, `GET /events`, `GET /sessions/:id/history`, `POST /sessions/:id/revert`) and gains one (`GET /ws` WS upgrade). The `acpEnsure` callbacks continue to be `onNotification` / `onAgentRequest` / `onDeath`, unchanged; only the fan-out target changes. `SessionHistory.append` is still called before every fan-out (invariant preserved).
- **Error propagation:** Server-side errors that were HTTP status codes become JSON-RPC error frames. Mapping: 400 → -32602 (invalid params), 409 → -32011 (turn in flight), 410 → -32010 (no active session), 502 → -32000 (generic server error). The browser's existing catch sites already handle `Error` instances; only the error.message text source changes.
- **State lifecycle risks:** Multi-tab: today two SSE clients both receive every frame. After the port two WS clients both receive every frame. The single-turn-in-flight guard still forces only one tab's `session/prompt` to be active. No regression.
- **API surface parity:** No ACP wire-shape change. Every `sessionUpdate`, every `tool_call_update`, every `session/request_permission` is byte-identical on the wire (modulo being wrapped in a WS text frame vs an SSE `data:` envelope).
- **Integration coverage:** All thirteen UI requirements must still pass. Unit 3's verification step is the central integration gate. The `history.test.ts` and `plan-synth.test.ts` unit tests are unchanged — they're pure reducer tests with no transport involvement.
- **Unchanged invariants:** `acp-poc/bridge/src/acp-stdio.ts` is not touched. The stdio wire trace (`bridge.log`, `opencode.log`) is unchanged. The thirteen UI requirements' disposition table in `acp-poc/README.md` (pure-ACP / extension / synthesized) is unchanged — transport is orthogonal to wire-shape.

## Risks & Dependencies

| Risk | Mitigation |
|------|------------|
| `@hono/node-server` and `ws` don't cooperate cleanly on the same `http.Server` instance | The `serve()` callback exposes the `http.Server`; `ws`'s `noServer: true` + manual `server.on('upgrade', ...)` is the textbook way to share. If it does fight, drop to using `http.createServer` directly with `app.fetch` as the request handler — one extra level of indirection, well-documented. |
| Pending-permission ids collide when a browser reconnects (the id is server-assigned and stable per outstanding permission, but the browser's post-reconnect reducer might double-handle it) | The browser's `addPendingPermission` already skips duplicates by id (see existing comment in `web/index.html`). WS port preserves this guard. |
| A WS message that exceeds `ws`'s default `maxPayload` (100MB) silently drops the connection | Default cap is well above any ACP frame we emit (observed max ~tens of KB). Document the default in the pros/cons doc; don't reduce it (a legitimate large plan response or diff could push low-MB). |
| The retired `POST /rpc` 410 handler is helpful to humans but might confuse an old probe or stale browser tab | The 410 body string is explicit (`"POST /rpc is retired; use WebSocket /ws"`). Probes are updated in Unit 7. |
| A reader of the code wonders where to reconnect logic lives | Pros/cons doc explicitly calls this out as a WS-introduced operational cost. Plan's Unit 5 is a one-shot attempt intentionally — a production version would need more. |
| The POST-strict / GET-lenient middleware gets over-simplified and breaks `GET /` for some edge case we didn't consider | Unit 6's test scenarios explicitly exercise `GET /` with and without Origin. The page loads fine same-origin; cross-origin is 403 (which is correct). |
| `ws` close-code semantics vary slightly across browsers | Close codes 1000, 1001, 1006, 1011 are universal per the HTML spec. We don't branch on anything more granular. |

## Documentation / Operational Notes

- One new long-lived doc: `docs/solutions/best-practices/http-sse-vs-websockets-acp-bridge-2026-04-22.md`. Seeded in Unit 1, grows through Units 2–7, finalized in Unit 8.
- One existing learning gets a follow-up paragraph: `docs/solutions/integration-issues/origin-header-csrf-blocks-sse-eventsource-2026-04-22.md`. The original symptom went away structurally; the follow-up cites where and why.
- `acp-poc/README.md` gains a small pointer to the comparison doc in the UI requirements verdict section.
- No monitoring, no rollout, no feature flags — local PoC.
- The `opencode.log` and `bridge.log` wire traces continue to capture every stdio frame; WS message logging is added at debug level in the bridge if `DEBUG=1` is set, but defaults off (no new noisy log file).

## Sources & References

- **Origin plan (predecessor):** [docs/plans/2026-04-22-001-feat-acp-ui-requirements-plan.md](2026-04-22-001-feat-acp-ui-requirements-plan.md) — established the thirteen-requirement baseline on HTTP+SSE.
- **ACP PoC viability report:** [acp-poc/README.md](../../acp-poc/README.md) — transport-layer baseline and the verdict table this plan preserves.
- **Origin-header CSRF learning:** [docs/solutions/integration-issues/origin-header-csrf-blocks-sse-eventsource-2026-04-22.md](../solutions/integration-issues/origin-header-csrf-blocks-sse-eventsource-2026-04-22.md) — becomes structurally obsolete on the WS port; gets a follow-up paragraph in Unit 6.
- **Headless-probe-parity learning:** [docs/solutions/best-practices/headless-probe-vs-browser-parity-2026-04-22.md](../solutions/best-practices/headless-probe-vs-browser-parity-2026-04-22.md) — applies to Unit 7's WS probes as it did to the fetch ones.
- **RFC 6455 — The WebSocket Protocol:** https://datatracker.ietf.org/doc/html/rfc6455
- **ws — Node.js WebSocket library:** https://github.com/websockets/ws
- **MDN — WebSocket API:** https://developer.mozilla.org/en-US/docs/Web/API/WebSocket
- **Agent Client Protocol spec (v1):** https://agentclientprotocol.com/
