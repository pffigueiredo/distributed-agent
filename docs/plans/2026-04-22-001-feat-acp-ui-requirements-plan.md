---
title: "feat: Build ACP UI requirements to prove ACP + documented extensions are sufficient for a chat UI"
type: feat
status: completed
date: 2026-04-22
origin: acp-poc/docs/ui-requirements.md
---

# feat: Build ACP UI requirements to prove ACP + documented extensions are sufficient for a chat UI

## Overview

Implement each of the 13 UI requirements enumerated in `acp-poc/docs/ui-requirements.md` on top of the existing ACP stdio PoC (`acp-poc/bridge/` + `acp-poc/web/index.html`) so that, at the end, a human running the PoC against a live `opencode acp` subprocess can exercise every row of the coverage table and see the UI react correctly. The goal of the exercise is research, not production: we want a working, end-to-end demonstration that answers "is a real chat UI possible over ACP v1 + the narrow extensions OpenCode already ships?" The deliverable is a self-contained PoC whose behavior maps 1:1 to the "Our take" column of the origin doc.

Two requirements (revert, plan-with-extensions) are known-dropped by OpenCode's ACP adapter. For those rows, the bridge synthesizes the extension frames from its own accumulated wire log so the UI contract can be exercised without modifying opencode itself. The synthesis happens only on explicit bridge-side actions (a `POST /sessions/:id/revert` call, a toggle to fan out `todowrite` tool output as `sessionUpdate: "plan"`). Everything else rides real ACP notifications from the subprocess.

## Problem Frame

`acp-poc/README.md` established that stdio-mode ACP is transport-viable: cold start, crash detection, cancellation, debuggability, and id-correlation all score green or yellow. The next open question — and the one the ui-requirements research doc starts answering — is whether the *product surface* a real chat UI needs can be expressed over ACP v1. The research doc's answer is "yes, if you adopt the same narrow extensions OpenCode already ships." This plan operationalizes that answer by turning the recommendation column of the table into running code.

The current PoC UI (`acp-poc/web/index.html`) satisfies roughly 4 of the 13 rows: text streaming, a pending/running/completed tool pill, permission prompts, and cancel. It does not yet satisfy: reconnect hydration, revert, plan, diff rendering, tool-call error terminal state, thinking-vs-acting distinction, reconnect-replay of pending permissions, a persistent agent-exited banner, or explicit non-advertisement of `fs`/`terminal` capabilities.

## Requirements Trace

Each requirement maps to one row of the ui-requirements.md coverage table (row numbers are the order they appear there, top to bottom):

- R1. **Agent exited / crashed banner** — on `bridge/agent_died` (or SSE disconnect), show a persistent banner with a reload action; disable send/cancel (origin-doc row 1)
- R2. **Message edit / revert / truncate** — `POST /sessions/:id/revert` + `sessionUpdate: "x_part_removed"` frames the UI consumes to prune parts (origin-doc row 2)
- R3. **Diff / patch rendering** — when `tool_call_update.content[]` contains a unified-diff text block, render it monospace with additive/subtractive line tinting (origin-doc row 3)
- R4. **Tool-call `error` terminal state** — render `tool_call_update.status === "failed"` as an error pill, preserving any `content[]` error message (origin-doc row 4)
- R5. **Pending confirmation after reconnect** — bridge persists pending `session/request_permission` in-memory by `id`; re-emits them on a new SSE connection (origin-doc row 5)
- R6. **Thinking vs acting distinction** — client-side derivation: `thinking` when only `agent_thought_chunk` or `agent_message_chunk` deltas are live and no tool call is in progress; `acting` once any tool call is `in_progress` (origin-doc row 6)
- R7. **Plan event with title, per-step streaming, per-step error** — render `sessionUpdate: "plan"` frames; tolerate and display the extension fields `title`, `isStreaming`, per-step `error`; for PoC, bridge translates opencode `todowrite` tool output into `plan` frames (origin-doc row 7)
- R8. **Streaming deltas: append vs replace** — pure-delta model: `agent_message_chunk` / `agent_thought_chunk` append to the current streaming part; upsert by part `id` (origin-doc row 8)
- R9. **Part IDs for reconnect upsert** — every UI part holds an `id`; deltas replace or append in place by `id`; `tool_call_update` finds its pill by `toolCallId` (origin-doc row 9)
- R10. **Session hydration on reconnect** — `GET /sessions/:id/history` returns an accumulated JSON snapshot (parts, tool calls, plan, pending permissions); browser hydrates before opening SSE (origin-doc row 10)
- R11. **Cancel running turn** — ACP `session/cancel`; already wired; verify end-to-end with R4 and R6 in play (origin-doc row 11)
- R12. **Long turns / HTTP timeout** — ship blocking `session/prompt` for v1; document `session/prompt_async` as a deferred extension (origin-doc row 12)
- R13. **Agent-initiated `fs/*` and `terminal/*` RPCs** — advertise `clientCapabilities: { fs: false, terminal: false }` on `initialize`; explicitly refuse any such inbound RPC with a JSON-RPC `-32601` error (origin-doc row 13)

## Scope Boundaries

