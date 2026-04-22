---
title: XState v5 for ACP PoC state management — pros, cons, and what cost a line
date: 2026-04-22
category: best-practices
module: acp-poc
problem_type: best_practice
component: state_management
severity: low
applies_when:
  - "Deciding whether to adopt a state-machine library for a small-to-medium interactive app"
  - "Managing cross-process state (bridge + browser) where ad-hoc boolean flags are multiplying"
  - "Hot paths mix lifecycle (session, connection) with content reducers (history, messages)"
  - "Working without a frontend bundler and wondering if a state-machine library is still viable"
tags:
  - xstate
  - state-machines
  - statecharts
  - refactor
  - acp-poc
  - websocket
  - reducers
related_components:
  - acp-poc/bridge
  - acp-poc/web
---

# XState v5 for ACP PoC state management — pros, cons, and what cost a line

## Context

This document captures what it's like to adopt [XState v5](https://stately.ai/docs/xstate) on top of an ACP PoC whose transport layer and state model had grown via two prior plans (the ACP UI-requirements plan 001, the WebSocket port plan 002). At the time of writing, the refactor plan is `docs/plans/2026-04-22-003-refactor-xstate-state-machines-plan.md`; each entry below names the implementation unit it came from so a reader can trace a decision back to the code change that produced it.

The goal is the same as the [HTTP+SSE vs WebSockets pros/cons doc](./http-sse-vs-websockets-acp-bridge-2026-04-22.md): not "XState is better" or "XState is worse", but *"here is what adopting XState v5 actually cost and saved on a real PoC of this shape."*

## Per-unit entries

*(This section grows as each unit lands. Finalized in Unit 7 with a summary table and verdict.)*

### Unit 1 — Installation cost on both sides of the no-bundler boundary

XState v5 installs cleanly on both sides of the no-bundler boundary. The bridge gets it from npm like any other dep (`xstate@5.30.0`, exact pin to prevent surprise upgrades during the branch). The browser gets it from `esm.sh` via an importmap — three new lines in `<head>`, one upgrade of the existing `<script>` to `type="module"`.

The concern "adding a state-machine library means introducing a bundler" was unfounded. The 2024-onward ESM-CDN story is good enough that a no-bundler PoC can consume a modern ESM-published TS library without ceremony. For reference, the importmap shape is:

```html
<script type="importmap">
{
  "imports": {
    "xstate": "https://esm.sh/xstate@5.30.0"
  }
}
</script>
```

After this change both sides write `import { setup, createActor } from 'xstate'`, which matters more than it looks — it means the reader can move between `bridge/src/` TS and `web/index.html` inline JS without mentally re-mapping import paths.

**Net cost at this unit:** ~15 KB gzipped added to browser page load (cached after first visit). Negligible on the bridge (Node resolves it from node_modules). No bundler introduced.

**Known limitation:** if `esm.sh` is ever unreachable (outage, corp proxy), the browser page breaks at the `import` line. Mitigation if it bites: self-host the ESM bundle served from the same origin. Not worth doing preemptively for a local PoC.

### Unit 2 — The bridge session lifecycle collapse

Four cooperating module-level variables — `activeSession: Session | null`, `sessionNewInFlight: Promise | null`, `session.turnInFlight: boolean`, `session.sawRealPlanThisTurn: boolean` — collapsed into one `sessionActor` whose machine is 130 lines including the top-of-file comment. The three substantive wins:

1. **The `sessionNewInFlight` Promise-based concurrency guard disappeared.** Two concurrent `session/new` callers now land in the same behavior not by awaiting the same stashed Promise, but by observing the same `creatingSession → active` transition on the actor. The new `waitForSessionState(predicate)` helper is 15 lines; the Promise-plus-cleanup dance it replaces was ~30 lines spread across three code paths (entry, success, failure). The legibility gain is larger than the line-count gain because the machine's state *name* describes what the Promise was standing in for.
2. **Plan-synth gating became a parallel sub-state.** `sawRealPlanThisTurn: boolean` was the kind of flag you had to read three handlers to understand — it got set in one callback, read in another, and reset in a third. The `planSynthFSM` parallel child (`awaitingSignal` / `realPlanSeen`) makes the two transitions declaratively visible: `REAL_PLAN_FRAME` flips to `realPlanSeen`; `PROMPT_SETTLED` resets to `awaitingSignal`. The reset-at-turn-boundary is automatic because the parallel child shares the `active` state's lifetime.
3. **Agent death clears the whole tree atomically.** The old `onDeath` had to null out `activeSession` and implicitly rely on the absence of a session to mean "all sub-flags are now invalid." The machine's `active → noSession` transition runs a single `clearSession` action that resets every context field. "Turn in flight after agent death" is no longer representable.

