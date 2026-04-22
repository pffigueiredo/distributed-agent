---
module: acp-poc/bridge
category: best-practices
date: 2026-04-22
problem_type: best_practice
component: architecture
severity: informational
tags:
  - transport
  - websocket
  - http
  - sse
  - microvms
  - stateless
  - architecture
  - acp
  - session-management
  - hybrid
related_components:
  - frontend
  - backend
  - infrastructure
---

# Hybrid HTTP + WebSocket transport for agent bridges on stateless microVMs

## Context

When an agent-bridge (browser ⇄ bridge ⇄ agent-subprocess) runs on **stateless, ephemeral compute** (microVMs, scaled-to-zero containers, spot instances) with **conversation state persisted externally** (Postgres, Redis, object storage), the transport choice between "pure HTTP + SSE" and "pure WebSocket" looks different than it does for a single-process local PoC.

Plan 001 (`docs/plans/2026-04-22-001-feat-acp-ui-requirements-plan.md`) shipped an ACP bridge over HTTP + SSE. Plan 002 (`docs/plans/2026-04-22-002-refactor-websocket-transport-plan.md`) ported it to pure WebSocket and captured the raw transport tradeoffs in `docs/solutions/best-practices/http-sse-vs-websockets-acp-bridge-2026-04-22.md`. Both plans assumed single-process, single-session, local execution. Neither answers: *what's the right shape when the bridge runs on stateless compute with external state?*

This document records the architectural answer that emerged: **hybrid HTTP + WebSocket**, with a principled boundary at "am I in a live conversation?"

## Guidance

### The split

**HTTP (stateless, any replica can serve):**
- Page load (`GET /`)
- Auth handshake, session cookies, short-lived token issuance
- `GET /sessions` — list user's past conversations
- `POST /sessions` — allocate a new conversation (**DB write only; no agent spawn, no VM pinning**)
- `GET /sessions/:id` — conversation metadata
- `GET /sessions/:id/history` — **hydration snapshot**, cacheable, routable anywhere
- `DELETE /sessions/:id` — archive/delete
- Any one-shot request/response that doesn't need to interleave with live agent output

**WebSocket (sticky to one replica for the live conversation):**
- `/ws?sessionId=X` — attach to the live conversation
- `session/prompt`, `session/cancel`, permission replies, `bridge/revert`
- Incoming `session/update` stream, `session/request_permission`, `agent_died`

The boundary is: **"is the user currently in a live conversation with the agent?"**
Outside it → HTTP. Inside it → WebSocket.

### Three layers called "session" — don't conflate them

Overloaded terminology is the most common cause of confusion in this space. The three distinct things:

