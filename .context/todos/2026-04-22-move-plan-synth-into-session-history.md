---
title: Move plan synthesis into SessionHistory.append() so index.ts stays at record-and-fan-out
priority: p3
status: pending
source: ce-review lfg-run (maintainability-reviewer, 0.70)
plan: docs/plans/2026-04-22-001-feat-acp-ui-requirements-plan.md
component: acp-poc/bridge
created: 2026-04-22
downgraded: 2026-04-22
downgrade_reason: "Out of plan 002 scope — plan 002 (WebSocket transport port) explicitly preserved SessionHistory unchanged. Re-triage in a follow-up pass."
---

# Move plan synthesis into SessionHistory.append()

## Problem

`acp-poc/bridge/src/index.ts:70-99` peeks at `update.sessionUpdate`, calls `history.snapshot()` mid-fanout to look up a tool-call context, constructs a `ToolCallContext` inline, and invokes `synthesizeFromToolUpdate`. This leaks ACP frame-shape knowledge into a file whose job is otherwise transport (request forwarding + SSE fan-out). The pattern is contagious: adding another synthesis (e.g., plan reconciliation across revert) would repeat the shape.

Reported by maintainability-reviewer. Not auto-applied because it's a routing/encapsulation refactor, not a local fix.

## Proposed shape

`SessionHistory.append(frame)` returns a `DerivedFrame[]` of any synthesized frames to also fan out (today: zero or one plan frame). The bridge fan-out loop iterates derived frames after the original:

```
// index.ts
const derived = activeSession.history.append(frame);
for (const c of activeSession.sseClients) c.write(frame);
for (const d of derived) {
  for (const c of activeSession.sseClients) c.write(d);
}
```

`synthesizeFromToolUpdate` moves to a private method on `SessionHistory` or stays a module but is imported only by `history.ts`. The `sawRealPlanThisTurn` flag moves onto `SessionHistory` (it already owns the related reducer). The `Session.sawRealPlanThisTurn` field in `index.ts` goes away.

## Acceptance criteria

- `index.ts` `onNotification` callback makes no reference to `update.sessionUpdate` or synth helpers.
- `history.test.ts` gains a case that feeds a completed `todowrite` into `append` and asserts the returned derived frame shape.
- All existing tests pass unchanged.
- Type-check clean.
- Smoke: one end-to-end turn through a running opencode still produces a plan panel from todowrite output.

## References

- `acp-poc/bridge/src/index.ts:70-99` (synth call site)
- `acp-poc/bridge/src/history.ts` (destination)
- `acp-poc/bridge/src/plan-synth.ts` (pure function, may stay)
- `.context/compound-engineering/ce-review/lfg-run/maintainability-reviewer.json` (full finding detail)
