---
title: Close the hydration race window between GET /history and SSE subscribe
priority: p2
status: ready
source: ce-review lfg-run (correctness-reviewer, 0.78)
plan: docs/plans/2026-04-22-001-feat-acp-ui-requirements-plan.md
component: acp-poc/bridge
created: 2026-04-22
---

# Close the hydration race window between GET /history and SSE subscribe

## Problem

In `acp-poc/bridge/src/index.ts`, hydration is a two-step client flow: `GET /sessions/:id/history` returns a snapshot, then `EventSource /events` subscribes. Frames arriving from opencode between those two calls land in `activeSession.history` (via `fanOut`) and are fanned out to the currently-registered SSE clients — which do not include the still-connecting reconnector. Those frames are therefore both (a) missing from the snapshot the client received and (b) missing from the SSE stream the client opens next. If a `tool_call_update` for a missed `tool_call` lands in that window, the reducer drops it at history.ts:313-316 (unknown `toolCallId`).

Reported by correctness-reviewer. Not fixed in the autofix pass because the fix changes endpoint semantics and has multiple reasonable shapes.

## Options considered

1. **Snapshot-on-subscribe**: move the snapshot computation into `start(controller)` of the SSE route, so the snapshot and the subscription happen atomically. Client would receive the snapshot as the first SSE frame (e.g., `method: "bridge/hydrate"`) and stop calling `/history` separately. Simpler state; changes the public surface.
2. **Snapshot-seq replay**: tag each frame the reducer appends with a monotonic sequence number. Snapshot carries the current seq. On SSE subscribe, include an optional `?sinceSeq=` query; the bridge replays buffered frames between `sinceSeq` and `currentSeq` before entering live mode. Preserves REST-is-truth; requires an in-memory ring buffer.
3. **Do nothing**: document the window, accept the rare-miss rate given single-client PoC use. Corresponds to the `origin-doc` guidance that REST hydration is a deliberate design choice.

## Recommended approach

Option 2 (snapshot-seq replay). Keeps REST hydration for cacheable one-shot reads, adds a small buffer for the reconnect gap. Bound the buffer at ~200 frames (README appendix reports ~60 frames per turn).

## Acceptance criteria

- A client that POSTs `/rpc session/new`, waits 1s, GETs `/history`, then subscribes to `/events?sessionId=X&sinceSeq=N` receives any frames the bridge fanned out in that gap before entering live mode.
- History test: reducer rejects a `tool_call_update` for a toolCallId whose `tool_call` was in the replay (this is already covered; spot-check on the integration).
- Single-client happy path unchanged: no `sinceSeq` → no replay, no regression vs. today.
- README's reconnect section updated with the replay semantics.

## References

- `acp-poc/bridge/src/index.ts:304-313` (fanOut site)
- `acp-poc/bridge/src/index.ts:356-437` (SSE start handler)
- `acp-poc/bridge/src/history.ts:313-316` (unknown-toolCallId drop)
- `.context/compound-engineering/ce-review/lfg-run/correctness-reviewer.json` (full finding detail)