| Layer | What it is | Where it lives | Lifetime |
|---|---|---|---|
| **Database session** | A Postgres row: `{sessionId, userId, title, createdAt, transcript…}` | Postgres | Until deleted |
| **Agent protocol session** (e.g., ACP's `session/new`) | An in-memory conversation context inside the agent subprocess | Inside the agent process | Lifetime of the subprocess |
| **Bridge in-memory session** | The bridge's per-connection state (history buffer, WS client set, pending permissions) | Inside the bridge process on a specific VM | Lifetime of the VM |

**None of these is the VM itself.** The VM is the runtime that happens to host layers 2 and 3.

### Session creation vs VM allocation

Keep these decoupled:

**`POST /sessions` should be a cheap stateless DB write.**

```
POST /sessions
  → any stateless replica handles it
  → INSERT INTO sessions (id, user_id, created_at) VALUES (...)
  → return { sessionId }
  → no agent subprocess, no VM pinning, no protocol-level session yet
```

**VM + subprocess allocation happens when the user actually opens the conversation, i.e., on WS attach:**

```
WS /ws?sessionId=X
  → routed to a VM from the pool (any VM)
  → that VM reads sessionId from Postgres
  → spawns agent subprocess (cold start)
  → calls agent's session/load if transcript exists, else session/new
  → rebuilds bridge's in-memory history from Postgres transcript
  → accepts WS, fans out live frames from that point forward
```

**Why this split:** users who create 10 sessions but only actively chat in 2 don't pay for 10 VMs worth of cold starts. Cold start is paid at "I'm about to talk to the agent," not at "I want a sessionId to save a placeholder."

### Protocol-level session methods become bridge-internal

In a single-process PoC, the browser calls the agent protocol's `session/new` directly because the browser ⇄ bridge relationship is 1:1 with browser ⇄ agent. In the hybrid model, it isn't — the bridge decides based on DB state:

- DB transcript is empty for this sessionId → bridge calls `session/new` against the agent
- DB transcript has prior messages → bridge calls `session/load` against the agent

The browser never sees this distinction. Its interface is just:
- `POST /sessions` — give me a new sessionId
- `WS /ws?sessionId=X` — connect me to this conversation, live

Agent-protocol methods (`session/new`, `session/load`, protocol-version negotiation) disappear behind the bridge. Which is how most agent protocols intend it — the client-facing interface doesn't need to mirror the agent-facing interface.

### Hydration goes back to HTTP — intentional

Pure-WebSocket migrations often move hydration into a WS method (`bridge/get_history` in our case). For stateless-microVM architectures, **pull it back to HTTP**:

- `GET /sessions/:id/history` is a pure function of `sessionId` + Postgres state
- Any replica can serve it — no VM pinning
- Cacheable (ETag, `If-Modified-Since`) if transcripts are append-only
- Eliminates the pre-hydration frame race that pure-WS introduces (snapshot and live frames no longer share a channel, so "the snapshot reply lands after a live frame" becomes impossible)
- `curl | jq`-able for debugging

The race-avoidance alone is worth it. Pure-WS needs a `preHydrationFrames` buffer on the client to queue live notifications until the snapshot arrives; HTTP-then-WS gives you sequential ordering for free.

### Ordering contract between hydration and live stream

HTTP snapshot returns a `seq` or `high-water mark`; WS subscribe request includes `?sinceSeq=N`. Bridge streams only frames strictly after N. Pattern:

```
1. Browser: GET /sessions/:id/history → { snapshot, seq: 1234 }
2. Browser: hydrate UI
3. Browser: open WS /ws?sessionId=X&sinceSeq=1234
4. Bridge: fan out only frames where bridge-assigned seq > 1234
```

Mirrors SSE's `Last-Event-ID` header, made explicit. Prevents double-apply of any frame that arrived between the DB snapshot and WS subscribe.

### VM-handoff coordination

A browser reconnect can land on a different VM than the one that previously owned the session. Two VMs may momentarily think they own session X. Options:

| Approach | How it works | Tradeoff |
|---|---|---|
| **Pessimistic lock** | Postgres advisory lock on `session:X`, held by the owning VM, expires on VM death | Serialized ownership; guaranteed no-concurrent-writers, but blocks on failover |
| **Optimistic latest-writer-wins** | Any VM with a live WS owns the session; older VM's fan-out dies naturally when its client disconnects | No coordination overhead; accepts brief double-ownership windows |
| **Stateless reconstruction** | Postgres is source of truth; both VMs can reconstruct identical state via `session/load`; DB row-level constraints handle write conflicts | Simplest; requires disciplined idempotency in the reducer |

For ACP-shaped bridges where the transcript is append-only and `session/load` is deterministic, **optimistic or stateless reconstruction is fine**. Pessimistic locking is overkill.

### Auth flows across both transports

Auth needs to work on HTTP and WS, consistently. Two viable patterns:

1. **Session cookie on both sides**: HTTP sets a `Set-Cookie`; browser's WS handshake sends the same cookie as `Cookie:` header; bridge validates both against the same auth backend.
2. **Short-lived WS token**: HTTP issues a time-limited token when the browser is about to open a WS; WS handshake validates the token. Token rotation lives in the HTTP flow.

Either way: **a WS whose backing HTTP session expired should be proactively closed** (server-side TTL enforcement via close code 1008 "Policy Violation"). Otherwise a stolen cookie + a malicious tab = authenticated access for the socket's full lifetime.

## Why This Matters

### What the hybrid preserves from pure-WebSocket

- Single channel for **live** bidirectional JSON-RPC (prompt + interleaved cancel + streaming frames + permission replies on one socket, ordered by protocol)
- Close-code clarity for agent-death vs abnormal drops vs clean shutdown
- Protocol visibility — reading live-session code looks like the JSON-RPC spec
- Handshake-only Origin check stays simple (no `EventSource` Origin asymmetry)

### What the hybrid recovers from HTTP + SSE

- **Stateless routing** for all boot-time operations — any replica serves auth, list, metadata, hydration
- **Cacheable hydration** — `GET /sessions/:id/history` is a pure function of sessionId + DB state
- **`curl | jq` debuggability** for non-live flows — most of the surface area
- **Every non-live request visible** in load balancer logs, APM, proxy traces
- **Standard HTTP auth middleware** runs on real HTTP requests (rate limiting, audit logging, CSRF tokens)
- **Cold-start only when needed** — browsing past sessions doesn't spin up agents
- **Per-POST retry atomicity** — a failed boot-time request is a single clean retry

### What the hybrid does NOT solve

Transport choice doesn't fix protocol-level gaps. The following remain regardless of transport:

1. **Mid-turn durability**: agent protocols without a durable turn primitive (ACP v1, and most others today) cannot resume a mid-stream prompt on a different subprocess. If a VM recycles mid-prompt, the turn is lost under any transport. The fix is a protocol extension (ACP's draft `session/prompt_async` or equivalent), not a transport swap.

2. **Agent subprocess cold-start**: if each VM spawns its own subprocess on-demand, cold-start cost is transport-agnostic. Mitigations (warmed pools, pre-spawned subprocesses) are orthogonal to HTTP/WS.

3. **Protocol-level state reconstruction cost**: on VM handoff, the new VM has to `session/load` against a fresh subprocess and rebuild bridge-local state from the transcript. Same work under either transport.

### What the hybrid costs

- **Two transports to maintain** — separate client helpers (fetch wrapper + WS-pending-promises map), separate error shapes (HTTP status codes vs JSON-RPC error codes), separate failure modes to reason about
- **Auth has to stay in sync** across both (cookie rotation, token TTL, logout propagation)
- **Consistency model between snapshot and live stream** requires an explicit high-water-mark or sequence-number contract
- **Boundary discipline**: every new operation asks "live, or not?" — the team has to answer consistently

None of these are hard individually. Together, they're the real price of the pattern.

## When to Apply

**Apply the hybrid pattern when:**

- Compute is stateless or ephemeral (microVMs, serverless, scale-to-zero)
- Conversation state is persisted externally (Postgres, Redis, object storage)
- You need horizontal scaling across many replicas
- Observability matters and you want most traffic visible in standard HTTP-aware infra
- Auth + rate limiting + audit logging are centralized and HTTP-based
- Users frequently browse past conversations without activating them (cold-start matters)

**Stick with pure WebSocket when:**

- It's a single-process local tool (the PoC case — plan 002)
- You have a small, fixed set of clients that stay connected (developer tools, internal dashboards)
- Every interaction is inside an active conversation; there is no meaningful "boot-time" surface

**Stick with pure HTTP + SSE when:**

- Browser-initiated RPCs are rare or idempotent (mostly-read-only)
- You want maximum `curl` debuggability and minimum new transport surface
- EventSource's auto-reconnect is genuinely all you need on the streaming side
- You're not ready to own hand-rolled reconnect infrastructure

## Examples

### Example 1: user lists past conversations (no VM, no agent)

```
Browser                          Any HTTP replica              Postgres
  │                                    │                          │
  ├── GET /sessions ──────────────────>│                          │
  │   Cookie: session=...              ├── SELECT id, title, ...─>│
  │                                    │<── rows ─────────────────┤
  │<── 200 [{sessionId, title}, ...] ──┤                          │
  │                                    │                          │
```

Cost: one DB query on whichever replica was nearest. No VM allocation, no agent spawn.

### Example 2: user creates a new conversation (no VM, no agent)

```
Browser                          Any HTTP replica              Postgres
  │                                    │                          │
  ├── POST /sessions ─────────────────>│                          │
  │   (title: "New chat")              ├── INSERT sessions ──────>│
  │                                    │<── {id: ses_...} ────────┤
  │<── 201 {sessionId: ses_...} ───────┤                          │
```

Cost: one DB write. User has a `sessionId` to come back to whenever they're ready.

### Example 3: user opens a conversation for real (VM + agent allocated)

```
Browser                  Any HTTP             VM pool           Agent subprocess   Postgres
  │                      replica              (new VM)           (spawned by VM)
  │                         │                     │                    │              │
  ├── GET /sessions/X ─────>│                     │                    │              │
  │   /history              ├── SELECT transcript ───────────────────────────────────>│
  │                         │<── {transcript, seq: 847} ────────────────────────────┤
  │<── 200 {snapshot, 847} ─┤                     │                    │              │
  │                         │                     │                    │              │
  │── hydrate UI            │                     │                    │              │
  │                         │                     │                    │              │
  ├── WS /ws?sessionId=X&sinceSeq=847 ──────────> (LB routes to VM Y)
  │                                               │                    │              │
  │                                               ├── spawn ──────────>│              │
  │                                               │  (cold start ~1s)  │              │
  │                                               ├── session/load ──>│              │
  │                                               │                    ├── read ─────>│
  │                                               │                    │<── rows ─────┤
  │                                               │<── ACP session ready              │
  │                                               │                    │              │
  │<── WS open ────────────────────────────────── │                    │              │
  │                                               │                    │              │
  │── user sends prompt ─>│                       │                    │              │
  │                       (full live session now — frames stream via WS)              │
```

Cost: one DB read for hydration (via stateless HTTP), one VM allocation + agent cold-start (on WS open).

### Example 4: VM recycles mid-conversation

```
Before:  Browser ─WS─> VM A ─stdio─> agent A
  
  VM A recycles (preemption, deploy, OOM)
  
  browser's WS onclose fires with code 1006 (abnormal)
  agent A subprocess dies with VM A
  browser's pending RPC for in-flight prompt rejects

Browser                  Any HTTP             VM B              Agent subprocess   Postgres
  │                      replica              (new VM)          (fresh spawn)
  │── onclose 1006 ──────│                     │                    │              │
  │── reconnect          │                     │                    │              │
  │                      │                     │                    │              │
  ├── GET /history ─────>│────── reads ────────────────────────────────────────────>│
  │<── {snapshot, 912} ──│                     │                    │              │
  │                      │                     │                    │              │
  ├── WS /ws?sessionId=X&sinceSeq=912 ──────> (routed to VM B)
  │                                            │                    │              │
  │                                            ├── spawn ──────────>│              │
  │                                            ├── session/load ──>│              │
  │<── WS open, resumes streaming from 913 forward
```

**The in-flight prompt is lost** — that's the ACP-layer gap. But the UI recovery path is clean: HTTP hydrates, WS reconnects, agent loads from transcript, no warm handoff needed. The user sees "your last message didn't complete" and retries.

### Example 5: client-side transport helper shape

```ts
// HTTP helper — stateless, standard fetch wrapper
class SessionsApi {
  async list(): Promise<Session[]> {
    return (await fetch("/sessions", { credentials: "include" })).json();
  }
  async create(): Promise<{ sessionId: string }> {
    return (await fetch("/sessions", { method: "POST", credentials: "include" })).json();
  }
  async history(sessionId: string): Promise<Snapshot> {
    return (await fetch(`/sessions/${sessionId}/history`, { credentials: "include" })).json();
  }
}

// WS helper — live-session only, id-keyed pending map
class LiveSession {
  private ws: WebSocket | null = null;
  private pending = new Map<number, { resolve: (r: unknown) => void; reject: (e: Error) => void }>();

  async open(sessionId: string, sinceSeq: number): Promise<void> { /* ... */ }
  async prompt(text: string): Promise<{ stopReason: string }> { /* ... sends over WS, awaits by id ... */ }
  cancel(): void { /* notification — no id */ }
  onFrame(cb: (frame: unknown) => void): void { /* subscribes to live session/update frames */ }
}
```

The two helpers coexist. The first works from any page in the app (list view, settings, past-conversation browsing). The second is instantiated only when the user opens a live conversation.

## References

- `docs/plans/2026-04-22-001-feat-acp-ui-requirements-plan.md` — original HTTP + SSE PoC
- `docs/plans/2026-04-22-002-refactor-websocket-transport-plan.md` — pure WS port
- `docs/solutions/best-practices/http-sse-vs-websockets-acp-bridge-2026-04-22.md` — raw HTTP+SSE vs WS tradeoff analysis (prerequisite reading for this doc)
- `docs/solutions/integration-issues/origin-header-csrf-blocks-sse-eventsource-2026-04-22.md` — the EventSource Origin asymmetry that the hybrid's HTTP side must keep in mind if SSE is ever reintroduced
- [RFC 6455 — The WebSocket Protocol](https://datatracker.ietf.org/doc/html/rfc6455)
- [Agent Client Protocol v1](https://agentclientprotocol.com/) — `session/new`, `session/load` semantics
- [MDN — EventSource](https://developer.mozilla.org/en-US/docs/Web/API/EventSource) — reference for what `EventSource` auto-reconnect provides that hand-rolled WS reconnect must match
