---
title: "How OpenCode Fills the ACP UI-State Gaps (and Where It Diverges)"
type: research
status: draft
date: 2026-04-21
origin: docs/plans/2026-04-20-005-app-builder-agent-http-sse-spec.md
related:
  - docs/plans/2026-04-21-006-app-builder-agent-inprocess-http-spec.md
  - docs/solutions/developer-experience/app-builder-agent-protocol-decision.md
---

# How OpenCode Fills the ACP UI-State Gaps (and Where It Diverges)

Follow-up to the state-machine comparison of our App Builder chat UI against ACP. That comparison found ~15% of UI-driving states/actions have no direct ACP method or variant. OpenCode is the closest-shape prior art: it ships both (a) its own HTTP + SSE API that drives its TUI and web clients, and (b) a native ACP adapter on the same core. Looking at how OpenCode handles each gap tells us what the adapter pattern actually costs and where OpenCode itself had to extend or drop ACP semantics.

TL;DR: **Every gap we identified is also a gap for OpenCode's ACP bridge.** OpenCode fills each gap on its native wire, then its ACP adapter either (a) extends ACP with a non-spec field (`status: "failed"`), (b) drops the event on the floor (revert, session error), or (c) reconstructs the concept from an unrelated ACP primitive (plan from `todowrite` tool output). This is strong evidence that keeping our wire ACP-shaped while extending it in clearly-namespaced ways is the realistic path — ACP v1 is under-specified for a real chat UI, and the leading ACP implementer is already papering over the same holes.

## How to read the table

- **UI requirement** — the state, event, or action the App Builder UI needs (from the earlier state-machine analysis).
- **OpenCode native (HTTP + SSE)** — what OpenCode's own server emits or accepts. File paths are under `packages/opencode/src/` in [sst/opencode](https://github.com/sst/opencode).
- **ACP spec** — whether ACP v1 defines a method/variant for this.
- **OpenCode's ACP adapter** — what `packages/opencode/src/acp/agent.ts` actually does when bridging. "Dropped" means the event is not forwarded; "Extended" means a non-spec field is emitted; "Mapped" means translated to a valid ACP call.
- **Our take** — what the App Builder adapter should do, and whether we follow OpenCode's choice.

## Coverage table

