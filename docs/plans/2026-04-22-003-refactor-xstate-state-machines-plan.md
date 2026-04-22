---
title: "refactor: Replace ad-hoc state flags with XState v5 state machines across bridge and browser"
type: refactor
status: completed
date: 2026-04-22
origin: docs/plans/2026-04-22-002-refactor-websocket-transport-plan.md
---

# refactor: Replace ad-hoc state flags with XState v5 state machines across bridge and browser

## Overview

Plan 002 landed the WebSocket port cleanly, but it did not touch the thing that's been growing quietly underneath both plans: the **state lives in loose boolean flags and nullable references**, scattered across a half-dozen files, with the invariants that tie them together only legible if you read the code in order.

Concrete examples the reader has to hold in their head today:

- **Bridge session lifecycle**: `let activeSession: Session | null`, `let sessionNewInFlight: Promise<unknown> | null`, `session.turnInFlight: boolean`, `session.sawRealPlanThisTurn: boolean`. Four cooperating variables spread across `acp-poc/bridge/src/index.ts`. The `sessionNewInFlight` Promise guard (lines 498–556) exists specifically because the naive `activeSession === null` check raced under concurrent `session/new` calls.
- **Browser connection lifecycle**: `let ws: WebSocket | null`, `let hydrationComplete = false`, `const preHydrationFrames = []`, `let reconnectAttempted = false`, `state.agentExited: boolean`. Five cooperating variables in `acp-poc/web/index.html`. The allowed transitions between them are only enforced by a hand-rolled `switch (ev.code)` block in `handleWsClose` (lines 1125–1184).
- **Tool call status**: the "terminal states are sticky" rule in `acp-poc/bridge/src/history.ts` `reduceToolCallUpdate` (lines 283–315) is a state machine written as four `if (!alreadyTerminal)` guards. It's correct today; it's fragile against a future contributor who adds a fifth branch and forgets the guard.