**Cost:** every hot-path handler that previously read `activeSession.turnInFlight` now calls `sessionActor.getSnapshot().matches({ active: { turnFSM: "inFlight" } })`. That's an object allocation per read. For PoC traffic this is unmeasurable; for a production service handling thousands of frames per second the snapshot reads would be worth caching at the handler level, or reading from a dedicated shadow variable updated by a machine subscription. Noted, not optimized.

**Test affordances:** the machine has its own test file (`src/machines/session-machine.test.ts`, 11 cases) that exercises every declared transition without spinning up a WebSocket or stdio subprocess. Previously, covering the equivalent behaviors required end-to-end smoke tests because the flags' interactions were load-bearing and hard to exercise in isolation. This is the single biggest win of the refactor: we now have unit-test-level confidence in concurrency-sensitive invariants that were previously only smoke-tested.

### Unit 3 — Tool-call status machine via pure-function transitions

The four `if (!alreadyTerminal)` guards inside `reduceToolCallUpdate` collapsed to one call into `advanceToolCallStatus(current, nextStatus)`, which restores a one-shot actor from a persisted snapshot, sends the event, reads the resulting value, and stops the actor. The machine's declared `type: "final"` on `completed` and `failed` is now the sole source of truth for the sticky-terminal rule.

**What it cost.** XState v5's `transition()` function requires an internal `machine` reference on its input snapshot, so a hand-constructed `{ value: "pending", context: {} }` object doesn't work — `transition()` throws on access. The working pattern is `createActor(machine, { snapshot: persistedShape }).start()`, which is slightly more ceremonial but stays synchronous and side-effect-free. We pay ~8 lines of helper for a capability the pure `transition()` promised in one — a small gap between the docs and the reality. Worth it, but worth noting.

**Snapshot shape gotcha.** The `PersistedSnapshot` type for v5 state-machine actors has two variants: `{ status: "active", ... }` without an `output` field, and `{ status: "done", ... }` with `output: undefined` and `error: undefined` required. TypeScript enforces both — our helper builds the right shape based on whether the current status is terminal.

**What it won.** The terminal-sticky invariant now lives in one declared place (`completed: { type: "final" }`, `failed: { type: "final" }`). Adding a future status (e.g., `cancelled`) is a two-line machine edit instead of a four-site `!alreadyTerminal` re-audit. Two new tests pin the invariant down in both directions (`terminal is sticky in the other direction`, `unknown tool_call_update status is dropped`). Payload fields (`rawOutput`, `content`, `error`) still use an explicit `!alreadyTerminal` check — those aren't status, they're the call's observable payload, and they belong in the reducer proper.

**Duplication acknowledged, not resolved.** The browser duplicates this machine in Unit 6 because the no-bundler constraint forbids cross-directory imports. The machine definition is twelve lines; duplication is trivially grep-able. If this codebase grows a second such shared machine, introducing a build step becomes worth revisiting.

### Unit 4 — Browser connection lifecycle machine

The 60-line `handleWsClose` close-code switch, plus three module-level booleans (`hydrationComplete`, `reconnectAttempted`, `state.agentExited`) and one free-floating `preHydrationFrames` array, collapsed into one XState machine with six states and four guarded transitions. Notable wins:

- **Close-code policy is declarative.** `ready.on.WS_CLOSE` is an array of guarded transitions: `isCode1000 → closed`, `isCode1001 → exited`, `hasRetryBudget → reconnectWaiting`, fallback → `exited`. A reviewer sees every branch at once instead of stepping through an `if/else` ladder.
- **Hydration buffer lifetime is state-scoped.** `preHydrationFrames` lives in the `hydrating` state's context; entry into `ready` drains it via a declared action (`drainBuffer` then `clearBuffer`). The "forget to clear the buffer on error" footgun is structurally removed because the buffer is cleared by `hydrating`'s `entry` action every time the state is entered, not by a scattered `preHydrationFrames.length = 0` assignment.
- **Reconnect budget generalizes trivially.** `reconnectAttempted: boolean` became `context.retryBudget: number`. Going from one attempt to N is a context-init change; the `hasRetryBudget` guard doesn't care about the exact number. The "reset budget on successful reconnect" behavior is an `entry: "resetBudget"` action on `ready` — same line count, but the reason it's there is visible.
- **The 500ms reconnect delay is built in.** `reconnectWaiting.after: { 500: "connecting" }` replaces `setTimeout(() => openWs()...)`. No manual timer id to track, no memory leak if the component remounts. XState owns the delay.