| UI requirement | OpenCode native (HTTP + SSE) | ACP spec | OpenCode's ACP adapter | Our take |
|---|---|---|---|---|
| **Agent exited / crashed banner** | `session.error` bus event (`sessionID` + error) published by `session/processor.ts`; also `session.status: { type: "idle" }` emitted on halt. Forwarded verbatim over SSE via `server/routes/instance/event.ts`. Terminal disposal additionally pushes `global.disposed`. | No event. ACP assumes the agent is reachable for RPC. | **Dropped.** Adapter does not forward `session.error`. ACP clients see silence. | Follow OpenCode's native pattern: emit an out-of-band `agent.exited` frame on SSE (or rely on `session.status: { type: "error" }`). Treat this as explicitly ours, not ACP — plan 006 should document it. |
| **Message edit / revert / truncate** | `POST /:sessionID/revert` with `{ messageID, partID? }`. Server emits `MessageV2.Event.Removed` (per message) + `MessageV2.Event.PartRemoved` (per part) + `Session.Event.Diff`. All forwarded over SSE. | No method, no event. | **Dropped.** Adapter handles neither `Removed` nor `PartRemoved`. ACP clients diverge silently after a revert. | Ship `POST /sessions/:id/revert` + `message.removed` / `part.removed` SSE events as a namespaced extension (e.g., `sessionUpdate: "x_part_removed"`). Forward-compat: ACP v1 says unknown `sessionUpdate` variants MUST be tolerated. |
| **Diff / patch rendering** | Dedicated `Part` variants in the 12-variant `Part` union: `SnapshotPart` (serialized project state) and `PatchPart` (file hashes + paths). Delivered via `MessageV2.Event.PartUpdated`. | No dedicated type. | **Mapped, lossy.** For `edit`/`patch`/`write` tools reaching `ToolStateCompleted`, the adapter stuffs a diff block into ACP `tool_call_update.content[]` on a `"completed"` frame. No standalone diff event. | Follow the adapter's approach: nest diffs inside `tool_call_update.content[]` as `{ type: "text", text: <unified diff> }`. Keep our UI `patch` part type but build it from the tool-call stream, not a top-level variant. |
| **Tool-call `error` terminal state** | `ToolPart.state` discriminator has four values: `ToolStatePending`, `ToolStateRunning`, `ToolStateCompleted`, `ToolStateError` (`message-v2.ts`). Native wire is four-state. | Three states: `in_progress | completed | cancelled`. No `failed` or `error`. | **Extended.** Adapter emits `tool_call_update { status: "failed" }` — **non-spec**. Strict ACP clients should ignore or reject. | Follow OpenCode: emit `status: "failed"` as a documented extension. Cheap, obvious, and matches the leading ACP implementer's own divergence. Flag it in spec as `ext:` or similar so future real-ACP-HTTP migration is explicit. |
| **Pending confirmation after reconnect** | Permissions stored **in-memory only** in `Map<PermissionID, PendingEntry>` (`permission/index.ts`). Not persisted. SSE does not replay. Clients poll `GET /question` on connect to retrieve pending `Question.Request` objects, then reply via `POST /question/:requestID/reply` or `/reject`. | `session/request_permission` is defined, but spec is silent on reconnect replay. | **Inherits the polling gap.** ACP adapter does not re-issue pending `session/request_permission` on new stream. | Either (a) persist pending permissions and re-issue `session/request_permission` on `/events` connect keyed by the same `id`, or (b) adopt OpenCode's `GET /pending_permissions` endpoint. Option (a) is more ACP-native and the spec says clients should reply by `id`. Document whichever we pick. |
| **Thinking vs acting distinction** | No dedicated event. Streams `reasoning-start` → `reasoning-delta` (`MessageV2.Event.PartDelta` with `field: "text"` on a `ReasoningPart`) → `reasoning-end`, then `tool-input-start` / `tool-call`. UI derives "thinking" from ReasoningPart activity with no concurrent running ToolPart. | No boolean. ACP has `thought_message_chunk` but no phase flag. | **Mapped.** `reasoning` deltas → `agent_thought_chunk`. Text deltas → `agent_message_chunk`. Phase is not a first-class concept. | Client-side derivation. Our `PromptInput.StatusIndicator` already does this — compute `thinking` when only reasoning/text is streaming and `acting` once any `tool_call_update.status === "in_progress"` is live. Document in the adapter. |
| **Plan event with title, per-step streaming, per-step error** | **No native `PlanPart`** in the 12-variant union. OpenCode's "Plan" mode is a permission-restricted agent, not a distinct event. | `sessionUpdate: "plan"` with `entries[]` (status: pending/in_progress/completed). No title, no error, no streaming. | **Reconstructed.** Adapter listens for `todowrite` tool output, Zod-validates the payload, and maps todo items to ACP `plan.entries`. | Either (a) adopt OpenCode's `todowrite`-as-plan convention (adapter maps a tool output to ACP `plan` updates) — keeps us close to ACP — or (b) emit a first-class plan update and accept it as an extension. Our UI already has `title`, `isStreaming`, and per-step `error`, so (b) gives fewer lossy bridges. Pick (b) with a `sessionUpdate: "plan"` frame carrying extra fields; ACP tolerance rule means third-party ACP clients just ignore the extras. |
| **Streaming deltas: append vs replace** | Pure-delta. `MessageV2.Event.PartDelta` carries `{ sessionID, messageID, partID, field, delta }` where `delta` is an **incremental string append**. Full-state snapshots come via `MessageV2.Event.PartUpdated` carrying the whole `Part`. | ACP schema is silent on append-vs-replace for chunks; implementations vary. | **Mapped.** Adapter emits ACP `agent_message_chunk` with each delta. | Follow pure-delta. Matches OpenCode, matches our frontend plan (`delta?: string` field), avoids O(n) re-rendering in `GenAIMarkdownRenderer` on long turns. Revisit per plan 006 §"Streaming markdown on the frontend". |
| **Part IDs for reconnect upsert** | Every `Part` carries stable `id` (ULID), `messageID`, `sessionID`. `PartDelta` events reference `partID`. | Schema does not mandate IDs on content chunks. | **Extended, consistent.** Adapter preserves OpenCode's `partID` across ACP frames. | Same as plan 005/006 already prescribe. Server-assigned, ULID-shaped, surfaced as `params.update.id`. This is the single most load-bearing piece of "ACP + extension" we do. |
| **Session hydration on reconnect** | `GET /:sessionID/messages` returns full message+part history. SSE has no replay. Client upserts by `partID`, prunes local parts missing from refreshed history. | Spec offers `session/load` (replays history as `session/update` frames over the stream) but leaves REST out of scope. | **N/A** — adapter doesn't touch REST. | Our REST-is-truth model matches OpenCode exactly. Prefer REST hydration over `session/load` replay for load performance (one JSON blob beats N stream frames). |
| **Cancel running turn** | `POST /:sessionID/abort` + `session.idle` event once the abort lands. | `session/cancel` notification → open `session/prompt` returns `stopReason: "cancelled"`. | **Mapped cleanly.** 1:1. | Use ACP's `session/cancel` as drafted. No extension needed. |
| **Long turns / HTTP timeout** | `POST /session/:id/prompt_async` returns 204 immediately; turn-complete arrives on SSE. See OpenCode issue #22925 for the "no message ID returned" trap. | `session/prompt` blocks until `stopReason`. No async variant in spec. | **N/A** — adapter uses blocking. | Plan 006 already flags this. Ship blocking for v1, add `session/prompt_async` as an extension later if timeouts bite. |
| **Agent-initiated `fs/*` and `terminal/*` RPCs** | N/A — OpenCode agent runs in-process and does its own filesystem/shell syscalls. | Part of ACP. `fs/read_text_file`, `fs/write_text_file`, `terminal/*`. | **Not exposed by adapter to ACP clients** (agent does its own syscalls; no outbound RPC). | Same in our in-process design (plan 006). These ACP surfaces stay dead-letter; advertise `clientCapabilities: { fs: false, terminal: false }` and never receive them. |