This plan introduces [XState v5](https://stately.ai/docs/xstate) as the durable state-management layer. Where we have four cooperating booleans today, we end up with one machine whose legal states and transitions are declarative. Where a race is mitigated by a one-off in-flight Promise, the machine's transition semantics enforce the exclusion. Where the browser has a 60-line `onclose` switch, the connection machine has `WS_CLOSE` → guarded transitions to `reconnectWaiting` / `exited`.

The secondary deliverable is `docs/solutions/best-practices/xstate-v5-for-acp-poc-2026-04-22.md`, capturing what actually improved and what cost a line or two of ceremony, mirroring the pros/cons shape established by the WebSocket plan.

This is a **branch on top of `feat/websocket-implementation`** — every behavior that WS port shipped remains the same on the wire and in the UI. The change is entirely structural.

## Problem Frame

Plan 001 introduced state. Plan 002 moved the transport under it. Neither plan focused on *how the state itself is modeled*. That deferred cost is now visible:

1. **Reviewer overhead is linear in the number of cooperating variables.** Verifying "can the bridge end up thinking a turn is in flight when no session exists?" today means reading `session/prompt`, `session/new`, and the `onDeath` callback together and mentally tracing their ordering. That's a recurring tax.
2. **Race mitigations are ad-hoc.** `sessionNewInFlight: Promise<unknown> | null` exists because the author noticed a race, patched it inline, and left a lengthy comment (see `index.ts:69`). A future concurrency fix will need the same level of ad-hoc reasoning.
3. **Reconnect / hydration / in-flight interaction on the browser is hard to diagram.** The interaction between `hydrationComplete`, `preHydrationFrames`, `reconnectAttempted`, `ws`, and the RPC pending map is correct but not locally legible. If someone reports "I saw a notification applied before hydration on reconnect", the current layout makes the root cause hunt 20+ minutes.
4. **Terminal-sticky status rules are implicit.** `history.ts`'s "once `failed`, stay `failed`" invariant is a distributed `if (!alreadyTerminal)` across four branches. A future `cancelled` status would need another pass of guards or risk regressing.

The research question from plan 002 has an analog here: *"if we had modeled state with a machine library from the start, what would have been easier? What would have cost more? What would have been different but not obviously better?"* Unlike the transport question, we have enough complexity accumulated that we're past the point where the answer is speculative — we can measure it.

## Requirements Trace

- **R1. Branch posture**: the work lands on a new branch named `refactor/xstate-state-machines` whose base is `feat/websocket-implementation`. Plan 002's thirteen UI requirements remain exercisable unchanged on the tip of this branch.
- **R2. XState v5 installation**: `xstate` at v5.x is a dependency of `acp-poc/bridge` (added to `package.json`) and imported in `acp-poc/web/index.html` via an ESM CDN importmap (no bundler is introduced — origin plan's no-bundler constraint is preserved).
- **R3. Install the Stately skill**: running `npx skills add statelyai/skills` adds the `xstate-v5` Claude skill to the user's environment (so future work has the design reviewer available). Because this is a local-environment action and cannot be encoded in the repo, Unit 0 documents the command and verifies its success, but does not track it in CI.
- **R4. State machines replace ad-hoc flags**:
  - Bridge session lifecycle (`noSession` → `creatingSession` → `active` → `agentDied`) replaces `activeSession: Session | null` and `sessionNewInFlight`.
  - Bridge per-session turn (`idle` / `inFlight`) replaces `session.turnInFlight`.
  - Bridge plan-synth gate (`awaitingSignal` / `realPlanSeen` / `synthAllowed`) replaces `session.sawRealPlanThisTurn`.
  - Browser connection lifecycle (`connecting` → `hydrating` → `ready` / `reconnectWaiting` → `exited`) replaces `ws`, `hydrationComplete`, `preHydrationFrames`, `reconnectAttempted`, `state.agentExited`.
  - Browser turn (`idle` / `inFlight`) replaces `state.turnInFlight` and `state.streamingThoughtActive`.
  - Tool-call status machine (`pending` / `in_progress` / `completed` / `failed`, terminals sticky) is defined once per side and used from both reducers. `reduceToolCallUpdate`'s `if (!alreadyTerminal)` guards are replaced by the machine's declared transitions.
- **R5. Pure transitions for the reducer path**: the tool-call status advancement inside `SessionHistory.reduceToolCallUpdate` uses XState v5's pure `transition(machine, state, event)` helper. This keeps `SessionHistory` synchronously hydrable from `snapshot()` — no running actors, no async, no lost serializability.
- **R6. No behavior change**: every frame the browser receives and every field the bridge exposes is byte-identical to the tip of `feat/websocket-implementation`. Plan 002's pros/cons doc and plan 001's thirteen UI rows both still pass a manual smoke test. The `history.test.ts` and `plan-synth.test.ts` suites pass unmodified.
- **R7. Decision log output**: `docs/solutions/best-practices/xstate-v5-for-acp-poc-2026-04-22.md` is seeded in Unit 1 and grows with one or more entries per subsequent unit, finalized in Unit 7.

## Scope Boundaries

- **No changes to the ACP wire shape.** Every `sessionUpdate`, `tool_call_update`, `session/request_permission` frame is unchanged. This is a state-*model* refactor, not a protocol change.
- **No changes to `acp-poc/bridge/src/acp-stdio.ts`.** Plan 001's invariant (untouched stdio adapter) holds across plans 002 and 003.
- **No new UI features.** No new statuses, no new panels, no new recovery paths. If a new state *appears* in the machine, it is a renamed representation of state that the boolean-flag version already carried.
- **No visualization integration.** [Stately Inspect](https://stately.ai/docs/inspector) is useful for debugging but adds a dependency and a dev-mode toggle. Not in scope; noted in pros/cons doc as a "future nice-to-have."
- **No actor-model adoption for session fan-out.** The bridge keeps its `session.wsClients: Set<WebSocket>` fan-out and its `SessionHistory` reducer. We use XState for discrete state transitions, not to reimplement the message broker. The pros/cons doc will cover why.
- **No shared machine files between bridge and browser.** The no-bundler constraint from plan 001 forbids `import`s across `bridge/` and `web/`. Tool-call machine logic is defined twice — once in `acp-poc/bridge/src/machines/tool-call-machine.ts`, once embedded in `acp-poc/web/index.html`. Unit 3's pros/cons entry names this explicitly so it isn't mistaken for oversight.
- **No migration of `SessionHistory`'s non-tool-call reducers.** Message-chunk accumulation and plan reconciliation stay as plain reducers. State machines are the right tool for *enumerable status*, not for *append-into-buffer*. The pros/cons doc calls this boundary out.

### Deferred to Separate Tasks

- **Stately Inspect / devtools integration**: adds `npm i @statelyai/inspect`, a dev-mode opener, and a meaningful choice about production gating. Worth a short separate plan.
- **Permission-request lifecycle machine**: outstanding permissions today are a `Map<id, PermissionRequest>` with "re-emit on reconnect" logic. That's a candidate for its own tiny machine (states `open` / `replayed` / `resolved`), but it's confined to `history.ts` and one WS connection-time loop. Folding it in would inflate this plan. Deferred.
- **Move `plan-synth` into a machine**: today it's a pure function. Converting it to a small stateful machine *might* help clarity for tool-input-only → tool-output-available transitions, but it's not the current pain.

## Context & Research

### Relevant Code and Patterns

- `acp-poc/bridge/src/index.ts`
  - Module-level mutable state: `activeSession` (line 57), `acp` (line 58), `sessionNewInFlight` (line 69).
  - `Session` interface (lines 44–55) — `turnInFlight`, `sawRealPlanThisTurn`, `newResponse`, `history`, `wsClients`, `id`.
  - `acpEnsure()` (lines 81–181) — registers `onNotification` / `onAgentRequest` / `onDeath` handlers that read/mutate `activeSession.*`.
  - `handleWsMessage` (lines 343–566) — `session/new` idempotency (lines 498–556) is the concurrency hot spot; `session/prompt` `turnInFlight` guard (lines 463–493) is the other.
- `acp-poc/bridge/src/history.ts`
  - `reduceToolCallUpdate` (lines 283–315) — terminal-sticky logic. This is the cleanest existing example of a "state machine written by hand with guards" in the repo.
  - `snapshot()` (lines 177–190) — serializes all state to a plain JSON-cloneable value. The machine replacement must preserve this.
- `acp-poc/web/index.html`
  - Global `state` object (lines 228–239): `sessionId`, `agentExited`, `turnInFlight`, `streamingThoughtActive`, plus the content buffers.
  - Connection-related module-local vars: `ws`, `hydrationComplete`, `preHydrationFrames`, `reconnectAttempted` (~lines 1057–1124).
  - `handleWsClose` (lines 1125–1184) — close-code switch that is the richest implicit state machine on the browser side.
  - `openWs` (lines 1069–1118) — the current wiring; will be driven by the connection machine instead of driving itself.

### Institutional Learnings

- `docs/solutions/best-practices/http-sse-vs-websockets-acp-bridge-2026-04-22.md` — the pros/cons doc pattern (one section per unit, summary table, honest verdict) is the shape plan 003's companion doc mirrors. Readers should be able to put the two side by side.
- `docs/solutions/best-practices/headless-probe-vs-browser-parity-2026-04-22.md` — the probes are not touched by this plan (they exercise the wire, which is unchanged), but the "anything that matters to the real browser must also matter to the headless probes" rule means probe runs are the integration-gate verification.
- `docs/solutions/integration-issues/origin-header-csrf-blocks-sse-eventsource-2026-04-22.md` — not directly relevant, but referenced for "existing learning patterns to follow" when writing the new doc.

### External References

- [XState v5 documentation — overview](https://stately.ai/docs/xstate) — v5 is the current stable API.
- [XState setup() API](https://stately.ai/docs/setup) — strongly-typed context / events / input / actions / guards / actors.
- [XState machines](https://stately.ai/docs/machines) — `setup().createMachine()` shape.
- [XState TypeScript guidance](https://stately.ai/docs/typescript) — requires TypeScript ≥ 5.0 and `strictNullChecks`; `acp-poc/bridge/tsconfig.json` is already compatible.
- [XState transitions — pure functions](https://stately.ai/docs/transitions) — `transition(machine, state, event)` and `initialTransition(machine)` advance a machine without starting an actor. This is the primitive Unit 3 leans on for the pure-reducer tool-call path.
- [XState createActor + input](https://stately.ai/docs/actors) — `createActor(machine, { input }).start()` is the runtime pattern Units 2, 4, and 5 use.
- [statelyai/skills on GitHub](https://github.com/statelyai/skills) — source of the `xstate-v5` Claude skill. Unit 0 installs it via `npx skills add statelyai/skills`.
- [Migrating from XState v4 to v5](https://stately.ai/docs/migration) — not a migration for us (we're greenfield), but useful context for reviewers unfamiliar with v5.

## Key Technical Decisions

- **XState v5, not v4.** v5 has a first-class pure `transition()` helper, better TypeScript inference, and the `setup()` API that narrows event types at the call site. v4 is on maintenance. *Rationale:* the user explicitly asked for v5; there is no reason to introduce a deprecating dep.
- **Browser uses ESM CDN import via `<script type="importmap">`.** Plan 001 forbids a bundler. `https://esm.sh/xstate@5` publishes an ESM build. The importmap adds three lines; the browser script then does `import { setup, createActor } from 'xstate'` just like the bridge. *Rationale:* preserves the no-bundler constraint, keeps the bridge and browser code shapes close to each other, minimizes how different the two sides look to a reviewer.
- **Bridge uses npm `xstate` v5 dep.** No bundler needed on the Node side (`tsx` and `node` handle ESM). *Rationale:* standard.
- **Machines are colocated under `acp-poc/bridge/src/machines/`.** New directory, one file per machine. Keeping them out of `index.ts` matters because `index.ts` already crosses 560 lines. *Rationale:* small-file convention already visible in the repo (`history.ts`, `plan-synth.ts`, `acp-stdio.ts`).
- **Tool-call status is the only machine whose logic is duplicated across bridge and browser.** Both sides have the same status transitions (`pending` → `in_progress` → `completed` | `failed`, terminals sticky). Because sharing files across `bridge/` and `web/` is forbidden, the duplication is intentional. The pros/cons doc in Unit 3 names this as a real cost of the no-bundler posture, not a flaw of XState. *Rationale:* mirrors the existing duplication of reducer logic between `history.ts` and `applyFrame` in the browser; staying consistent beats introducing a build step for this one file.
- **`SessionHistory` uses pure `transition()` for tool-call status.** No running actors inside `SessionHistory`. The ToolCall object's `status` stays a plain string; we call `transition(toolCallMachine, { value: call.status, context: {} }, { type: update.status })` to get the next state, and extract `.value`. *Rationale:* `snapshot()` must remain JSON-cloneable and synchronous. Running actors break that. Pure transitions don't.
- **Bridge session machine is a single actor, not a constellation.** The parallel sub-states (`turnFSM`, `planSynthFSM`) live inside the `active` state as parallel children. Alternative: spawn them as separate actors. *Rationale:* parallel sub-states with `xstate.setup` are declarative and the stop/start semantics happen for free when we exit `active`. Spawning sub-actors adds an object-lifecycle burden the pattern doesn't need.
- **Browser connection and turn machines are two separate actors.** They communicate via shared reducer state (`sessionId`, `turnInFlight` flag derived from turn machine's state). *Rationale:* connection state and turn state are orthogonal — the connection can drop mid-turn and the reducer needs both pieces of information independently. One big machine would couple them for no legibility gain.
- **Machines drive side effects via actions, not by returning values to handlers.** The connection machine's `reconnectWaiting` state invokes an actor that waits 500ms and either resolves (reconnect) or rejects (budget exhausted). *Rationale:* this is the canonical v5 pattern; it keeps side effects out of the reducer and preserves the pure-state-transition property of the machine.
- **The `xstate-v5` Claude skill is installed, not committed.** `npx skills add statelyai/skills` writes to the user's environment (`~/.claude/skills/` or `~/.agents/skills/`), not this repo. Unit 0's verification is local to the developer. *Rationale:* installing a global skill has no place in a repo-tracked install step; treating it as a dev-setup precondition matches how dotfile skills typically work.
- **No XState DevTools / Inspect in this plan.** It's useful, but introducing it means choosing a dev-only gate and a binary size tradeoff. *Rationale:* deferred in scope above.

## Open Questions

### Resolved During Planning

- *Do we need XState actors for the WS-client fan-out?* No. The fan-out is a set write and a `for (ws of set) ws.send(...)`. That's not a state-machine problem; it's a broadcast pattern. The session machine treats WS clients as a context field, not as child actors.
- *Does the tool-call machine need to cross the JSON snapshot boundary?* No — the snapshot stores the status *string*, not the machine state object. Rehydrating is `{ value: savedStatusString, context: {} }`. This is why the pure `transition()` call path is chosen over a per-tool-call actor.
- *Should we invoke actors inside `SessionHistory`?* No — `SessionHistory` is a pure reducer by design (see `history.ts` top-of-file comment). Actors have runtime state that would leak past a `structuredClone`. Using pure transitions keeps the contract.
- *What's the XState import path in the browser without a bundler?* `https://esm.sh/xstate@5` exports an ESM bundle. An importmap in `index.html` maps the bare specifier `"xstate"` to that URL, so both sides write `import { setup, createActor } from 'xstate'`.
- *Do we need to worry about XState's bundle size in the browser?* Minified + gzipped XState v5 is ~15 KB. The PoC ships no other deps to the browser, so this is the only non-browser-native cost. Noted in pros/cons; not a blocker.
- *Does the session machine need a "draining" state between `active` and `agentDied`?* No — today `onDeath` immediately closes WS and sets `activeSession = null`. The machine mirrors that atomic transition. If a future plan wants graceful drain, it can add the state.

### Deferred to Implementation

- Exact minified CDN pinning for `xstate@5`. Options: `https://esm.sh/xstate@5` (latest minor), `https://esm.sh/xstate@5.x.y` (pin exact). We'll pin exact when landing the change to prevent surprise upgrades mid-branch; the version pinned is whatever's current when Unit 1 lands.
- Whether to emit machine-transition debug logs at `DEBUG=1`. Probably useful; decide at the call site.
- Whether the browser turn machine is gated on the connection machine's `ready` state or simply refuses to start (both are valid designs). Pick when wiring.
- Whether `sessionNewInFlight`'s role fully subsumes into the session machine's `creatingSession` state, or whether we also need a queue for "events that arrived during creatingSession." Likely yes, via XState `raise` or `defer`; settle during implementation.

## High-Level Technical Design

> *This illustrates the intended approach and is directional guidance for review, not implementation specification. The implementing agent should treat it as context, not code to reproduce.*

### Bridge session machine (proposed topology)

```mermaid
stateDiagram-v2
    [*] --> noSession
    noSession --> creatingSession : SESSION_NEW_REQUESTED
    creatingSession --> active : SESSION_NEW_SETTLED
    creatingSession --> noSession : SESSION_NEW_FAILED
    active --> noSession : AGENT_DIED
    active --> active : WS_CLIENT_ATTACHED / WS_CLIENT_DETACHED

    state active {
        [*] --> turnIdle
        turnIdle --> turnInFlight : PROMPT_STARTED
        turnInFlight --> turnIdle : PROMPT_SETTLED
        --
        [*] --> awaitingPlanSignal
        awaitingPlanSignal --> realPlanSeen : REAL_PLAN_FRAME
        awaitingPlanSignal --> synthAllowed : PROMPT_STARTED [never reached realPlanSeen]
        realPlanSeen --> awaitingPlanSignal : PROMPT_SETTLED
        synthAllowed --> awaitingPlanSignal : PROMPT_SETTLED
    }
```

The parallel children (`turnFSM`, `planSynthFSM`) exist only inside `active`, so when the agent dies we implicitly reset them — no "turn in flight with no session" state is representable.

### Tool-call status machine (shared shape, duplicated in both files)

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> in_progress : UPDATE(in_progress)
    pending --> completed : UPDATE(completed)
    pending --> failed : UPDATE(failed)
    in_progress --> completed : UPDATE(completed)
    in_progress --> failed : UPDATE(failed)
    completed --> completed : UPDATE(*) [ignored — terminal]
    failed --> failed : UPDATE(*) [ignored — terminal]
```

The existing `if (!alreadyTerminal)` guards become declared transitions. No behavior change; the rule is readable in one place.

### Browser connection machine (proposed topology)

```mermaid
stateDiagram-v2
    [*] --> connecting
    connecting --> hydrating : WS_OPEN
    connecting --> exited : WS_CLOSE [non-recoverable]
    hydrating --> ready : HYDRATION_DONE
    hydrating --> exited : HYDRATION_FAILED
    ready --> reconnectWaiting : WS_CLOSE [code ∉ {1000, 1001}, budget > 0]
    ready --> exited : WS_CLOSE [code = 1001]
    ready --> [*] : WS_CLOSE [code = 1000]
    reconnectWaiting --> connecting : RETRY_TIMER_ELAPSED
    reconnectWaiting --> exited : RETRY_BUDGET_EXHAUSTED
```

The `reconnectAttempted` boolean becomes "budget", represented as a guard expression over `context.retryBudget`. The `preHydrationFrames` buffer becomes context-local to `hydrating`.

### Browser turn machine (proposed topology)

```mermaid
stateDiagram-v2
    [*] --> idle
    idle --> inFlight : PROMPT_SUBMITTED
    inFlight --> idle : PROMPT_SETTLED
    inFlight --> cancelling : CANCEL_REQUESTED
    cancelling --> idle : PROMPT_SETTLED
```

### Shape of typed setup (directional, not code)

```
// Bridge: acp-poc/bridge/src/machines/session-machine.ts
import { setup, createActor, transition, initialTransition } from "xstate";

const sessionMachine = setup({
  types: {
    context: {} as {
      sessionId: string | null;
      newResponse: unknown | null;
      wsClients: Set<WebSocket>;
      history: SessionHistory | null;
    },
    events: {} as
      | { type: "SESSION_NEW_REQUESTED" }
      | { type: "SESSION_NEW_SETTLED"; sessionId: string; newResponse: unknown }
      | { type: "SESSION_NEW_FAILED"; error: string }
      | { type: "PROMPT_STARTED" }
      | { type: "PROMPT_SETTLED" }
      | { type: "REAL_PLAN_FRAME" }
      | { type: "AGENT_DIED" }
      | { type: "WS_CLIENT_ATTACHED"; ws: WebSocket }
      | { type: "WS_CLIENT_DETACHED"; ws: WebSocket },
  },
  actions: { /* attachClient, detachClient, mintHistory, clearHistory, ... */ },
  guards:  { /* hasRealPlanSeen, ... */ },
}).createMachine({
  id: "session",
  context: { sessionId: null, newResponse: null, wsClients: new Set(), history: null },
  initial: "noSession",
  states: {
    noSession:       { on: { SESSION_NEW_REQUESTED: "creatingSession" } },
    creatingSession: { on: {
      SESSION_NEW_SETTLED: { target: "active", actions: "mintHistory" },
      SESSION_NEW_FAILED:  { target: "noSession" },
    }},
    active: { type: "parallel", states: { /* turnFSM, planSynthFSM */ },
              on: { AGENT_DIED: { target: "noSession", actions: "clearHistory" } } },
  },
});
```

## Implementation Units

- [x] **Unit 0: Install the Stately Claude skill (local dev-environment precondition)**

**Goal:** Run `npx skills add statelyai/skills` in the developer's environment. This installs the `xstate-v5` Claude skill so future state-machine design and review tasks can reference Stately's curated guidance. Not a repo-tracked change; recorded here for repeatability.

**Requirements:** R3

**Dependencies:** None.

**Files:**
- No repo files modified. (Documentation-only unit: the install is part of the local dev setup.)
- Modify: `acp-poc/README.md` — one paragraph in the "developing" section pointing at the skill and the install command, so future contributors know it exists.

**Approach:**
- Run `npx skills add statelyai/skills` from any directory. Confirm the install's stdout reports the `xstate-v5` (and `readme`) skills added.
- Verify installation: `ls ~/.claude/skills/ 2>/dev/null || ls ~/.agents/skills/` should list `xstate-v5` (and/or `readme`). If the skill installed into `~/.agents/skills/` rather than `~/.claude/skills/`, follow the symlink / auto-sync hook described in the [Layer5 blog post on Claude skill install paths](https://layer5.io/blog/engineering/claude-code-skills-not-found-after-npx-install/). Record the path the skill actually installed to in the follow-on commit message.
- The skill is not a runtime dep, so no CI check. Its absence does not break the repo — it just means a contributor doesn't get the v5 design reviewer in their editor.

**Patterns to follow:**
- The one-paragraph README pointer — short, cite the source repo, do not reproduce installation instructions that may drift.

**Test scenarios:**
- Test expectation: none — dev-environment setup, not functional change.

**Verification:**
- `npx skills add statelyai/skills` runs to completion without error.
- The skill directory exists at one of the two documented paths.
- `acp-poc/README.md`'s developing section has the one-paragraph pointer.

- [x] **Unit 1: Add xstate v5 dep on bridge and browser; seed the pros/cons doc**

**Goal:** Install `xstate` v5 as a bridge dependency; add an importmap to `acp-poc/web/index.html` that makes `import { setup, createActor } from 'xstate'` work in the browser without a bundler. Seed `docs/solutions/best-practices/xstate-v5-for-acp-poc-2026-04-22.md` with frontmatter, section headers, and this unit's first entry.

**Requirements:** R2, R7

**Dependencies:** None (can proceed without Unit 0 being verified — the skill is only a dev amenity).

**Files:**
- Modify: `acp-poc/bridge/package.json` — add `"xstate": "^5.x.y"` (exact version pinned at implementation time).
- Modify: `acp-poc/bridge/package-lock.json` — regenerated by `npm install`.
- Modify: `acp-poc/web/index.html` — add a `<script type="importmap">` in `<head>` mapping `"xstate"` to `https://esm.sh/xstate@5.x.y` (exact pin), and switch the existing inline script block's type from `text/javascript` (implicit) to `module`. Verify no other inline script block in the file needs `type="module"` — the current file has exactly one `<script>` block, so this is safe.
- Create: `docs/solutions/best-practices/xstate-v5-for-acp-poc-2026-04-22.md` — frontmatter + section stubs + Unit 1 entry.

**Approach:**
- On the bridge: `cd acp-poc/bridge && npm install xstate@5.x.y --save-exact` (exact pin to prevent surprise upgrades during this branch).
- On the browser: the `importmap` shape is:

```
<script type="importmap">
{
  "imports": {
    "xstate": "https://esm.sh/xstate@5.x.y"
  }
}
</script>
```

  Put it in `<head>` *before* the inline `<script>` block. The inline block gains `type="module"` so ESM `import` is legal. All existing top-level code in the script runs unchanged — `type="module"` is strict mode by default and scopes globals, but the current file has no leaky globals that matter (confirm before landing; the existing `"use strict";` declaration is redundant under module mode but not harmful).
- Seed the pros/cons doc with:
  - Frontmatter matching the shape of `headless-probe-vs-browser-parity-2026-04-22.md` (title, date, tags, frontmatter-style header).
  - Section headers: "Context", "Per-unit entries", "Summary table", "Verdict", "Unresolved questions".
  - First entry (from this unit): *"(Unit 1) XState v5 installs cleanly on both sides of the no-bundler boundary. Bridge gets it from npm like any other dep. Browser gets it from `esm.sh` via an importmap — three new lines in `<head>`, one upgrade of the existing `<script>` to `type=\"module\"`. The concern that 'adding a state-machine lib means introducing a bundler' was unfounded; the 2024-onward ESM-CDN story is good enough. Net cost at this unit: ~15 KB gzipped in the browser, negligible on the bridge."*

**Patterns to follow:**
- `docs/solutions/best-practices/http-sse-vs-websockets-acp-bridge-2026-04-22.md` — the "one entry per unit, summary at the end" shape.
- `acp-poc/bridge/package.json`'s existing exact-or-caret conventions (mirror whatever `hono`, `ws` use today; currently caret — but xstate we pin exact to control for surprise upgrades mid-plan).

**Test scenarios:**
- Happy path: after Unit 1, `npm run dev` in `acp-poc/bridge` starts without new errors. Browser loads at `http://localhost:3001` with a devtools-free network tab showing the new `https://esm.sh/xstate@5.x.y` request resolving 200 on first load (cached afterwards).
- Happy path: in the bridge, a throwaway line `import { setup } from "xstate"` in `src/index.ts` does not throw at startup. (Remove the throwaway line before commit; it's smoke-only.)
- Happy path: in the browser DevTools console, `import("xstate").then(m => console.log(Object.keys(m)))` resolves and logs `setup`, `createActor`, `transition`, `initialTransition`, etc.
- Edge case: offline browser load (or esm.sh blocked by a corp proxy) fails loudly at the `import` — add a one-line pros/cons entry noting this is the ESM-CDN tax and the mitigation (self-host the bundle if it ever becomes a problem; deferred).

**Verification:**
- `npm run dev` from `acp-poc/bridge` starts without new errors and the browser page still loads all thirteen UI flows.
- Pros/cons doc is present at the expected path with the Unit 1 entry.

- [x] **Unit 2: Bridge session lifecycle machine replaces `activeSession`, `sessionNewInFlight`, `session.turnInFlight`, `session.sawRealPlanThisTurn`**

**Goal:** Introduce `acp-poc/bridge/src/machines/session-machine.ts` defining the session lifecycle as a single XState v5 machine (with parallel `turnFSM` + `planSynthFSM` inside `active`). Rewire `index.ts` to own one `sessionActor` from `createActor(sessionMachine).start()` instead of the four cooperating variables.

**Requirements:** R1, R4, R6, R7

**Dependencies:** Unit 1.

**Files:**
- Create: `acp-poc/bridge/src/machines/session-machine.ts` — the machine definition.
- Create: `acp-poc/bridge/src/machines/session-machine.test.ts` — unit tests for state transitions (pure — no WS, no stdio).
- Modify: `acp-poc/bridge/src/index.ts` — replace module-level `activeSession`, `sessionNewInFlight` with a module-level `sessionActor`. Rewire `acpEnsure()`'s callbacks and `handleWsMessage`'s `session/new` / `session/prompt` branches to `.send()` events to the actor and read the actor's current `getSnapshot()` for guards.
- Modify: `docs/solutions/best-practices/xstate-v5-for-acp-poc-2026-04-22.md` — Unit 2 entry.

**Approach:**
- Define the machine using `setup({ types: { context, events }, actions, guards }).createMachine({ ... })`. `context` holds `sessionId: string | null`, `newResponse: unknown`, `history: SessionHistory | null`, `wsClients: Set<WebSocket>`. Events per the topology diagram above.
- `creatingSession` state has a single transition: `on: { SESSION_NEW_SETTLED: { target: "active", actions: "mintSession" }, SESSION_NEW_FAILED: { target: "noSession" } }`. The `mintSession` action assigns `sessionId`, `newResponse`, and instantiates a new `SessionHistory` into `context`.
- `active` is `type: "parallel"` containing `turnFSM` (`idle` / `inFlight`) and `planSynthFSM` (`awaitingSignal` / `realPlanSeen` / `synthAllowed`).
- `active.on.AGENT_DIED` transitions to `noSession` with action `clearSession` that closes `wsClients` and nulls out `sessionId`/`history`/`newResponse`.
- Rewire `handleWsMessage`:
  - `session/new` handler: read `sessionActor.getSnapshot()`. If already in `active`, reply idempotently from `context.newResponse`. If in `creatingSession`, register a one-shot listener: subscribe to the actor, wait for state transition out of `creatingSession`, then reply. If in `noSession`, send `SESSION_NEW_REQUESTED`, issue the stdio call, and on result/error send `SESSION_NEW_SETTLED` / `SESSION_NEW_FAILED` — the subscribed caller replies. The `sessionNewInFlight` Promise guard is replaced by the machine's transition semantics: all concurrent `session/new` callers subscribe to the same state transition.
  - `session/prompt` handler: check `sessionActor.getSnapshot().matches({ active: { turnFSM: "inFlight" } })`. If true, reply `ERR_TURN_IN_FLIGHT`. If false, send `PROMPT_STARTED`, await stdio result, send `PROMPT_SETTLED` in a `finally`.
  - `bridge/get_history` / `bridge/revert`: read `context.history` via `sessionActor.getSnapshot().context.history`. Revert check uses `.matches({ active: { turnFSM: "idle" } })`.
- Rewire `acpEnsure`'s `onNotification`:
  - On `session/update` with `sessionUpdate: "plan"`: `sessionActor.send({ type: "REAL_PLAN_FRAME" })`. The machine transitions `planSynthFSM` from `awaitingSignal` → `realPlanSeen`.
  - On `session/update` with `sessionUpdate: "tool_call_update"`: check `sessionActor.getSnapshot().matches({ active: { planSynthFSM: "realPlanSeen" } })`. If false, synthesize as today.
  - On turn settle: the `session/prompt` handler sends `PROMPT_SETTLED`, which the machine uses to transition both parallel children back to their initial states (`turnFSM → idle`, `planSynthFSM → awaitingSignal`). This replaces the current manual `activeSession.sawRealPlanThisTurn = false` at turn start.
- Rewire `acpEnsure`'s `onDeath`: `sessionActor.send({ type: "AGENT_DIED" })`. The machine's `active → noSession` transition's `clearSession` action closes each `wsClient` with code 1001 and nulls out the session context.
- Rewire `acpEnsure`'s `onAgentRequest` / `onNotification`: wrap the `if (!activeSession) return` guard as `if (!sessionActor.getSnapshot().matches("active")) return`.
- WS connection attach/detach (`wss.on("connection", ...)` and `ws.on("close", ...)`): replace `activeSession.wsClients.add/delete(ws)` with `sessionActor.send({ type: "WS_CLIENT_ATTACHED", ws })` and `...DETACHED`. The machine's context holds the Set; the fan-out helper reads it from `getSnapshot().context.wsClients`.
- Add pros/cons entry: *"(Unit 2) The `sessionNewInFlight` Promise-based concurrency guard collapsed into the machine's `creatingSession` state. Two concurrent `session/new` callers now subscribe to the same actor's state transition out of `creatingSession` — no ad-hoc Promise stashing, no `if (sessionNewInFlight === pending) sessionNewInFlight = null` cleanup dance. Legible. Cost: the `getSnapshot().matches(...)` reads in hot handlers are one extra call per frame vs. reading `activeSession.turnInFlight` directly. Not measurable for PoC traffic. For a production service handling thousands of events per second, one would want to read from an atom or directly cache a boolean."*

**Patterns to follow:**
- `acp-poc/bridge/src/history.ts`'s class-export style: one file, one exported thing, top-of-file comment explaining the design intent.
- XState's own `setup()` idiom — named actions and guards keep the topology readable.
- The existing error code constants (`ERR_NO_SESSION`, `ERR_TURN_IN_FLIGHT`) — reused verbatim; only the source of truth for the guard changes.

**Test scenarios:**
- Happy path: pure machine test — `createActor(sessionMachine).start()`, send `SESSION_NEW_REQUESTED` → state is `creatingSession`. Send `SESSION_NEW_SETTLED` with sessionId `"ses_x"` → state is `active`, `context.sessionId === "ses_x"`.
- Happy path: pure machine test — from `active`, send `PROMPT_STARTED` → matches `active.turnFSM.inFlight`. Send `PROMPT_SETTLED` → back to `active.turnFSM.idle` AND `active.planSynthFSM.awaitingSignal`.
- Edge case: pure machine test — from `creatingSession`, send `SESSION_NEW_FAILED` → state is `noSession`, `context.sessionId` still null.
- Edge case: pure machine test — from `active`, send `AGENT_DIED` → state is `noSession`, `context.history` is null, `wsClients` is empty.
- Edge case: pure machine test — concurrent-creation model: issue `SESSION_NEW_REQUESTED` twice in a row without a settle in between. The second transition is a no-op (the machine stays in `creatingSession`); this is the XState equivalent of "second concurrent caller re-uses the in-flight promise."
- Integration: manual smoke — two browser tabs opened concurrently. Second tab's `session/new` returns the same `sessionId` as the first; no double-mint.
- Integration: manual smoke — refresh mid-turn. `bridge/get_history` returns a snapshot from `context.history`; WS frames continue streaming.
- Integration: manual smoke — kill `opencode` mid-turn. Bridge sends `bridge/agent_died` then WS close 1001. Browser shows the banner. New WS connection attempts after the banner see `noSession` — bridge will accept a fresh `session/new` to restart.
- Error path: WS frame arrives on a WS attached to a session that has since died. `acpEnsure`'s `onNotification` sees `sessionActor.getSnapshot().matches("active") === false` and no-ops. No crash.
- Error path: pure machine test — invalid event in a given state (e.g. `REAL_PLAN_FRAME` while in `noSession`). Machine stays in `noSession`; no exception. XState's default is to ignore unrecognized events; confirm the test asserts no state change.

**Verification:**
- `node --test acp-poc/bridge/src/machines/session-machine.test.ts` passes (node's built-in test runner, matching `history.test.ts`'s style).
- `acp-poc/bridge/src/index.ts`'s module-level state is reduced to `const sessionActor = createActor(sessionMachine).start()` plus `let acp: AcpStdio | null = null`. The `activeSession` / `sessionNewInFlight` module vars are gone.
- Manual smoke covers: new tab → session/new → prompt round-trips → revert → refresh mid-turn → agent death.
- Pros/cons doc has the Unit 2 entry committed.

- [x] **Unit 3: Tool-call status machine (bridge) — pure `transition()` inside `SessionHistory.reduceToolCallUpdate`**

**Goal:** Create `acp-poc/bridge/src/machines/tool-call-machine.ts` defining the pending/in_progress/completed/failed state machine with `completed` and `failed` as terminal (no outgoing transitions). Refactor `history.ts`'s `reduceToolCallUpdate` to advance status via `transition(toolCallMachine, { value: call.status, context: {} }, { type: update.status })` instead of the four `if (!alreadyTerminal)` branches. No public-API change to `SessionHistory`; snapshot shape is identical.

**Requirements:** R4, R5, R6, R7

**Dependencies:** Unit 1.

**Files:**
- Create: `acp-poc/bridge/src/machines/tool-call-machine.ts`
- Modify: `acp-poc/bridge/src/history.ts` — `reduceToolCallUpdate` uses `transition()` from xstate; `rawOutput`, `content`, `error` assignments still happen inside the reducer (those aren't status — they're payload), but all gated on "is the transition legal" instead of `!alreadyTerminal`.
- Modify: `acp-poc/bridge/src/history.test.ts` — existing assertions pass unchanged; add one or two new tests that spell out the "terminal is sticky" invariant through the lens of the machine.
- Modify: `docs/solutions/best-practices/xstate-v5-for-acp-poc-2026-04-22.md` — Unit 3 entry.

**Approach:**
- `tool-call-machine.ts`:

```
// Directional — not implementation:
import { setup } from "xstate";

export const toolCallMachine = setup({
  types: {
    context: {} as {},
    events: {} as
      | { type: "pending" }
      | { type: "in_progress" }
      | { type: "completed" }
      | { type: "failed" },
  },
}).createMachine({
  id: "toolCall",
  context: {},
  initial: "pending",
  states: {
    pending:     { on: { in_progress: "in_progress", completed: "completed", failed: "failed" } },
    in_progress: { on: { completed: "completed", failed: "failed" } },
    completed:   { type: "final" },
    failed:      { type: "final" },
  },
});

export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed";
```

- `reduceToolCallUpdate` reshape (directional):

```
import { transition } from "xstate";
import { toolCallMachine } from "./machines/tool-call-machine.ts";

// For each tool-call-update event:
const nextStatus = update.status as ToolCallStatus | undefined;
if (nextStatus) {
  const [next] = transition(
    toolCallMachine,
    { value: call.status, context: {} },  // a valid snapshot shape for the pure transition API
    { type: nextStatus },
  );
  call.status = next.value as ToolCallStatus;
}
// Payload fields (rawOutput / content / error) use the same "is current status non-terminal?"
// check but asked via isTerminalStatus(call.status) — a tiny helper exported by the machine module.
```

- The helper `isTerminalStatus(s)` is `s === "completed" || s === "failed"`. Alternative: ask the machine whether the current status is a final state (`machine.getStateNodeById(s).type === "final"`). Both work; keep the string check for legibility.
- Rule: changing the *payload* fields (`rawOutput`, `content`, `error`) when the tool call is already terminal remains disallowed, matching today's behavior. Gate these on `!isTerminalStatus(call.status)` (computed *before* the transition), not on the machine's own transition semantics — the machine is about state, not payload.
- Pros/cons entry: *"(Unit 3) The cleanest replacement: four `if (!alreadyTerminal)` guards become one declared transition table. Diff size is a wash (the machine file adds lines that the reducer loses) but the resulting code communicates the invariant at the level a reader can see without reading control flow. Cost: one import at the top of `history.ts`, one indirection in the hot path. Win."*
- Second pros/cons entry: *"(Unit 3) We duplicate the same machine definition inside `acp-poc/web/index.html` in Unit 6 — the no-bundler constraint forbids sharing a file. This is a real cost. Mitigation: the machine is small (4 states, 5 transitions), and its duplication is structurally identical to the existing duplication between `history.ts` and the browser reducer. If this plan adds a second such shared machine, introducing a build step becomes a live question. For one small duplication it's not worth the churn."*

**Patterns to follow:**
- `history.ts`'s existing "top-of-file comment explaining the invariant" pattern — the new machine module gets the same.
- `history.test.ts`'s `node:test` style — one test per invariant, assertions via `node:assert/strict`.

**Test scenarios:**
- Happy path: existing `history.test.ts` "tool call lifecycle transitions to completed" still passes unchanged.
- Happy path: existing "terminal states are sticky" behavior (if covered) still passes.
- Edge case: send `pending → failed → completed`. Final status is `failed`. The machine refuses to transition out of `failed`; the payload fields (`rawOutput`, `content`) from the `completed` event are *not* written (matches today's `!alreadyTerminal`).
- Edge case: send a status the machine doesn't recognize (e.g. `"cancelled"`). The `transition()` call returns the current state unchanged. Assert `call.status` stays at its prior value; no throw.
- Edge case: consistency — `transition()` never emits actions for this machine (the machine has no `actions:` entries). Assert that the `actions` returned array is empty, to catch a future contributor silently adding side effects to this machine.

**Verification:**
- `node --test acp-poc/bridge/src/history.test.ts` passes.
- Bridge smoke test (Unit 2's manual path) still shows tool pills transitioning pending → in_progress → completed in the UI.
- Pros/cons doc has both Unit 3 entries committed.

- [x] **Unit 4: Browser connection lifecycle machine replaces `ws`, `hydrationComplete`, `preHydrationFrames`, `reconnectAttempted`, `state.agentExited`**

**Goal:** Model the browser's WebSocket lifecycle — including hydration, reconnect, and the close-code switch — as an XState v5 machine. The `openWs` / `handleWsClose` / `init` code becomes thin orchestration around the machine; the close-code switch and the one-shot retry logic move into the machine's states and guards.

**Requirements:** R1, R4, R6, R7

**Dependencies:** Unit 1.

**Files:**
- Modify: `acp-poc/web/index.html` — inside the inline `<script type="module">` block, define `connectionMachine` near the top, create an actor, replace `openWs`/`handleWsClose`/the `hydrationComplete` booleans with actor sends and subscriptions. The WebSocket construction itself still happens in a single place (invoked from the machine's `connecting` state via an actor or an `entry` action).
- Modify: `docs/solutions/best-practices/xstate-v5-for-acp-poc-2026-04-22.md` — Unit 4 entries.

**Approach:**
- Machine shape per the topology diagram above. Context holds `ws: WebSocket | null`, `preHydrationFrames: unknown[]`, `retryBudget: 1` (replaces `reconnectAttempted`), `sessionId: string | null`.
- `connecting` state entry action constructs `new WebSocket(...)` and stores it in `context.ws`. Its `on: "open"` (from the websocket's own `open` event, converted to a machine event by an `invoke`d callback-based actor) transitions to `hydrating`. `on: "close"` stays in `connecting` or routes to `exited` depending on whether it happened before `open`.
- `hydrating` state entry action issues the `bridge/get_history` RPC. Its event `HYDRATION_DONE` transitions to `ready`; `HYDRATION_FAILED` transitions to `exited`. During `hydrating`, incoming notification frames route through a `BUFFER_FRAME` event whose action pushes into `context.preHydrationFrames`. On exit of `hydrating` (entry to `ready`), an `onDone` action drains the buffer into `applyFrame`.
- `ready` state handles `WS_CLOSE` with guarded transitions: `{ guard: "isClean1000" }` → leave the state graph (effectively `[*]`); `{ guard: "isAgentDied1001" }` → `exited`; `{ guard: "hasRetryBudget" }` → `reconnectWaiting`; else → `exited`. `WS_CLOSE` on this state also clears `context.ws`.
- `reconnectWaiting` invokes a delay-actor (xstate's built-in `after: { 500: "connecting" }` works here). Entering `connecting` decrements `context.retryBudget`. A successful reconnect (`ready` entered after a fresh `hydrating`) restores `retryBudget` to 1 via an entry action. This matches today's `reconnectAttempted = false` reset.
- `exited` is terminal for the life of the page. The exit banner is rendered off `connectionActor.getSnapshot().matches("exited")`.
- The pending-RPC map (`pendingRpcs`) stays where it is — it's not state the machine needs to own. It *does* need to be failed on close; an `onClose` action on the connection machine walks the map and rejects all entries (same behavior as today's `handleWsClose`). One place, one clear semantic.
- The `bridge/agent_died` *notification frame* handler still sets some equivalent of `state.agentExited = true` in the browser's content state, but the canonical flag for "should the banner show?" becomes `connectionActor.getSnapshot().matches("exited")`. `state.agentExited` is retired. `render()` queries the actor snapshot.
- Pros/cons entry: *"(Unit 4) The browser `handleWsClose` 60-line switch becomes four guarded transitions in the machine. The `reconnectAttempted` boolean becomes `context.retryBudget: number` (0/1), which trivially generalizes to a retry count if we ever want more than one attempt. The `preHydrationFrames` array becomes context-local to `hydrating` — it can't leak across state changes. Reviewer tax dropped. Cost: the machine definition is ~50 lines that didn't exist before; net lines are roughly break-even, but readability is not."*
- Pros/cons entry: *"(Unit 4) `openWs` changes shape: instead of returning a Promise that resolves on first `open`, it's invoked as a side effect of entering the `connecting` state. The caller in `init()` now starts the actor and waits on a state transition (via `actor.subscribe` or a one-shot `actor.toPromise` helper). This is the place XState asks the most of you — you trade 'sequential async code' for 'state-based orchestration' — and it's also the place you get the most back."*

**Patterns to follow:**
- The actor snapshot `.matches("state")` idiom reads the same as the bridge's Unit 2 guards. Consistency helps.
- `reactive` view: keep `render()` a pure view over `(state, connectionMachineSnapshot, turnMachineSnapshot)`. No new rendering logic; just new sources of truth.

**Test scenarios:**
- Happy path (pure machine test, new `acp-poc/web/connection-machine.test.html` or inline in a DevTools-console-runnable test — no browser unit test framework exists in this repo): initial → `connecting`. Send `WS_OPEN` → `hydrating`. Send `HYDRATION_DONE` → `ready`.
- Happy path: from `ready`, send `WS_CLOSE { code: 1000 }` — state leaves the graph (e.g. transitions to a terminal `closed` state; we add one explicitly so the graph is closed).
- Happy path: from `ready`, send `WS_CLOSE { code: 1001 }` → `exited`. Banner shows.
- Edge case: from `ready`, send `WS_CLOSE { code: 1006 }` with budget 1 → `reconnectWaiting`. After 500ms → `connecting` with budget 0. Send `WS_CLOSE` again → `exited` (budget guard fails).
- Edge case: from `reconnectWaiting`, the `after: 500` fires and the reconnect succeeds; `ready`'s entry action resets `retryBudget` to 1.
- Edge case: `BUFFER_FRAME` sent during `hydrating` accumulates; on entry to `ready` the buffer drains in order. Assert that the reducer `applyFrame` sees them in insertion order.
- Integration (manual smoke): kill the bridge and restart it within 400ms. The browser sees `1006`, transitions to `reconnectWaiting`, reconnects on the timer, hydrates, continues. "[reconnected]" meta line appears once, as today.
- Integration (manual smoke): kill the bridge and leave it dead. Browser sees `1006`, transitions to `reconnectWaiting`, fires the 500ms timer, enters `connecting`, immediately fails (bridge is dead), enters `exited`. Banner shows.
- Integration (manual smoke): `Ctrl-C` the bridge cleanly. Bridge sends `bridge/agent_died` then WS close 1001. Browser enters `exited` directly. Banner shows; no reconnect attempted.

**Verification:**
- All thirteen of plan 001's UI requirements smoke-test successfully against the refactored browser.
- DevTools console `connectionActor.getSnapshot().value` reports a legal machine value at every moment of the smoke tests (`"connecting"`, `{ hydrating: ... }`, `"ready"`, `"reconnectWaiting"`, `"exited"`).
- Pros/cons doc has the Unit 4 entries committed.

- [x] **Unit 5: Browser turn machine replaces `state.turnInFlight` and `state.streamingThoughtActive`**

**Goal:** Model the browser's single-turn lifecycle as a small machine: `idle` → `inFlight` → (`cancelling` →)? → `idle`. Retire the two booleans. `render()` queries the turn machine for Send/Cancel button enablement and for the status-pill visibility.

**Requirements:** R1, R4, R6, R7

**Dependencies:** Unit 4 (so the browser is already machine-aware and the patterns for rendering off actor snapshots are established).

**Files:**
- Modify: `acp-poc/web/index.html` — define `turnMachine` and `turnActor`. Rewire the Send button click handler to `turnActor.send({ type: "PROMPT_SUBMITTED" })` and await on the RPC as today; send `{ type: "PROMPT_SETTLED" }` in the `finally`. Cancel button sends `{ type: "CANCEL_REQUESTED" }`. Remove `state.turnInFlight` and `state.streamingThoughtActive` from the `state` object; route references through the turn machine's snapshot (or keep a derived `streamingThoughtActive` via a selector over the reducer).
- Modify: `docs/solutions/best-practices/xstate-v5-for-acp-poc-2026-04-22.md` — Unit 5 entry.

**Approach:**
- `turnMachine`: context is empty (or holds `streamingThoughtActive: boolean` — see below). States are `idle`, `inFlight`, `cancelling` (which still awaits `PROMPT_SETTLED` — cancel is a request, not a synchronous reset).
- Decision: keep `streamingThoughtActive` inside the machine's `inFlight` sub-states (`accumulatingThought` / `accumulatingMessage`). Alternative: leave it as a reducer-level flag. Cleaner version: two sub-states of `inFlight`, with the `agent_thought_chunk`/`agent_message_chunk` reducer sending `THOUGHT_SEEN`/`MESSAGE_SEEN` events to the turn machine. Pick the two-sub-states version; it's exactly one more state each and fully removes `streamingThoughtActive` from the global state object.
- `render()` derives button enabledness from both machines: `sendBtn.disabled = connectionActor.getSnapshot().matches("exited") || !turnActor.getSnapshot().matches("idle")`. Same for `cancelBtn`.
- Subscribe both actors to `render` via `actor.subscribe(render)`. Each transition triggers a re-render, same as today's ad-hoc `render()` calls after state mutations. Remove the manual `render()` calls at the end of event handlers that no longer need them (machine subscribers take over).
- Pros/cons entry: *"(Unit 5) Two-state machine feels like overkill for 'is a turn in flight'. It's worth it for one reason: the button-disabled logic now queries one place (the machine), not two (`state.turnInFlight` && `state.agentExited`). When the team inevitably adds a 'Stop' button or a queued-turn feature, the machine grows one state; the old implementation would need another boolean. Pro: declarative future-proofing. Con: on day one, the machine carries 50 lines that a boolean carried in 1. This is where the library's cost is most visible."*

**Patterns to follow:**
- The Unit 4 machine-subscribe pattern — `actor.subscribe(render)` is the right place to centralize renders, not per-handler `render()` calls.

**Test scenarios:**
- Happy path (DevTools console): `turnActor.getSnapshot().value === "idle"` on page load. Click Send → `"inFlight"`. Await completion → back to `"idle"`.
- Happy path: click Cancel mid-turn → state becomes `"cancelling"`. The bridge's `session/cancel` ACP response eventually arrives as the `session/prompt` resolves with `stopReason=cancelled`. State transitions back to `"idle"`.
- Edge case: click Send while `connectionActor` is in `exited` — the Send button is disabled. Assert: the click does nothing; the turn machine does not transition (because there's no `PROMPT_SUBMITTED` event delivered).
- Edge case: click Cancel while `idle` — button is disabled; no event delivered; machine stays `idle`.
- Integration (manual smoke): full plan 001 row-12 test (cancel mid-turn) works. Tool pills stop updating; status pill disappears; Send re-enables.

**Verification:**
- DevTools console `turnActor.getSnapshot().value` reports only legal values across a smoke run (including a mid-turn cancel).
- `state.turnInFlight` and `state.streamingThoughtActive` are no longer referenced anywhere in `index.html`.
- Pros/cons doc has the Unit 5 entry committed.

- [x] **Unit 6: Tool-call status machine (browser) — mirror Unit 3's bridge machine**

**Goal:** Duplicate the `toolCallMachine` definition inside `acp-poc/web/index.html` (keeping the no-bundler constraint) and use `transition()` from the imported `xstate` package to advance `tc.status` in the browser reducer. Retire the implicit "terminal is sticky" logic in `applySessionUpdate`'s tool-call-update branch, which mirrors `history.ts`'s today.

**Requirements:** R1, R4, R5, R6, R7

**Dependencies:** Unit 3 (for the shape of the machine), Unit 5 (the browser is actor-aware).

**Files:**
- Modify: `acp-poc/web/index.html` — define `toolCallMachine` with the same shape as `bridge/src/machines/tool-call-machine.ts`. Replace the browser's `applyToolCallUpdate` (or equivalent) terminal-sticky logic with `transition()` calls.
- Modify: `docs/solutions/best-practices/xstate-v5-for-acp-poc-2026-04-22.md` — Unit 6 entry.

**Approach:**
- Copy-paste the machine definition from `tool-call-machine.ts` into the browser script. Add a `// MIRROR: see acp-poc/bridge/src/machines/tool-call-machine.ts — keep in sync.` comment above it. This is the same pattern `history.ts`'s top-of-file comment uses for its mirroring with the browser reducer.
- The reducer call site transforms identically to Unit 3's.
- Pros/cons entry: *"(Unit 6) Confirmed what Unit 3 predicted: the duplicated machine is 12 lines, trivially grep-able, and any drift is an assertion failure in a manual smoke test (tool pill doesn't flip to failed). The cost of duplication is lower than the cost of introducing a bundler for this one file. We noted it, we paid it, we move on. The real takeaway: with XState, the shared-definition problem is a *file-sharing* problem, not a *library* problem. If and when this codebase adopts a bundler, the shared machine modules are a first win."*

**Patterns to follow:**
- The existing mirror-comment between `history.ts` and `web/index.html`'s `applyFrame`.

**Test scenarios:**
- Happy path: manual smoke — a tool call goes `pending → in_progress → completed`, pill flips at each step in the UI. Identical to today.
- Edge case: manual smoke — a tool call goes `pending → failed`, then a stale `completed` frame arrives. UI stays on `failed` (terminal sticky). Identical to today.
- Integration: plan 001's row-4 (tool `failed` state) test passes.

**Verification:**
- Manual smoke shows tool pills transitioning identically to the current (feat/websocket-implementation) tip.
- Pros/cons doc has the Unit 6 entry committed.

- [x] **Unit 7: Finalize pros/cons doc, update README, mark plan completed**

**Goal:** Roll the incremental entries into a coherent pros/cons document mirroring the shape of the WS plan's `http-sse-vs-websockets-acp-bridge-2026-04-22.md`. Update `acp-poc/README.md` with a one-paragraph pointer. Mark this plan `status: completed`.

**Requirements:** R7

**Dependencies:** Units 1–6.

**Files:**
- Modify: `docs/solutions/best-practices/xstate-v5-for-acp-poc-2026-04-22.md` — add Summary table, Verdict, Unresolved questions; integrate per-unit entries into a narrative flow.
- Modify: `acp-poc/README.md` — one paragraph noting the state-machine refactor and pointing at the doc.
- Modify: `docs/plans/2026-04-22-003-refactor-xstate-state-machines-plan.md` — mark `status: completed`.

**Approach:**
- Summary-table rows: `Session lifecycle representation`, `Turn representation (browser)`, `Turn representation (bridge)`, `Tool-call status enforcement`, `Reconnect / hydration orchestration`, `Duplicated logic across bridge/web`, `Bundle size (browser)`, `Reviewer legibility`, `Test affordances`. Columns: `Before (plan 002)`, `After (plan 003)`, `Net difference`.
- Verdict: one paragraph on whether this was worth it for the ACP PoC specifically. Shape: "For a system of this size, the replacement paid for itself on Unit 2 alone (the `sessionNewInFlight` collapse) and again on Unit 4. Units 5 and 6 are marginal gains but cost nothing. The real result: when a future plan adds a permissions machine, a queued-turns feature, or a 'cancel with retry', the next contributor extends a declarative graph, not another cooperating boolean."
- Unresolved questions / future work:
  - Stately Inspect devtools integration (deferred per scope).
  - Permission-request lifecycle as its own machine.
  - `plan-synth` machine candidacy.
  - Adopting a bundler to remove browser/bridge machine duplication.
- `acp-poc/README.md` gains a paragraph in the same section that plan 002 updated, pointing at the comparison doc.

**Patterns to follow:**
- `docs/solutions/best-practices/http-sse-vs-websockets-acp-bridge-2026-04-22.md` as the finalized shape.

**Test scenarios:**
- Test expectation: none — documentation-only unit.

**Verification:**
- A colleague reading the pros/cons doc cold can answer "should we use XState for an ACP-adjacent PoC?" in a specific context without reading the diff.
- `acp-poc/README.md`'s relevant section has the one-paragraph pointer.
- This plan's frontmatter is `status: completed`.

## System-Wide Impact

- **Interaction graph**: `acp-poc/bridge/src/index.ts` loses module-level `activeSession`, `sessionNewInFlight` and gains module-level `sessionActor`. `SessionHistory` gains one import from `machines/tool-call-machine.ts`. `acp-poc/web/index.html` gains importmap + two machine actors (`connectionActor`, `turnActor`) + one duplicated machine definition. `acpEnsure`'s stdio callbacks continue to be the only translation point between stdio and the in-bridge frame stream; they now send events to `sessionActor` instead of mutating booleans.
- **Error propagation**: unchanged at the wire. JSON-RPC error codes (`ERR_NO_SESSION`, `ERR_TURN_IN_FLIGHT`, `ERR_SERVER`, `ERR_INVALID_PARAMS`) are still the surface. The *source of the guard* that emits them moves from `if (!activeSession)` to `if (!sessionActor.getSnapshot().matches("active"))`. The error objects the browser sees are byte-identical.
- **State lifecycle risks**:
  - *Session machine in `creatingSession` when a frame arrives from stdio*: today's equivalent ("`activeSession === null` so drop the frame") is preserved — `acpEnsure`'s handlers check `matches("active")` before fanning out. Pre-`active` stdio traffic during `session/new` is dropped exactly like today.
  - *Turn machine and connection machine getting out of sync*: `session/prompt` handlers gate on both. If the connection is `reconnectWaiting`, the Send button is disabled and the turn machine can't advance.
  - *Hydration buffer leaking into a state that doesn't expect it*: the buffer is context-local to `hydrating`; entering `exited` clears it via an entry action, not by a separate `preHydrationFrames.length = 0` assignment in a close handler.
- **API surface parity**: no change. `bridge/get_history`, `bridge/revert`, the `-32010`/`-32011`/`-32602` error codes, the close codes 1000/1001 — all unchanged.
- **Integration coverage**: plan 001's thirteen UI requirements are the integration gate. The pros/cons doc's "Verdict" section doesn't land until every row has been manually re-exercised.
- **Unchanged invariants**:
  - `acp-poc/bridge/src/acp-stdio.ts` is still not touched.
  - `acp-poc/bridge/src/history.ts`'s `snapshot()` return shape is unchanged (JSON-cloneable, synchronous). Status is still a string; the machine that governs its transitions is invoked via a pure transition, not stored.
  - `acp-poc/bridge/src/plan-synth.ts` is unchanged (still a pure function).
  - `acp-poc/bridge/src/probe.ts` / `probe-write.ts` / `verify-stdio.ts` are unchanged — they drive the wire, which is unchanged.
  - The thirteen UI requirements' disposition table in `acp-poc/README.md` is unchanged.

## Risks & Dependencies

| Risk | Mitigation |
|------|------------|
| `esm.sh/xstate@5` has a transient outage or blocks on a corp proxy, breaking the browser | Pin an exact version. Pros/cons doc calls this out; mitigation if it ever bites is to self-host the UMD bundle. Not a production path. |
| `type="module"` on the inline script block changes execution semantics (deferred, scoped) enough to break existing code | The file has exactly one `<script>` block today; `"use strict"` is already on. The test is manual — load the page and watch for `ReferenceError`s in DevTools. Fix any globals that broke at the call site; none are expected. |
| `sessionActor.getSnapshot().matches(...)` in hot frame handlers is slower than reading a boolean | For PoC traffic (dozens of frames per turn), unmeasurable. Pros/cons doc notes this as a production consideration, not a PoC blocker. |
| The machine's parallel sub-state syntax is unfamiliar to a reviewer | Unit 2's tests exercise the sub-states exhaustively. The mermaid state diagram at the top of this plan is the intended reading aid; it lives in the pros/cons doc after landing. |
| Two concurrent `session/new` callers racing on `creatingSession` don't behave identically to the old `sessionNewInFlight` Promise | Unit 2's test explicitly covers this case. The replacement is semantically equivalent: both callers end up attached to the same session once `creatingSession → active` fires. |
| Copy-pasting the tool-call machine into `index.html` drifts from the bridge version | Mirror-comment (Unit 6) names the file. Any drift shows up as a tool pill not updating during smoke tests. History.ts / browser-reducer duplication has this same risk today and has held up; the machine is smaller still. |
| Browser turn-machine sub-state (`accumulatingThought` / `accumulatingMessage`) transitions trigger re-renders on every chunk | They do today via direct boolean flips — same cost. If it shows up as jank, debounce at the subscribe level. Deferred — not expected at PoC scale. |
| XState's `transition()` API signature changes in a minor 5.x release | We pin exact in Unit 1. Doc pinpoints the pros/cons entry if a future minor regresses this. |
| A contributor adds a new tool-call status (e.g. `"cancelled"`) and forgets to update both machine copies | Manual smoke test catches it; v5's `setup().createMachine` makes the event-type union a TypeScript compile error on the bridge, so at least one side fails typecheck. Browser side has no typechecker — but the pros/cons doc mentions this as "the cost we accept for no-bundler." |

## Documentation / Operational Notes

- One new long-lived doc: `docs/solutions/best-practices/xstate-v5-for-acp-poc-2026-04-22.md`. Seeded in Unit 1, grows through Units 2–6, finalized in Unit 7.
- `acp-poc/README.md` gains one paragraph in the existing "UI requirements verdict" / "developing" sections pointing at the new doc and noting the Unit 0 `npx skills add statelyai/skills` dev-setup step.
- No monitoring, no rollout, no feature flags — local PoC.
- `opencode.log` / bridge stderr output is unchanged by default. If `DEBUG=1` is set, Unit 2's and Unit 4's implementations may emit one extra line per machine transition; not landing with any other `DEBUG` convention changes.

## Sources & References

- **Predecessor plan (WS port):** [docs/plans/2026-04-22-002-refactor-websocket-transport-plan.md](2026-04-22-002-refactor-websocket-transport-plan.md)
- **Origin plan (thirteen UI requirements):** [docs/plans/2026-04-22-001-feat-acp-ui-requirements-plan.md](2026-04-22-001-feat-acp-ui-requirements-plan.md)
- **WS pros/cons doc (shape to mirror):** [docs/solutions/best-practices/http-sse-vs-websockets-acp-bridge-2026-04-22.md](../solutions/best-practices/http-sse-vs-websockets-acp-bridge-2026-04-22.md)
- **ACP PoC viability report:** [acp-poc/README.md](../../acp-poc/README.md)
- **Relevant bridge files:** `acp-poc/bridge/src/index.ts`, `acp-poc/bridge/src/history.ts`, `acp-poc/bridge/src/plan-synth.ts`, `acp-poc/bridge/src/history.test.ts`
- **Relevant browser file:** `acp-poc/web/index.html`
- **XState v5 documentation hub:** https://stately.ai/docs/xstate
- **XState setup() API:** https://stately.ai/docs/setup
- **XState machines:** https://stately.ai/docs/machines
- **XState TypeScript guidance:** https://stately.ai/docs/typescript
- **XState pure transitions (`transition()` / `initialTransition()`):** https://stately.ai/docs/transitions
- **XState actors and `createActor()`:** https://stately.ai/docs/actors
- **XState v4 → v5 migration notes (reviewer context):** https://stately.ai/docs/migration
- **statelyai/skills (source of the `xstate-v5` Claude skill):** https://github.com/statelyai/skills
- **Claude skill install path note:** https://layer5.io/blog/engineering/claude-code-skills-not-found-after-novx-install/