- This PoC continues to run single-session, single-subprocess. No session pool, no per-session isolation changes.
- No persistence across bridge restarts. The hydration endpoint replays the in-process memory; restarting the bridge drops all history. Durability is out of scope and is tracked as a separate future plan.
- No CSS framework, no build step, no bundler. `acp-poc/web/index.html` stays a single HTML file with a single `<script>`. Structure improves, tooling does not.
- No changes to `acp-poc/bridge/src/acp-stdio.ts` line-buffering, spawn logic, or death detection. That module is intentionally stable; this plan treats it as a dependency.
- Not adding any feature-flag or toggle framework; the plan-from-`todowrite` mapping is always on because the origin doc explicitly recommends it.

### Deferred to Separate Tasks

- **`session/prompt_async` extension** (R12): documented but not implemented in this plan. Listed in origin-doc row 12 as a future extension to add "if timeouts bite." Parks here; separate plan when the blocking variant causes user-visible problems.
- **Persistent history across bridge restarts**: the memory-backed hydration in R10 is sufficient for the research question. Disk or SQLite persistence is a separate plan if/when the PoC gets a longer operational life.
- **Real-opencode-driven revert**: R2 synthesizes revert in the bridge because opencode's ACP adapter drops `MessageV2.Event.PartRemoved`. Full pass-through revert requires either an opencode fork or waiting for ACP v2 to standardize the event. Noted in risks; not solved here.

## Context & Research

### Relevant Code and Patterns

- `acp-poc/bridge/src/index.ts` — Hono app; single-session state in `activeSession`; `/rpc`, `/events`, `/` handlers. The SSE fan-out loop on `activeSession.sseClients` is where new notification types will be injected.
- `acp-poc/bridge/src/acp-stdio.ts` — JSON-RPC stdio wrapper. `onNotification` and `onAgentRequest` callbacks are the hooks already used to push frames onto SSE; the plan reuses them without modification.
- `acp-poc/web/index.html` — single-file UI. The `handleSessionUpdate` switch statement is where new `sessionUpdate` kinds get dispatched; the `toolDivs` Map shows the intended "upsert by id" pattern already in place for tool-call pills, which the plan generalizes to all part types.
- `acp-poc/README.md` viability table and the appendix `ACP-literacy notes` — concrete list of observed `session/update` variants in a real turn (`user_message_chunk`, `agent_thought_chunk`, `agent_message_chunk`, `tool_call`, `tool_call_update`, `usage_update`, `available_commands_update`). The plan adds `plan` and `x_part_removed` to this set.
- `acp-poc/bridge/src/acp-stdio.ts`'s `SECRET_KEY_PATTERN` — origin-doc pre-production TODO #3 flags that this pattern also redacts `totalTokens` / `inputTokens` / etc. Not fixed in this plan (out of scope — this plan is UI-side), but worth knowing the wire log shows `[redacted]` for usage counters today.

### Institutional Learnings

- `docs/solutions/integration-issues/origin-header-csrf-blocks-sse-eventsource-2026-04-22.md` — Origin middleware must split POST (strict) from GET (lenient-on-absent). New routes added in this plan (`/sessions/:id/revert`, `/sessions/:id/history`) must follow the same split. Specifically: `POST /sessions/:id/revert` requires present+matching Origin; `GET /sessions/:id/history` allows absent Origin (same-origin) but rejects mismatched.
- `docs/solutions/best-practices/headless-probe-vs-browser-parity-2026-04-22.md` — Any headless probe added to exercise the new requirements must mirror the browser's header shape for each request type (EventSource: no Origin; POST: Origin present). The plan adds a probe for revert and hydration; those probes must follow this rule.

### External References

- `acp-poc/docs/ui-requirements.md` — the source of truth. Every implementation unit below references the row(s) of its coverage table that it satisfies.
- Agent Client Protocol spec, v1 — referenced for the canonical shape of `session/update` frames, `session/request_permission`, `session/cancel`. Extensions (`status: "failed"`, `x_part_removed`, extra fields on `plan`) are explicitly non-spec and the origin doc documents them as such.

## Key Technical Decisions