## What this tells us

1. **ACP v1 is an 80% protocol.** OpenCode — the reference implementer — extends it (`status: "failed"`), drops events on the floor (revert, session error), or reconstructs concepts from unrelated primitives (plan from `todowrite`). Our adapter will do the same, and that is not a warning sign; it is the state of the ecosystem.

2. **The extensions we need are the same extensions OpenCode already ships.** `status: "failed"` tool calls, `part.removed` events, pending-permission replay, pure-delta streaming, stable `partID`s — every one of these is in OpenCode's native wire but unsupported by the ACP spec. Writing them the same way OpenCode writes them gives us the best chance that if ACP v2 adopts any of these, we get compatibility for free.

3. **Three events are cleanly first-class in ACP and match our UI without any gymnastics:** `agent_message_chunk`, `tool_call` / `tool_call_update` (pending/running/completed paths), `session/request_permission`. Those are ~60% of the chat wire by volume and ~100% of the pieces that benefit from interop. The other 40% is where OpenCode picks pragmatic extensions, and we should too.

4. **ACP's own `session/load`-as-replay is probably the wrong hydration path for a browser.** OpenCode uses REST hydration for the same reason we should: one JSON response is cheaper and easier to race-check than N streamed `session/update` frames.

## Recommended adapter rules (distilled)

These are the concrete translations our `AppBuilderAgentAdapter` needs, anchored to the patterns above. Each one is either ACP-native or matches OpenCode's documented extension.

| Rule | Source |
|---|---|
| `tool_call_update.status: "failed"` on tool error | OpenCode extension, adopt as-is |
| `sessionUpdate: "x_part_removed"` for revert | Our extension, shape mirrors OpenCode's `MessageV2.Event.PartRemoved` |
| `sessionUpdate: "plan"` with `title`, `isStreaming`, per-step `error` | Extension-on-ACP; third-party ACP clients tolerate extra fields |
| Diff content nested in `tool_call_update.content[]` | OpenCode adapter pattern |
| Re-issue pending `session/request_permission` on SSE reconnect, keyed by original `id` | Plug the gap OpenCode left open |
| Pure-delta text streaming, upsert by server-assigned `id` | Matches OpenCode; matches our frontend plan |
| SSE-disconnect + container-health signal → UI `exited` state; not an ACP event | Matches OpenCode drop behavior; we surface out-of-band |
| `thinking` vs `acting` derived client-side from presence of reasoning stream and live tool-call state | Matches OpenCode's implicit model |

## References

- [sst/opencode — message-v2.ts](https://github.com/sst/opencode/blob/dev/packages/opencode/src/session/message-v2.ts) — the 12-variant `Part` union, including `ToolStateError` and `PatchPart`.
- [sst/opencode — acp/agent.ts](https://github.com/sst/opencode/blob/dev/packages/opencode/src/acp/agent.ts) — the ACP adapter; where each bridge rule lives.
- [sst/opencode — session/processor.ts](https://github.com/sst/opencode/blob/dev/packages/opencode/src/session/processor.ts) — `session.error` / `session.idle` publication.
- [sst/opencode — session/revert.ts](https://github.com/sst/opencode/blob/dev/packages/opencode/src/session/revert.ts) — revert endpoint and events.
- [sst/opencode — permission/index.ts](https://github.com/sst/opencode/blob/dev/packages/opencode/src/permission/index.ts) — in-memory pending-permission storage.
- [sst/opencode — routes/instance/event.ts](https://github.com/sst/opencode/blob/dev/packages/opencode/src/server/routes/instance/event.ts) — SSE fan-out.
- [sst/opencode — routes/instance/question.ts](https://github.com/sst/opencode/blob/dev/packages/opencode/src/server/routes/instance/question.ts) — `GET /question` polling endpoint for pending permissions.
- [Agent Client Protocol spec](https://agentclientprotocol.com/) — v1, stdio transport stable, HTTP draft.
- Internal: `docs/plans/2026-04-20-005-app-builder-agent-http-sse-spec.md`, `docs/plans/2026-04-21-006-app-builder-agent-inprocess-http-spec.md`, `docs/solutions/developer-experience/app-builder-agent-protocol-decision.md`.
