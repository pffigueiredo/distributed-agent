# ce:review run summary — 20260422-183419-b94c02cc

**Mode:** autofix
**Branch:** refactor/xstate-state-machines (on top of feat/websocket-implementation)
**Plan:** docs/plans/2026-04-22-003-refactor-xstate-state-machines-plan.md (explicit)
**Verdict:** Ready with fixes

## Reviewers dispatched (10, all succeeded)

- Always-on: correctness, testing, maintainability, project-standards, agent-native, learnings-researcher
- Conditional: kieran-typescript, reliability, adversarial, julik-frontend-races

## Applied safe_auto fixes (6)

1. **PS-1**: deleted duplicate `## Unresolved questions flagged for future work` section in `docs/solutions/best-practices/xstate-v5-for-acp-poc-2026-04-22.md` (paste artifact, 0.95 confidence)
2. **PS-2**: renamed `## Sources & references` → `## Sources & References` (casing consistency with sibling docs)
3. **KT-2 / MAINT-5 / ADV-7**: refactored `advanceToolCallStatus` in both `acp-poc/bridge/src/history.ts` and `acp-poc/web/index.html` to use the pure `transition()` + `initialTransition()` helpers instead of fabricating a PersistedSnapshot literal. Plan R5 had required this; the initial implementation used a less idiomatic `createActor + start + stop` pattern because I hit a spurious `transition()` error with hand-built snapshots. Precomputing the state objects at module load via `initialTransition()` + `transition()` sidesteps that and is what the plan called for. All 35 tests and the adversarial probe still pass.
4. **MAINT-1**: removed unused `accumulatingThought` / `accumulatingMessage` sub-states of `turnMachine.inFlight` plus the `THOUGHT_CHUNK` / `MESSAGE_CHUNK` dispatches in `applyMessageChunk`. They were fired but never read (render-pill derives its label directly from `state.parts`/`state.toolCalls`).
5. **MAINT-2 / KT-1**: deleted unused `SessionActor` type alias with its awkward `ReturnType<typeof import("xstate").createActor<typeof sessionMachine>>` construction.
6. **MAINT-3 / KT-6**: changed `ensureSessionNew` return type from `Promise<boolean>` to `Promise<void>` (every code path returned true; caller's `if (...) return; return;` was dead). Also deleted unused `currentSessionId()` helper.

## Residual actionable findings (9 — downstream-resolver owns)

### P1 (high-impact, worth addressing before merge)

1. **Initial WS connect failure permanently exits** (ADV-2, 0.92). `connectionMachine.connecting.on.WS_CLOSE` has only `[isCode1001 → exited, → exited]` — no `reconnectWaiting` arm. The pre-refactor `handleWsClose` scheduled a 500ms retry on non-1000/1001 codes from any state. Now a 1006 before `open` (bridge briefly down, TCP RST) lands in `exited` permanently. Fix: mirror the `hydrating`/`ready` WS_CLOSE transition tables into `connecting`. `acp-poc/web/index.html:293-339`.

2. **Retry budget resets on every `ready` entry — unbounded loop on flapping server** (REL-1, 0.85). `ready.entry: "resetBudget"` sets retryBudget=1 every time the machine enters `ready`. If the bridge flaps after brief `ready` dwells, the machine retries at ~2 Hz indefinitely with no backoff. Fix: add a minimum `ready` dwell time before resetting the budget, or track budget per session-identity, or add exponential backoff with jitter. `acp-poc/web/index.html:319-335`.

3. **Mid-turn reconnect loses turn state** (JUL-1, 0.85). `turnActor` always boots to `idle`. A mid-turn reconnect restores parts from history but not the in-flight turn; Send re-enables mid-turn and the bridge rejects with -32011. Fix: either reflect turn state in the history snapshot, or gate Send on `connectionActor.matches("ready") && !turnInFlight() && !recentlyReconnected`, or persist turn state in `localStorage`. `acp-poc/web/index.html` — around the reconnect-hydration path.

4. **`ensureSessionNew` 3+ concurrent-caller race still allows duplicate dispatch** (CORR-2, REL-3, ADV-1, 0.88). Caller A dispatches, A fails, then concurrently B and C both pass the `creatingSession` wait and both re-enter step 3. The machine silently drops the second `SESSION_NEW_REQUESTED`, but both callers still run `a.sendRequest("session/new")` against the agent — two stdio session/new calls, one orphaned. Fix: in step 3 re-check state atomically immediately before sending SESSION_NEW_REQUESTED; if it became `creatingSession`, loop back into `waitForSessionState` instead of dispatching. `acp-poc/bridge/src/index.ts:555-625`.

### P2 (moderate, worth addressing)

5. **`planSynthFSM` can latch `realPlanSeen` across turn boundaries** (REL-2, ADV-6, CORR residual). A late `REAL_PLAN_FRAME` arriving after `PROMPT_SETTLED` but before the next `PROMPT_STARTED` flips to `realPlanSeen` and suppresses synthesis for the entire next turn. Behavior-parity with the original `sawRealPlanThisTurn` boolean, but a declarative machine makes fixing easy: nest `planSynthFSM` inside `turnFSM.inFlight`, or guard the dispatcher to only send `REAL_PLAN_FRAME` when `matches({active: {turnFSM: "inFlight"}})`. `acp-poc/bridge/src/machines/session-machine.ts:165-179`, `acp-poc/bridge/src/index.ts:116-123`.

6. **Browser turn machine has no AGENT_DIED transition** (ADV-4). Turn machine exits only via `PROMPT_SETTLED`. Between WS close (1001) and the `finally` block firing `PROMPT_SETTLED`, `agentExited()` and `turnInFlight()` are both true → Cancel is disabled (because agentExited) and Send is disabled → user briefly locked out. Fix: send `PROMPT_SETTLED` from the `ws.close` handler when the turn is in flight.

7. **`doHydrate` reconnect has no retry** (REL-6, ADV-5). A transient `bridge/get_history` failure during reconnect sends `HYDRATION_FAILED` → `exited` permanently. Fix: route `HYDRATION_FAILED` through `reconnectWaiting` with budget guard, or retry hydration once in `doHydrate` before giving up. `acp-poc/web/index.html:303-317`.

8. **Double-render per message chunk + render-coalesce lost** (JUL-2, JUL-3). `ws.onmessage` calls `render()` per frame, and the `onStateChange` subscribers each call `render()` again on transitions. A ~12-line `scheduleRender()` using `requestAnimationFrame` with trailing-edge dedup would coalesce. `acp-poc/web/index.html`.

9. **Typewriter leaks text while `cancelling`** (JUL-4). `turnInFlight()` conflates `inFlight` and `cancelling`, so the typewriter keeps typing after Cancel until the agent's reply arrives. Fix: narrow the gate to `turnActor.getSnapshot().matches("inFlight")` in `applyMessageChunk`. `acp-poc/web/index.html:842`.

## Advisory / report-only

- **REL-5**: no timeout on `a.sendRequest` (pre-existing acp-stdio concern; future plan)
- **REL-7**: `onDeath` AGENT_DIED order fragile today but works by event-loop ordering
- **REL-8**: `fanOut` doesn't handle `ws.send` errors (relies on 20s heartbeat)
- **ADV-8**: sessionId length unguarded in `bridge/revert` (pre-existing)
- **KT-4**: `fanOut` type launders `unknown` via `Parameters<NonNullable<...>>[0]`
- **KT-5**: `snap.context.sessionId!` non-null assertion after `matches("active")` hides an invariant TS can't prove
- **KT-7**: `ensureSessionNew` mutates caller's rawParams object
- **KT-8**: `waitForSessionState` has no timeout
- **KT-10**: `SessionContext.newResponse: unknown | null` collapses to `unknown`

## Coverage gaps flagged

- No browser-side unit tests for connection/turn/tool-call machines (plan acknowledges this deferral)
- No dedicated `tool-call-machine.test.ts` (coverage is indirect via `history.test.ts`)
- No test for `ensureSessionNew` concurrent-caller piggyback path
- No test for `REAL_PLAN_FRAME` mid-turn + `PROMPT_SETTLED` reset across two turns
- No test for `AGENT_DIED` while `creatingSession`

## Agent-native parity

PASS. All 7 wire operations (`session/new`, `session/prompt`, `session/cancel`, `bridge/get_history`, `bridge/revert`, pending-permission replay, `bridge/agent_died`) preserved. No new agent-initiated surface. `fanOut()` takes a single snapshot and uses it for both `history.append` and the broadcast loop — no torn read between record and send. Tool-call terminality enforced by XState `type: "final"` — the four prior `if (!alreadyTerminal)` guards cannot drift.

## Learnings & past solutions

Relevant prior art that the new pros/cons doc could cross-reference:
- `docs/solutions/best-practices/http-sse-vs-websockets-acp-bridge-2026-04-22.md` — already linked
- `docs/solutions/best-practices/hybrid-http-ws-transport-for-stateless-microvms-2026-04-22.md` — PoC-vs-production state-naming boundary; worth a "See also" pointer
- `docs/solutions/integration-issues/origin-header-csrf-blocks-sse-eventsource-2026-04-22.md` — prior case where a single boolean masked two coexisting root causes; motivates modelling disconnect reasons as states

No prior `docs/solutions/` entries exist for no-bundler / importmap ESM dependency strategy or XState itself — the new doc is the first.