- **Bridge holds authoritative history.** Every notification the bridge receives from opencode is appended to an in-memory per-session history buffer before being fanned out to SSE clients. `GET /sessions/:id/history` serializes that buffer. This lets reconnect (R10), pending-permission replay (R5), and revert synthesis (R2) all read from one source of truth. *Rationale:* building these features around a shared append-only log is simpler than building three separate replay mechanisms, and it mirrors OpenCode's REST-is-truth model called out in origin-doc §"What this tells us" bullet 4.
- **Extensions are prefixed `x_`.** The origin doc recommends `sessionUpdate: "x_part_removed"` so third-party ACP clients can ignore unknown variants per the spec's forward-compatibility rule. This plan extends that convention to any other extension frame the bridge synthesizes (none needed today beyond `x_part_removed`). `status: "failed"` on `tool_call_update` follows OpenCode's convention and is *not* renamed — it stays as `failed` because the origin doc's Row 4 explicitly says "follow OpenCode: emit `status: \"failed\"` as a documented extension."
- **Plan synthesis from `todowrite` is eager, not opt-in.** When the bridge sees a `tool_call_update` with `completed` status and the tool name matches `todowrite`, the bridge parses `rawOutput` and emits a `sessionUpdate: "plan"` frame with `entries`, `title` (derived from the tool's rationale field if present), and `isStreaming: false`. *Rationale:* origin-doc Row 7 (b) recommends first-class plan emission; feature-flagging it would add configuration surface for no research value.
- **Revert is bridge-synthesized, client-initiated.** The browser has an "edit this message" affordance on each user message; clicking it calls `POST /sessions/:id/revert` with the target `messageId` (actually our `partId`). The bridge walks its history from that part forward, emits a `sessionUpdate: "x_part_removed"` frame for each affected part (newest first), and prunes its own history. It does *not* tell opencode; opencode's transcript diverges. This is a known limitation documented in the UI. *Rationale:* Row 2's "Our take" accepts this divergence for the extension approach; full fidelity requires ACP v2 or an opencode fork, both out of scope.
- **Hydration is a snapshot, not a replay.** `GET /sessions/:id/history` returns `{ parts: [...], toolCalls: [...], plan: {...}, pendingPermissions: [...] }` — an already-reduced state, not a list of frames to replay. *Rationale:* one JSON response is cheaper than N streamed frames, and the browser's reducer code handles the snapshot directly instead of running the reducer twice (once server-side pre-reduced, once client-side). Origin-doc §"What this tells us" bullet 4 calls this out explicitly.
- **Thinking vs acting is client-derived.** No new wire fields. The UI tracks `isThinking` and `isActing` booleans computed from `activeToolCalls.size > 0` (acting) vs. "reasoning/message deltas are the only live thing" (thinking). *Rationale:* origin-doc Row 6 explicitly calls for client-side derivation so no adapter changes are required.
- **`clientCapabilities: { fs: false, terminal: false }`** — already implicit (the current UI doesn't handle these). Make it explicit in the `initialize` call and add a hard reject for any inbound `fs/*` or `terminal/*` method with JSON-RPC `-32601`. *Rationale:* origin-doc Row 13 says these surfaces should "stay dead-letter"; explicit refusal makes that contractual.

## Open Questions

### Resolved During Planning

- *Do we need a new SSE stream for the history snapshot?* No. Hydration is a single `GET /sessions/:id/history` JSON response; the existing `/events` stream carries all post-hydration frames. Origin-doc §bullet 4 supports this choice.
- *Should revert notify opencode?* No. Opencode's ACP adapter drops the events anyway; the bridge's local history is the authoritative UI state. A future pass can pursue a real revert round-trip if/when opencode exposes it.
- *What if `todowrite` is absent from a given opencode config?* Plan frames simply never appear. Non-blocking; the UI tolerates their absence (empty plan panel).
- *Should we backport the pre-production-TODO fix for `totalTokens` redaction while we're in the code?* No — out of scope for a UI-focused plan. Flag in a follow-up.

### Deferred to Implementation

- Exact CSS for the plan panel, diff renderer, and exited banner — cosmetic, settle at implementation time.
- Whether `x_part_removed` should carry the list of removed `partId`s or be emitted one per part. Leaning one-per-part to mirror OpenCode's `MessageV2.Event.PartRemoved`, but will confirm when wiring the reducer.
- Whether the hydration endpoint should also include the most-recent `usage_update` snapshot — not required for the 13 rows but useful UX. Decide after Unit 7 ships.

## High-Level Technical Design

> *This illustrates the intended approach and is directional guidance for review, not implementation specification. The implementing agent should treat it as context, not code to reproduce.*

### Bridge state shape (post-refactor)

```
activeSession = {
  id,
  turnInFlight,
  sseClients: Set<SseClient>,
  newResponse,
  // NEW:
  history: {
    parts: Map<partId, Part>,          // agent_message_chunk / agent_thought_chunk accumulated text, keyed by part id
    toolCalls: Map<toolCallId, Call>,  // tool_call + tool_call_update terminal state
    plan: Plan | null,                 // last plan snapshot
    pendingPermissions: Map<id, PermissionRequest>,
    removedPartIds: Set<partId>,       // parts dropped by revert; SSE hydration and snapshot skip these
  },
}
```

Every frame the bridge fans out to SSE clients is also recorded into `history` by a single reducer before the `for (const c of sseClients) c.write(frame)` loop runs. Revert mutates `history` and then emits `x_part_removed` frames to all SSE clients.

### Browser state shape (post-refactor)

```
state = {
  sessionId,
  parts: Map<partId, Part>,
  toolCalls: Map<toolCallId, Call>,
  plan: Plan | null,
  pendingPermissions: Map<id, PermissionRequest>,
  agentExited: boolean,
  isThinking: boolean,     // derived
  isActing: boolean,       // derived
}
```

The render path is: on every state change, re-render the subset of the DOM whose key changed. A tiny manual diff keeps this lightweight — no framework.

### Revert flow

```
User clicks "Edit" on message M
  → browser POST /sessions/:id/revert { partId: M.id }
    → bridge walks history from M forward in insertion order
    → for each affected partId P: bridge emits { method: "session/update", params: { sessionId, update: { sessionUpdate: "x_part_removed", partId: P }}} on SSE
    → bridge removes P from history.parts (and any toolCalls whose parent message was M)
    → bridge returns 200 with { removed: [...] } to the POST
    → browser on `x_part_removed`: remove part P from state.parts, prune any dependent toolCalls; re-render
```

### Reconnect flow

```
Page load
  → POST /rpc initialize (unchanged)
  → POST /rpc session/new (idempotent, unchanged)
  → NEW: GET /sessions/:id/history → snapshot
  → browser seeds state from snapshot, renders initial UI
  → EventSource /events → receives post-snapshot frames
  → bridge on new SSE client: re-emits each PermissionRequest in pendingPermissions keyed by original id
```

The reducer is the same code path whether a frame comes from the snapshot or the SSE stream; hydration is just "run the reducer over the snapshot once at startup."

## Implementation Units

- [ ] **Unit 1: Bridge history buffer and reducer**

**Goal:** Introduce an in-memory per-session history in the bridge that every outbound SSE frame is recorded into before fan-out. This is the load-bearing primitive for Units 2, 5, 6, 7, and 8.

**Requirements:** R5, R9, R10

**Dependencies:** None.

**Files:**
- Modify: `acp-poc/bridge/src/index.ts`
- Create: `acp-poc/bridge/src/history.ts`
- Test: `acp-poc/bridge/src/history.test.ts`

**Approach:**
- New module `history.ts` exports a `SessionHistory` class with `append(frame)`, `snapshot()`, `removeFromPart(partId)`, `addPendingPermission(id, req)`, `resolvePermission(id)`. Internally keyed maps described in the High-Level Technical Design.
- The reducer in `append(frame)` switches on the notification shape: text deltas update a part's accumulated text; `tool_call` inserts a call; `tool_call_update` merges status + content + rawOutput onto the existing call; `plan` replaces the plan snapshot; agent-initiated `session/request_permission` adds to pendingPermissions; any reply to a pending permission removes it.
- `index.ts` wires a `new SessionHistory()` into `activeSession`. The `onNotification` and `onAgentRequest` handlers call `activeSession.history.append(frame)` *before* the fan-out loop. This keeps the "fan out + record" invariant in one place.

**Patterns to follow:**
- The existing `activeSession` state in `acp-poc/bridge/src/index.ts` (single mutable object, no reactive framework) — history hangs off it.
- Map-of-Map upsert pattern already used by `toolDivs` in the browser.

**Test scenarios:**
- Happy path: feeding a sequence `[tool_call(id=t1, pending), tool_call_update(t1, in_progress), tool_call_update(t1, completed)]` through `append` leaves `history.toolCalls.get("t1").status === "completed"`.
- Happy path: two `agent_message_chunk` deltas for the same `partId` accumulate into one text string in `history.parts`.
- Edge case: `tool_call_update` for an unknown `toolCallId` is dropped silently (log at debug level) and does not crash.
- Edge case: `snapshot()` returns a deep-copy or at least structurally-fresh object so callers can't mutate internal state.
- Error path: `removeFromPart("nonexistent")` returns `[]` (no parts removed) without throwing.
- Integration: a full 7-call opencode turn (as documented in README.md's appendix) replayed through `append` results in a snapshot whose `toolCalls` size equals 7 and whose `parts` size equals the expected count from the observed turn.

**Verification:**
- All test scenarios pass.
- `node --test acp-poc/bridge/src/history.test.ts` exits 0.
- Manual: running the PoC end-to-end, `curl http://127.0.0.1:3001/sessions/<id>/history | jq` (after implementing Unit 7) returns a plausibly-shaped object during and after a turn.

- [ ] **Unit 2: Client-side part-keyed state and pure-delta rendering**

**Goal:** Replace the browser's flat `logEl.appendChild` loop with a part-keyed state Map + render pass, so future requirements can upsert/remove parts by id. Implements R8's pure-delta contract and R9's upsert-by-id contract.

**Requirements:** R8, R9

**Dependencies:** None. This is a pure front-end refactor.

**Files:**
- Modify: `acp-poc/web/index.html`

**Approach:**
- Introduce a `state` object with `parts: Map<id, {kind, text, ...}>`, `toolCalls: Map<id, Call>`, and `order: string[]` (insertion-order list of part ids and tool-call ids for render).
- `handleSessionUpdate` dispatches into a reducer that updates `state`; after each reducer call, a `render()` pass walks `state.order` and ensures the corresponding DOM node exists and reflects the current state. Use `partId`-attributed `<div data-part-id=...>` nodes to enable in-place updates.
- `agent_message_chunk` and `agent_thought_chunk` deltas are accumulated onto `state.parts.get(partId).text`; a missing `partId` falls back to a synthetic id derived from a monotonic counter (so current opencode emissions, which may omit `partId`, still render correctly).

**Patterns to follow:**
- The `toolDivs` Map pattern already in `index.html` generalizes to the new `state.parts` / `state.toolCalls` Maps.

**Test scenarios:**
- Happy path (manual, DOM): three `agent_message_chunk` frames for the same synthetic part id concatenate in one `<div>` with no flicker.
- Happy path (manual): a `tool_call` followed by two `tool_call_update` frames for the same `toolCallId` updates a single pill in place, not three stacked pills.
- Edge case: frames with no `partId` and no `toolCallId` fall through to a "meta" line and do not crash the reducer.
- Edge case: repeated identical frames (same id, same content) are idempotent and don't duplicate the DOM node.
- Integration: against a live opencode turn, the order of rendered blocks matches the order of frames observed in `bridge.log`.

**Verification:**
- Manual: run the PoC, send a prompt, confirm the UI no longer shows cumulative append (old behavior effectively already appended but without id keying).
- Manual: open DevTools, confirm each rendered message div carries `data-part-id` or `data-tool-call-id`.

- [ ] **Unit 3: Tool-call `failed` terminal state and error rendering**

**Goal:** Render `tool_call_update.status === "failed"` as a distinct error pill. Satisfies R4.

**Requirements:** R4

**Dependencies:** Unit 2 (needs the state-driven tool-call rendering).

**Files:**
- Modify: `acp-poc/web/index.html`

**Approach:**
- Extend the tool-call reducer: when a `tool_call_update` arrives with `status: "failed"`, set `state.toolCalls.get(id).status = "failed"` and record any text chunks from `content[]` as `state.toolCalls.get(id).error`.
- Render: a `failed` pill gets the `.err` CSS class (already defined), displays the tool title and the captured error text.

**Patterns to follow:**
- Existing tool-pill rendering code in `index.html`.
- Origin-doc Row 4 explicitly says to adopt OpenCode's `status: "failed"` without renaming.

**Test scenarios:**
- Happy path: `tool_call(t1, pending)` → `tool_call_update(t1, running)` → `tool_call_update(t1, failed, content: [{ type: "text", text: "file not found" }])` renders a red pill containing "file not found".
- Edge case: `failed` status with no `content[]` still renders a red pill with a generic "(failed)" label, not a blank div.
- Edge case: a `failed` update followed by a late `completed` update (unlikely but defensive) keeps the UI in `failed` state — terminal means terminal.
- Error path: a `failed` update for an unknown `toolCallId` is ignored silently.

**Verification:**
- Manual: using opencode, trigger a tool that will fail (e.g., reading a missing file with `read` tool); confirm a red pill appears with the error text.

- [ ] **Unit 4: Thinking vs acting status indicator**

**Goal:** Add a small status strip to the prompt row that reads `thinking…`, `acting…`, or is empty. Purely derived from existing state. Satisfies R6.

**Requirements:** R6

**Dependencies:** Unit 2 (needs part/tool state), Unit 3 (failed state must not count as "acting").

**Files:**
- Modify: `acp-poc/web/index.html`

**Approach:**
- Derive two booleans on each render pass:
  - `isActing = [...state.toolCalls.values()].some(c => c.status === "pending" || c.status === "in_progress")`
  - `isThinking = !isActing && state.streamingReasoningPartId !== null`
- Track `state.streamingReasoningPartId` by setting it on `agent_thought_chunk` and clearing when any `tool_call` arrives or the turn ends (`session/prompt` resolves).
- Render a `<span id="status-indicator">` to the left of the input: text = `"thinking…"` / `"acting…"` / empty; color = cyan / amber / transparent.

**Patterns to follow:**
- Client-side derivation as prescribed in origin-doc Row 6; no new wire fields.

**Test scenarios:**
- Happy path: during a turn that streams reasoning before calling a tool, the indicator shows `thinking…`, then `acting…` once the first `tool_call` arrives, then empty after the `stopReason`.
- Edge case: a turn with no reasoning deltas goes directly to `acting…` or stays empty (no phantom `thinking…`).
- Edge case: two concurrent tools running — indicator stays `acting…` until *all* are terminal.
- Edge case: a `failed` tool call does not keep the indicator stuck on `acting…`.

**Verification:**
- Manual: run a prompt that causes opencode to reason then call tools; observe the indicator transitions. (Visual check only; no automated test.)

- [ ] **Unit 5: Persistent agent-exited banner**

**Goal:** When `bridge/agent_died` fires, or SSE disconnects without recovery, show a sticky banner at the top of the page with a Reload button. Disables send and cancel. Satisfies R1.

**Requirements:** R1

**Dependencies:** Unit 2 (needs a render pass to show/hide the banner based on state).

**Files:**
- Modify: `acp-poc/web/index.html`

**Approach:**
- Add `state.agentExited: boolean`. On `bridge/agent_died` frame or on `es.onerror`, set to `true`.
- Render a fixed-position `<div id="exited-banner">` with the message "Agent subprocess ended — reload to reconnect" and a Reload button. Hidden when `state.agentExited === false`.
- The existing `sendBtn.disabled = true; cancelBtn.disabled = true;` logic stays but is now driven off `state.agentExited` in the render pass.

**Patterns to follow:**
- Origin-doc Row 1's recommendation: use an out-of-band SSE frame; the current `bridge/agent_died` already satisfies this. No changes to the bridge-side emission.

**Test scenarios:**
- Happy path: `kill -9 <opencode-pid>` → banner appears within 1s; send and cancel are disabled; Reload button works.
- Edge case: SSE disconnection that is recoverable (network blip) vs. unrecoverable (subprocess death) — for PoC, treat `es.onerror` as unrecoverable and rely on user reload. Matches current behavior.
- Edge case: clicking Reload while a prompt is in flight does not leave stale state on the bridge (existing idempotent `session/new` handles this).

**Verification:**
- Manual: run the PoC, `kill -9` the `opencode acp` subprocess from another terminal, confirm the banner appears.

- [ ] **Unit 6: Diff/patch rendering inside tool-call content**

**Goal:** When a `tool_call_update.content[]` text block looks like a unified diff, render it in a monospace block with `+`/`-` line tinting. Satisfies R3.

**Requirements:** R3

**Dependencies:** Unit 2, Unit 3.

**Files:**
- Modify: `acp-poc/web/index.html`

**Approach:**
- Diff detection: a text chunk is a diff if it matches `/^(---|\+\+\+|@@|[+-])/m` on at least one line, **and** its first non-blank line starts with `---` or `+++` or `diff --git`. Conservative enough to avoid false positives on normal stdout.
- Render: a `<pre class="diff">` with inline spans per line; `.diff-add` = green background for `+` lines, `.diff-del` = red background for `-` lines, `.diff-hunk` = dim for `@@` lines.
- Rendering lives in the same tool-call pill; expanded-view shows the diff below the pill's title.

**Patterns to follow:**
- Origin-doc Row 3's "Our take" — nest diffs inside `tool_call_update.content[]` as `{ type: "text", text: <unified diff> }`. No new wire variants.

**Test scenarios:**
- Happy path: a synthetic `tool_call_update` with content `[{type: "text", text: "--- a/foo.ts\n+++ b/foo.ts\n@@ -1,1 +1,1 @@\n-old\n+new"}]` renders with colored lines.
- Edge case: plain text content (tool stdout that is not a diff) renders as a plain `<pre>`, not misinterpreted as a diff. Ensure the detection regex doesn't flag arbitrary output with a `+` in it.
- Edge case: mixed content (prose followed by a diff block) — render each content item with its own detection pass.
- Edge case: very large diffs (>1000 lines) render without blocking the main thread visibly. No virtualization required for PoC; document that this is acceptable.

**Verification:**
- Manual: use opencode's `edit` tool against a file, confirm the resulting diff renders colored.

- [ ] **Unit 7: GET /sessions/:id/history hydration endpoint**

**Goal:** Add a bridge endpoint that returns the accumulated session state as a single JSON blob. Browser fetches this before opening SSE. Satisfies R10, enables R5 (pending permission replay), R9 (upsert on reconnect).

**Requirements:** R5, R9, R10

**Dependencies:** Unit 1 (needs the history module).

**Files:**
- Modify: `acp-poc/bridge/src/index.ts`
- Modify: `acp-poc/web/index.html`
- Test: `acp-poc/bridge/src/history.test.ts` (extend with snapshot-shape tests)

**Approach:**
- New route `app.get("/sessions/:id/history", ...)`. Validates Origin per the existing middleware rules (GET: absent-allowed, mismatch-rejected). Validates that `:id` matches `activeSession.id`; 404 otherwise. Returns `activeSession.history.snapshot()`.
- Browser's `init()` becomes: `initialize` → `session/new` → `GET /sessions/:id/history` → seed `state` → open SSE. The reducer is the same in both paths.
- After the SSE connection opens, the bridge re-emits any pending `session/request_permission` frames keyed by the id stored in `history.pendingPermissions`. This is done in the SSE `start` handler: iterate `session.history.pendingPermissions.values()` and write each to the new client.

**Patterns to follow:**
- `docs/solutions/integration-issues/origin-header-csrf-blocks-sse-eventsource-2026-04-22.md` — the new GET route must not require `Origin`.
- Existing `session/new` idempotency pattern — hydration is also idempotent and safe to re-fetch.

**Test scenarios:**
- Happy path: open the PoC, send one prompt that triggers a permission (e.g., a write tool), do *not* answer, refresh the page; after refresh, the pending-permission buttons are visible and answering them resolves the agent-side request correctly.
- Happy path: run a turn that produces N tool-call pills; refresh mid-turn; after refresh the N pills are present in order, the plan (if any) is visible, and the final text is rendered.
- Edge case: `GET /sessions/nonexistent/history` → 404.
- Edge case: `GET /sessions/:id/history` with a mismatched Origin header → 403 (existing middleware).
- Integration: SSE client connecting to a session that has an outstanding pending permission receives the permission frame within the first 100ms of connecting.
- Error path: if `activeSession` is null (agent died mid-turn), the history endpoint returns 410 Gone so the browser can show the exited banner instead of silently erroring.

**Verification:**
- Manual: refresh the page during an active turn; confirm the in-progress UI reappears.
- `curl http://127.0.0.1:3001/sessions/<id>/history | jq` returns the expected shape.

- [ ] **Unit 8: Plan synthesis from todowrite + plan rendering**

**Goal:** Bridge maps opencode's `todowrite` tool output to `sessionUpdate: "plan"` frames with `entries`, `title`, `isStreaming`, per-step `error` fields. UI renders a dedicated plan panel. Satisfies R7.

**Requirements:** R7

**Dependencies:** Unit 1 (history), Unit 2 (render loop).

**Files:**
- Modify: `acp-poc/bridge/src/index.ts`
- Create: `acp-poc/bridge/src/plan-synth.ts`
- Modify: `acp-poc/web/index.html`
- Test: `acp-poc/bridge/src/plan-synth.test.ts`

**Approach:**
- `plan-synth.ts` exports a `synthesizeFromToolUpdate(update) → PlanFrame | null` pure function. It returns `null` unless `update.status === "completed"` and the associated tool's name is `todowrite`. If matched, it parses `update.rawOutput` (or `content[]`) and emits a `{ sessionUpdate: "plan", entries: [...], title, isStreaming: false }` shape. Malformed payloads return `null` (fail soft).
- `index.ts` `onNotification` handler, after appending to history and fanning out the original frame, calls `synthesizeFromToolUpdate` and if non-null, appends the synthesized `plan` frame to history and fans it out too.
- Browser reducer handles `sessionUpdate: "plan"` by replacing `state.plan`. Render: a right-side panel shows the entries as a checklist; per-step `error` renders inline red text; `isStreaming` adds a small spinner next to the title.

**Patterns to follow:**
- Origin-doc Row 7 option (b): first-class `plan` emission with extra fields.
- OpenCode's `todowrite` convention (referenced in the origin doc).

**Test scenarios:**
- Happy path: a `tool_call_update` for `todowrite` with `rawOutput: { todos: [{title: "A", status: "pending"}, {title: "B", status: "in_progress"}] }` produces a plan frame with two entries and correct statuses.
- Edge case: a `todowrite` update whose payload is malformed (string, empty, wrong shape) returns `null` and the bridge does not emit a plan frame.
- Edge case: a non-`todowrite` tool is never translated, even when status is `completed`.
- Edge case: a running `todowrite` (status `in_progress`) does not synthesize a plan — only `completed` does.
- Integration: opencode in `plan` mode triggers the full flow and the panel renders with the right entries.

**Verification:**
- Manual: prompt opencode with "plan a three-step refactor", observe the plan panel populates.

- [ ] **Unit 9: Revert endpoint + x_part_removed propagation**

**Goal:** Add `POST /sessions/:id/revert` that bridges-synthesizes `x_part_removed` frames from the history. Browser offers an "Edit" button on each user message that triggers this. Satisfies R2.

**Requirements:** R2

**Dependencies:** Unit 1 (history), Unit 2 (part state + render), Unit 7 (hydration — verify a reverted part does not reappear on refresh).

**Files:**
- Modify: `acp-poc/bridge/src/index.ts`
- Modify: `acp-poc/bridge/src/history.ts`
- Modify: `acp-poc/web/index.html`
- Test: `acp-poc/bridge/src/history.test.ts` (extend)

**Approach:**
- `history.ts` adds `removeFromPart(partId) → removedPartIds[]`. The method removes the named part and every later part in insertion order, plus any tool-calls whose parent message was removed. Returns the list of removed ids.
- `index.ts` adds `app.post("/sessions/:id/revert", ...)`. Body: `{ partId: string }`. Validates session, calls `history.removeFromPart(partId)`, emits one `sessionUpdate: "x_part_removed"` frame per removed part to all SSE clients, returns `200 { removed: [...] }`.
- Browser: add a subtle "Edit" pencil button on user messages. Clicking it sends the POST, optimistically waits for the incoming `x_part_removed` frames to prune state, then pre-fills the input with the original text. The UI is honest about the divergence: a small "(agent unaware)" note under the reverted messages.

**Patterns to follow:**
- Origin-doc Row 2's "Our take" — `x_part_removed` as the extension name; one frame per removed part to mirror OpenCode's native shape.

**Test scenarios:**
- Happy path: user sends M1, M2; clicks Edit on M1; server emits two `x_part_removed` frames (M2 first, M1 second or in any order); state after has 0 messages; input pre-filled with M1's text.
- Edge case: reverting a part that does not exist returns `200 { removed: [] }` and emits no frames.
- Edge case: reverting the most recent part during a `turnInFlight === true` — the server still processes (the agent's in-flight turn is separate); but the UI disables Edit while a turn is in flight to avoid confusion. Document this.
- Edge case: tool-call pills attached to a reverted message are also removed.
- Integration: after revert + page refresh, hydration does not resurrect the reverted parts.

**Verification:**
- Manual: send a prompt, revert it, confirm the message and any tool pills disappear; refresh, confirm they stay gone.

- [ ] **Unit 10: Explicit fs/terminal capability refusal**

**Goal:** Advertise `clientCapabilities: { fs: false, terminal: false }` on `initialize`, and add a hard-reject path for any inbound `fs/*` or `terminal/*` method. Satisfies R13.

**Requirements:** R13

**Dependencies:** None.

**Files:**
- Modify: `acp-poc/web/index.html` (initialize params)
- Modify: `acp-poc/bridge/src/index.ts` (inbound agent-request filter)

**Approach:**
- Change the `initialize` params in the browser to explicitly carry `clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }`. The current code already sends a similar shape; this unit makes the intent explicit and aligns with origin-doc Row 13.
- In the bridge, on `onAgentRequest`, if the method matches `^fs\/|^terminal\/`, reply immediately with JSON-RPC error `-32601 "method not advertised by client"` without fanning out to the browser. Log the refusal to stderr for observability.

**Patterns to follow:**
- The existing browser-side "method not implemented" reply in `handleFrame` is the fallback; this unit pulls the refusal up to the bridge so opencode gets a fast rejection and the browser is never bothered.

**Test scenarios:**
- Happy path: a synthetic `fs/read_text_file` agent request arriving on stdin is rejected by the bridge with `-32601` before any SSE frame is written.
- Edge case: a method name that starts with `fsck/` or `terminalX/` does not match the filter (regex anchored with a slash).
- Edge case: a real opencode run that attempts a `fs/read_text_file` (if any; unlikely because we advertised fs:false, but defensive) produces a clean error path, not a hang.

**Verification:**
- Manual (optional): use a local probe to inject an `fs/read_text_file` frame via the bridge's stdin-facing API; confirm the agent gets `-32601`.
- Inspect `bridge.log` for the refusal line.

- [ ] **Unit 11: Pre-production documentation pass**

**Goal:** Update `acp-poc/README.md` and this plan with one paragraph each describing R12 (blocking prompt is intentional for v1; async deferred), the revert-divergence caveat, and any other known limitations surfaced during implementation.

**Requirements:** R12 (deferred documentation), and cross-cutting notes.

**Dependencies:** Units 1–10 complete.

**Files:**
- Modify: `acp-poc/README.md`
- Modify: `docs/plans/2026-04-22-001-feat-acp-ui-requirements-plan.md` (this plan — mark `status: completed`)

**Approach:**
- Append a "UI requirements verdict" section to `acp-poc/README.md` listing all 13 requirements and whether the PoC proved each: (a) pure-ACP, (b) ACP-with-documented-extension, or (c) bridge-synthesized.
- Document the revert-divergence explicitly: "the browser's UI diverges from the agent's transcript after a revert; this is inherent to ACP v1."
- Capture a before/after screenshot or GIF in the README if easily done.

**Patterns to follow:**
- Existing `acp-poc/README.md` voice and structure.

**Test scenarios:**
- Test expectation: none — documentation-only unit.

**Verification:**
- Manual review: a colleague reading the README understands which rows require extensions and which are pure ACP.

## System-Wide Impact

- **Interaction graph:** The Hono app gains two new routes (`GET /sessions/:id/history`, `POST /sessions/:id/revert`). Both run through the existing Origin/Host middleware. The SSE fan-out loop now fans out two new notification kinds (`sessionUpdate: "plan"` synthesized, `sessionUpdate: "x_part_removed"` synthesized). All SSE writes continue to go through the same `SseClient.write` path, so backpressure behavior is unchanged.
- **Error propagation:** Agent-subprocess death still surfaces as `bridge/agent_died` SSE frame (unchanged). New `POST /sessions/:id/revert` returns 400/404/200 with explicit error shapes. Malformed `todowrite` payloads fail soft (no plan frame emitted, no crash).
- **State lifecycle risks:** The in-memory `history` is not persisted. On bridge restart, the browser's hydration call returns 404 and the UI must reset. Current `session/new` idempotency masks this — a post-restart `session/new` returns a fresh session with no history. Document in README; not a correctness bug.
- **API surface parity:** None. The only external consumer is the browser client, which is updated in lockstep with the bridge.
- **Integration coverage:** The end-to-end "send prompt → observe 13 requirements" flow is only provable against a live `opencode acp` subprocess. Unit 11 should confirm this manually. Unit 1's history.test.ts and Unit 8's plan-synth.test.ts cover the reducer behavior in isolation; everything else is integration-verified in the browser.
- **Unchanged invariants:** `acp-poc/bridge/src/acp-stdio.ts` is not touched — its stdio line-buffering, spawn, redaction, and death detection are preserved verbatim. The bridge remains single-session, single-subprocess. `clientCapabilities` advertise fs/terminal as false (Unit 10), preserving the "fs/terminal stay dead-letter" invariant called out in origin-doc Row 13.

## Risks & Dependencies

| Risk | Mitigation |
|------|------------|
| Opencode's `todowrite` output shape differs from what the synth expects in some modes, producing no plan panel | Unit 8's synth returns `null` on malformed payloads; UI just shows no plan panel. Capture the observed shape in a test fixture during Unit 8. |
| A long turn with many tool calls bloats the in-memory history beyond reasonable RAM | Document the single-session assumption; no cap enforcement for PoC. Observed turn in README appendix had ~60 frames — orders of magnitude below any concern. |
| Revert synthesis diverges from what ACP v2 ends up standardizing, making the `x_part_removed` name wrong | `x_` prefix is exactly the "ignore unknown variants" rule; future rename is a one-line change and third-party clients will have tolerated it. Origin-doc Row 2 explicitly calls this out. |
| The plan synthesis could conflict with opencode itself emitting a real `sessionUpdate: "plan"` variant someday | Check `update.sessionUpdate === "plan"` before synthesizing — if opencode already sent one, don't synthesize again. Implement in Unit 8. |
| Refresh-during-revert could race: a `session/prompt` return arrives after the browser is re-hydrated but before SSE reconnects | Unit 7's hydration + SSE ordering handles this: the history snapshot is taken after the revert, and the SSE connection receives only post-snapshot frames. Enforce that order in the browser `init()`. |
| The Origin middleware learning (docs/solutions/...) applies to the new routes — missing the POST-strict/GET-lenient split would break revert or hydration | Called out in Context & Research; Units 7 and 9 must align. Review each diff against the learning doc. |

## Documentation / Operational Notes

- Unit 11 updates `acp-poc/README.md` with the UI-requirements verdict table.
- Any deviation discovered during implementation (e.g., `todowrite` output shape differs) is recorded as a comment in the relevant source file and a line in the README.
- No rollout, no monitoring, no feature flags — the PoC is a single-user local tool.
- The existing `opencode.log` and `bridge.log` continue to capture the full ACP wire trace; no new log files are introduced.

## Sources & References

- **Origin document:** [acp-poc/docs/ui-requirements.md](../../acp-poc/docs/ui-requirements.md) — the 13-row coverage table and the "Recommended adapter rules (distilled)" section are the spec this plan executes against.
- **PoC viability report:** [acp-poc/README.md](../../acp-poc/README.md) — transport-layer scores this plan builds on.
- **Origin header asymmetry learning:** [docs/solutions/integration-issues/origin-header-csrf-blocks-sse-eventsource-2026-04-22.md](../solutions/integration-issues/origin-header-csrf-blocks-sse-eventsource-2026-04-22.md) — applies to Units 7 and 9's new routes.
- **Probe-vs-browser parity learning:** [docs/solutions/best-practices/headless-probe-vs-browser-parity-2026-04-22.md](../solutions/best-practices/headless-probe-vs-browser-parity-2026-04-22.md) — applies to any new probes added during implementation.
- **OpenCode references (external):** `sst/opencode/packages/opencode/src/session/message-v2.ts`, `sst/opencode/packages/opencode/src/acp/agent.ts` — canonical shapes cited in the origin doc.
- **ACP spec:** https://agentclientprotocol.com/ — v1 surface the plan's extension prefixing conforms to.