**What cost ceremony.** Orchestration flipped from imperative (`async function init()` with sequential `await`s) to reactive (an `onStateChange` subscriber that drives side effects on entry to each state). On day one, this feels more indirect — "where does hydration get called from?" is no longer a stack trace; it's "the subscriber fires `doHydrate` on entry to `hydrating`." After one build-up we found the pattern easier: `init()` no longer has to know whether it's the initial bring-up or a reconnect; `doHydrate` checks `state.sessionId` and dispatches accordingly. The inversion pays off the second time it's exercised.

**What cost a line.** The `onStateChange` helper (~10 lines) exists because the default `actor.subscribe` fires on every event including context-only `assign` updates; we only want a callback on state-value transitions. Not surprising; worth one helper.

**Test affordances.** We did not add a dedicated browser connection-machine test file in this plan — browser tests in this PoC run manually via the page. The machine *is* unit-testable in the same way the bridge's session machine is; a future plan should extract it into a testable module.

### Unit 5 — Browser turn machine

`state.turnInFlight` and `state.streamingThoughtActive` retired. The turn machine is three states (`idle`, `inFlight`, `cancelling`) plus two sub-states of `inFlight` (`accumulatingThought`, `accumulatingMessage`) that track which chunk-kind is currently flowing. Sub-states are a tiny thing — but they moved a piece of state out of the reducer (`state.streamingThoughtActive`) and into a machine where "the transition from thought to message and back" is declared.

The concrete payoff: `state.streamingThoughtActive = false` no longer appears at four write sites in the reducer. A future `state.streamingUserInputActive` doesn't get added as a fifth boolean — it's a fifth sub-state.

**Day-one overhead.** The turn machine is about 35 lines including comments. The booleans it replaced were 4 write sites and 1 read site. Roughly break-even on lines. The win is forward-looking: the declarative shape is easier to grow.

### Unit 6 — Browser tool-call machine mirror

Copy-paste of the bridge machine plus the `advanceToolCallStatus` helper, annotated with `// MIRROR: see acp-poc/bridge/src/machines/tool-call-machine.ts — keep in sync.`. The browser reducer's `applyToolCallUpdate` now advances status through the machine; payload (content, error) still uses the `isTerminalToolStatus` helper directly (same split as the bridge).

The duplication cost is exactly what Unit 3 predicted: twelve lines of machine, six lines of helper, one comment pointing at the source-of-truth file. The alternative — a build step that lets us share `tool-call-machine.ts` directly — would be a larger change than the duplication itself. Noted and accepted.

## Summary table

| Dimension | Before (plan 002 tip) | After (plan 003 tip) | Net difference |
|---|---|---|---|
| Session lifecycle representation | 4 cooperating module-level vars (`activeSession`, `sessionNewInFlight`, `session.turnInFlight`, `session.sawRealPlanThisTurn`) | One `sessionActor` with hierarchical + parallel states | Illegal states unrepresentable; race mitigation is a state, not a stashed Promise |
| Turn representation (browser) | Two booleans (`state.turnInFlight`, `state.streamingThoughtActive`) | `turnActor` with `idle/inFlight/cancelling` + two sub-states | Declarative button enablement, extensible without new booleans |
| Turn representation (bridge) | `session.turnInFlight: boolean` + reset-at-turn-start for `sawRealPlanThisTurn` | `turnFSM` + `planSynthFSM` parallel children of `active` | Turn and plan-synth gating reset automatically at `PROMPT_SETTLED` |
| Tool-call status enforcement | 4 × `if (!alreadyTerminal)` guards in both reducers | `advanceToolCallStatus()` → machine with `type: "final"` terminals | Invariant declared in one place per side; new statuses are two-line edits |
| Reconnect / hydration orchestration | `let hydrationComplete`, `let reconnectAttempted`, `preHydrationFrames[]`, 60-line close switch | `connectionActor` with `connecting/hydrating/ready/reconnectWaiting/exited/closed` and guarded `WS_CLOSE` transitions | Close-code policy visible at a glance; buffer lifetime scoped to state |
| Duplicated logic across bridge/web | Reducer duplication only | Reducer duplication + small tool-call machine duplication (~18 lines) | Same class of duplication, tagged with `MIRROR:` comments |
| Bundle size (browser) | None (no state library) | ~15 KB gzipped (xstate@5.30.0 via `esm.sh`) | Cache-friendly CDN import; no bundler introduced |
| Reviewer legibility | Boolean flag interactions inferred from reading call sites | State-chart diagrams rendered from declared machines | Transitions are declared, not inferred |
| Test affordances | Concurrency invariants only exercised via end-to-end smoke | Pure machine tests cover every declared transition in isolation | 11 new bridge machine tests; 2 new sticky-terminal tests for history |

