# Plan — Wire Reasoning + Chain-of-Thought components to an ACP v1 agent

## Scope

Render two distinct UI components against a spec-compliant ACP v1 agent:

- **Reasoning** — streaming "thinking" disclosure (auto-opens during stream, auto-closes when finished)
- **Chain of Thought** — ordered step list with tri-state status (pending / active / complete)

Frontend-agnostic and transport-agnostic. This plan assumes:

- You are receiving raw ACP v1 JSON-RPC frames on some channel — stdio subprocess, WebSocket bridge, in-process adapter, SSE stream, whatever. The reducer consumes frames; it does not care about transport.
- You have a component library with a collapsible disclosure and an ordered-step list. Vercel AI Elements (`<Reasoning>`, `<ChainOfThought>`) is a reference implementation used throughout this plan, but any equivalent primitive in React, Vue, Svelte, or plain DOM works identically — the data contract is what matters.

## Why these two components are distinct

They solve different problems and map to different wire sources. Do not conflate them.

| Component | User problem | ACP source |
|---|---|---|
| Reasoning | Let the user peek at the model's internal thinking stream without it dominating the transcript | `sessionUpdate: "agent_thought_chunk"` (streaming text deltas) |
| Chain of Thought | Show the agent's declared plan / task breakdown with live status transitions | `sessionUpdate: "plan"` (full-list replacement) |

## Spec citations

Authoritative schema: `https://github.com/zed-industries/agent-client-protocol` → `schema/schema.json`.

The `SessionUpdate` union has 10 spec variants. Relevant subset:

- **`agent_thought_chunk`** — *"A chunk of the agent's internal reasoning being streamed."* Body shape is the same `ContentChunk` as `agent_message_chunk`.
- **`agent_message_chunk`** — user-visible assistant text. Shares `messageId` with `agent_thought_chunk` within the same assistant message.
- **`tool_call`** / **`tool_call_update`** — tool invocation lifecycle. A `tool_call` ends the current thought run even though it shares `messageId`.
- **`plan`** — `Plan` object with `entries: PlanEntry[]`. The spec is explicit: *"When updating a plan, the agent must send a complete list of all entries with their current status. The client replaces the entire plan with each update."*

**`PlanEntryStatus` is a closed enum of three values**: `pending | in_progress | completed`. There is no `failed` or `cancelled` in the spec. Do not invent them.

**Emission is optional per spec.** A compliant agent may emit neither variant, or only one. Your UI must degrade gracefully to an empty state.

## Frame shapes you will receive

### Reasoning delta

```jsonc
{
  "jsonrpc": "2.0",
  "method": "session/update",
  "params": {
    "sessionId": "...",
    "update": {
      "sessionUpdate": "agent_thought_chunk",
      "messageId": "...",
      "content": { "type": "text", "text": "<chunk of reasoning>" }
    }
  }
}
```

- Many per turn; accumulate by `messageId`.
- No `partId` on the wire. No provider metadata. No time boundaries. Deltas are plaintext.
- A run ends when the next `agent_message_chunk` with the same `messageId` arrives, or when a `tool_call` arrives, or when the turn ends.

### Plan frame

```jsonc
{
  "jsonrpc": "2.0",
  "method": "session/update",
  "params": {
    "sessionId": "...",
    "update": {
      "sessionUpdate": "plan",
      "entries": [
        {
          "content": "<human-readable task>",
          "priority": "low" | "medium" | "high",
          "status": "pending" | "in_progress" | "completed"
        }
      ]
    }
  }
}
```

- May fire multiple times per turn.
- **Full replacement**, not a delta.
- No `title` field on the wire — if the component needs a header, hardcode it (e.g., `"Plan"`).

### Turn lifecycle (context)

- `session/prompt` request/response bracket each turn. The response carries `stopReason` and `Usage`. `Usage.thoughtTokens` (if present) is the reasoning token count for the turn.
- Turn-end is the `session/prompt` response returning, regardless of `stopReason`. Any still-streaming thought block must finalize at that moment.

## State model

Build a per-session state slice, then a per-turn reducer. Use whatever state library suits the frontend — the shape below is what matters.

```ts
type ThoughtBlock = {
  key: string;              // `${messageId}:${runIndex}` — see rule on multiple runs per messageId
  messageId: string;
  text: string;             // accumulated from all agent_thought_chunk deltas
  isStreaming: boolean;     // true while deltas are arriving; false when a terminating frame arrives
  startedAt: number;        // client clock at first chunk
  endedAt?: number;         // client clock when isStreaming flipped to false
};

type PlanStep = {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority: "low" | "medium" | "high";
};

type SessionState = {
  thoughtBlocks: ThoughtBlock[];           // ordered by startedAt
  plan: { entries: PlanStep[]; updatedAt: number } | null;
  activeThoughtKey: string | null;         // the block currently receiving deltas, if any
};
```

### Reducers (exact semantics — test every one)

**On `agent_thought_chunk { messageId, content.text }`:**
- If `activeThoughtKey` points to a block whose `isStreaming === true` and whose `messageId === frame.messageId`: append `text` to that block.
- Otherwise: mint a new `ThoughtBlock` with `key = ${messageId}:${runIndex}` where `runIndex` is the count of prior blocks already sharing `messageId` (0, 1, 2, …). Set `isStreaming = true`, `startedAt = now()`. Set `activeThoughtKey` to this new block.

**On `agent_message_chunk { messageId }`:**
- For the block matching `activeThoughtKey` (if any): set `isStreaming = false`, `endedAt = now()`, clear `activeThoughtKey`. This finalizes the reasoning run; subsequent assistant text is user-visible output.

**On `tool_call` (any):**
- For the block matching `activeThoughtKey` (if any): set `isStreaming = false`, `endedAt = now()`, clear `activeThoughtKey`. A tool call ends the thought run even though the same `messageId` may be reused by a subsequent `agent_thought_chunk` — that next chunk starts a **new** block (incremented `runIndex`).

**On `tool_call_update`:**
- No effect on thought state. (Tool lifecycle is orthogonal.)

**On `plan { entries }`:**
- Replace `plan` wholesale with `{ entries: frame.entries, updatedAt: now() }`. Do not merge, do not diff. The spec mandates wholesale replacement.

**On `session/prompt` response (turn end):**
- For any block with `isStreaming === true`: set `isStreaming = false`, `endedAt = now()`. Clear `activeThoughtKey`.

**On session teardown (new session, disconnect-without-resume):**
- Reset `thoughtBlocks`, `plan`, `activeThoughtKey` to initial state.

## Component wiring

### Reasoning

One disclosure per `ThoughtBlock`, rendered inline in the transcript at the position of the block's first chunk.

Vercel AI Elements reference:

```tsx
<Reasoning isStreaming={block.isStreaming} defaultOpen={true}>
  <ReasoningTrigger getThinkingMessage={(streaming, durationMs) =>
    streaming
      ? "Thinking..."
      : `Thought for ${Math.round((durationMs ?? (block.endedAt! - block.startedAt)) / 1000)}s`
  } />
  <ReasoningContent>{block.text}</ReasoningContent>
</Reasoning>
```

The `<Reasoning>` primitive is responsible for auto-opening during `isStreaming === true` and auto-closing when it flips to `false`. Your job is to drive that prop off the reducer.

If you're rolling a custom component, the equivalent contract is: take a `text` string and an `isStreaming` boolean; show a chevron-prefixed summary ("Thinking…" vs. "Thought"); auto-expand while streaming, auto-collapse once when streaming ends; let user toggle thereafter.

### Chain of Thought

One panel total, rendered in a fixed position (sidebar, collapsible header, whatever the surface allows). Re-render on every `plan` frame.

```tsx
<ChainOfThought defaultOpen>
  <ChainOfThoughtHeader>Plan</ChainOfThoughtHeader>
  <ChainOfThoughtContent>
    {state.plan?.entries.map((step, i) => (
      <ChainOfThoughtStep
        key={i}
        label={step.content}
        status={mapStatus(step.status)}
      />
    ))}
  </ChainOfThoughtContent>
</ChainOfThought>
```

Status mapping is **total over the spec enum** — no default/fallback branch is needed if you trust the agent:

```ts
function mapStatus(s: "pending" | "in_progress" | "completed"): "pending" | "active" | "complete" {
  switch (s) {
    case "in_progress": return "active";
    case "completed":   return "complete";
    case "pending":     return "pending";
  }
}
```

If you want defensive input validation (recommended — agents are not all strictly compliant), treat unknown values as `pending` and log a warning.

Conditional render: show the panel only when `state.plan !== null`. Empty wire → no component.

## Edge cases

1. **Multiple thought runs per assistant message.** Common pattern: `thought → tool → thought → tool → message`. All runs share the same `messageId`. Your key must be `${messageId}:${runIndex}` (see reducer rule above) or you will merge conceptually-distinct reasoning blocks into one mega-disclosure that never closes.

2. **Reconnect mid-turn.** If your transport supports session resumption (e.g., a bridge with a history snapshot), the snapshot should include accumulated thought text, the current plan, and a flag indicating whether a thought run was in-flight at disconnect. Seed reducer state from the snapshot before resuming live frames. If the transport does not support resumption, treat reconnect as a fresh session — no mid-turn recovery is possible from the raw ACP wire alone.