## Verdict

For a system of this size — one bridge, one browser, two prior plans' worth of accumulated state — **the refactor paid for itself on Unit 2 alone**. The `sessionNewInFlight` Promise-based concurrency interlock that plan 002 added was a load-bearing mitigation for a race that the machine makes structurally impossible. Collapsing it into the `creatingSession` state and a 15-line `waitForSessionState` helper was an unambiguous improvement — fewer lines, clearer semantics, unit-testable in isolation.

Unit 4 was the second clear win: the browser's close-code switch and hydration-buffer logic became declarative. Unit 3's pure-transition pattern turned the terminal-sticky rule into a one-line `type: "final"` declaration. Units 5 and 6 are marginal — they each net roughly zero on line count but remove an entire class of future bugs (forgetting to reset a boolean, adding a fifth status and missing a guard).

The costs are real but small: one ~15 KB dependency in the browser, a shift from imperative-async to reactive-subscriber orchestration on the browser side, and the ongoing tax of duplicating one machine definition across the bridge/browser boundary because of the no-bundler constraint. None of these rose to the level of a reason-not-to-adopt.

**When this makes sense.** A codebase with 3+ cooperating booleans, or any concurrency interlock implemented via a stashed Promise, or any "terminal state is sticky" rule distributed across `if` guards — these are exactly the patterns XState flattens. A CRUD app with one `loading: boolean` does not need a state-machine library.

**When it would not have been worth it.** If the PoC had stopped at plan 001's HTTP+SSE transport, the state model was simple enough that plain flags sufficed. It was plan 002's `sessionNewInFlight` addition and plan 001's implicit reconnect/hydration interlock that pushed us into the territory where the library earned its keep.

## Unresolved questions flagged for future work

- **Stately Inspect devtools integration.** The [@statelyai/inspect](https://stately.ai/docs/inspector) package gives a live visualization of every actor's state. Useful for debugging; requires a dev-mode gate and adds a dependency. Deferred.
- **Permission-request lifecycle as its own machine.** Today `history.ts` holds pending permissions in a `Map`, and one WS connection-time loop replays them. The lifecycle `open → replayed → resolved` is a candidate for a small machine. Not worth folding into this plan.
- **`plan-synth` machine candidacy.** Currently a pure function. Converting to a statechart *might* improve legibility around "tool input only" vs "tool output available" transitions, but the pain isn't there yet.
- **Adopting a bundler to remove browser/bridge machine duplication.** The tool-call machine is defined twice (bridge TS + browser JS) solely because the no-bundler constraint forbids sharing files. If a second such shared machine appears, revisit.
- **Browser-side machine tests.** The connection and turn machines live inline in `index.html` with no test harness. Extracting them into importable modules and wiring a browser test runner would mirror the unit-test affordance we now have on the bridge. Separate plan.

## Sources & References

- [XState v5 documentation hub](https://stately.ai/docs/xstate)
- [XState `setup()` API](https://stately.ai/docs/setup)
- [XState machines reference](https://stately.ai/docs/machines)
- [XState pure transitions — `transition()` / `initialTransition()`](https://stately.ai/docs/transitions)
- [XState actors + `createActor()`](https://stately.ai/docs/actors)
- [XState TypeScript guidance](https://stately.ai/docs/typescript)
- [statelyai/skills (source of the `xstate-v5` Claude skill)](https://github.com/statelyai/skills)
- Companion transport doc: [`http-sse-vs-websockets-acp-bridge-2026-04-22.md`](./http-sse-vs-websockets-acp-bridge-2026-04-22.md)
- Plan driving this doc: `docs/plans/2026-04-22-003-refactor-xstate-state-machines-plan.md`