3. **Cancel mid-turn.** `session/cancel` is fire-and-forget; the turn's `session/prompt` response still returns (with `stopReason: "cancelled"` if the agent supports it, otherwise `"end_turn"`). The turn-end reducer runs normally. No special handling.

4. **Plan panel flicker.** `plan` frames can arrive rapidly. If your step-list component animates on mount/update, debounce render to ~100ms to avoid re-mount thrash. The underlying state should still update on every frame — the debounce is purely a render concern.

5. **`Usage.thoughtTokens` for a "Thought for N tokens" label.** Available on the `session/prompt` response and on `usage_update` frames. Useful for the collapsed summary. Note that some transports may redact numeric fields matching `/token|key|...`; verify end-to-end before relying on it and fall back to duration-only labels (`"Thought for Ns"`) if the token count is missing.

6. **Agent emits neither `agent_thought_chunk` nor `plan`.** Valid per spec. UI shows an empty state for both components. Don't treat absence as an error.

## What is NOT on the ACP wire (do not try to use these)

Items that exist in some agents' internal state but are not exposed through the spec:

- Stable `partId` per reasoning run. The wire only gives you `messageId` — stable block identity is a client-side construction (see `${messageId}:${runIndex}`).
- Provider reasoning metadata (Anthropic thinking signatures, OpenAI reasoning summary blocks, etc.). Not on the ACP wire at all.
- Reasoning start/end timestamps from the agent. Use client clock (`now()` at first/last chunk).
- A `title` field on `Plan`. Hardcode in UI.
- A `failed` status on `PlanEntry`. Not in the spec.

If your UI needs any of these, you need either a protocol extension (via the `_meta` field, which the spec reserves for exactly this) or a non-ACP side-channel to the agent. Both are out of scope for a portable ACP client.

## Test suite (mandatory)

The reducer is a pure function of frame sequence → state. Test it with fixture frames; no transport, no UI, no mocks.

1. Single `agent_thought_chunk` → one block, `isStreaming: true`, `text` matches delta.
2. Two consecutive thought chunks (same `messageId`) → one block with concatenated text, still streaming.
3. `agent_message_chunk` after thought chunks → block finalizes (`isStreaming: false`, `endedAt` set).
4. `tool_call` mid-thought-stream → block finalizes.
5. Thought chunk after a tool call (same `messageId`) → **new** block with `runIndex = 1`.
6. `session/prompt` response → any still-streaming block finalizes.
7. First `plan` frame with N entries → `state.plan.entries.length === N`.
8. Second `plan` frame with different entries → wholesale replacement, no merge artifacts.
9. `plan` frame with `entries: []` → `state.plan !== null`, distinct from the uninitialized state.
10. Session teardown → all state returns to initial.

## Acceptance criteria

- Running a multi-step prompt that exercises both reasoning and planning (e.g., *"read file X, summarize it, update my todo list as you go"*) produces:
  - One or more Reasoning disclosures inline in the transcript, streaming live, auto-collapsed at run end with a duration label.
  - A Chain of Thought panel that updates as the plan evolves, with visible status transitions (`pending → active → complete`).
- Reducer test suite passes 10/10.
- Components render empty states cleanly when the agent doesn't emit these variants.
- Status mapping is total over `{pending, in_progress, completed}` — no runtime default branch needed against spec-compliant agents.

## Out of scope

- Transport concerns (WebSocket, stdio, HTTP). The reducer consumes JSON objects; how they arrive is separate.
- Persistence. State lives for the session; restart is a fresh session.
- Protocol extensions (`_meta`-carried fields). Revisit only if a specific agent's richer metadata becomes a hard requirement.
- Historical session replay. Snapshot/resume is transport-specific and belongs in the transport plan, not here.

## Review checklist for PR

- [ ] Reducer tests cover all 10 cases above.
- [ ] `<Reasoning>` (or equivalent) `isStreaming` is driven from the reducer, not from transport-level activity (e.g., "WS has activity").
- [ ] `<ChainOfThought>` re-renders on every `plan` frame with `updatedAt` changing.
- [ ] `mapStatus` is total over the spec enum; no `failed`, `cancelled`, or other non-spec branches unless explicitly justified.
- [ ] `messageId` does not leak into UI — block identity uses the `${messageId}:${runIndex}` key internally.
- [ ] Empty states render cleanly (no reasoning, no plan — both components silent).
- [ ] Session teardown clears both slices.
