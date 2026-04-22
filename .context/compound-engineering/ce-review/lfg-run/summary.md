# ce:review run summary — autofix mode

- **Run:** lfg-run (2026-04-22)
- **Scope:** 7 files, ~1626 lines against HEAD on `feat/acp-stdio-viability`
- **Plan:** `docs/plans/2026-04-22-001-feat-acp-ui-requirements-plan.md`
- **Reviewers:** correctness, maintainability, security (3 personas, parallel)
- **Verdict:** Ready with fixes applied. Two architectural findings deferred as residual (see below).

## Findings summary

| Source | Count | Applied | Deferred |
|---|---|---|---|
| correctness | 10 | 8 | 2 |
| maintainability | 8 | 7 | 1 |
| security | 3 | 3 | 0 |
| **Total** | **21** | **18** | **3** |

## Applied (safe_auto → review-fixer)

1. **[P1 corr]** `snapshot()` now includes `insertionOrder` + `syntheticPartCounter`; browser `hydrateFromSnapshot` walks insertion order to reconstruct interleaved render sequence.
2. **[P1 corr]** Browser bumps its `synPartCounter` past `snap.syntheticPartCounter` during hydration to prevent post-reload id collisions.
3. **[P1 corr]** Browser now restores `activePartByKind` from the hydrated snapshot so a mid-turn reload resumes streaming into the right part instead of splitting it.
4. **[P2 corr]** `reduceToolCallUpdate` (bridge) and `applyToolCallUpdate` (browser) make terminal status sticky — a late `completed` cannot overwrite an earlier `failed`, and vice versa.
5. **[P2 corr]** Added `SessionHistory.resetActiveParts()`; bridge calls it in the `session/prompt` finally block so turn N+1's first delta mints a fresh part instead of merging into turn N's trailer.
6. **[P3 corr]** Bridge now tracks `sawRealPlanThisTurn` per session; plan synthesis is skipped if opencode already emitted a real `sessionUpdate: "plan"` this turn.
7. **[P3 corr]** `parseEntries` / `applyPlan` accept `name` key as a fallback title (was silently dropping todo-shapes that only carry `name`).
8. **[P3 corr]** `POST /sessions/:id/revert` now rejects with 409 when a turn is in flight (server-side enforcement to complement the browser-side guard).
9. **[P3 sec]** `REFUSED_AGENT_METHOD` regex now case-insensitive and trimmed — `Fs/` or ` fs/` no longer bypass.
10. **[P3 sec]** `POST /sessions/:id/revert` enforces a 4 KiB body cap (413) and 256-char partId cap (400).
11. **[P3 maint]** Removed dead fields: `Part.createdAt`, `ToolCall.createdAt`, `ToolCall.parentPartId`, `PermissionRequest.receivedAt`, `HistorySnapshot.removedPartIds`, `removedPartIds` Set, `setPlan`/`getPlan` methods, and the vestigial `agent_message` slot in `activePartIdByKind`.
12. **[P3 maint]** Renamed `activePartIdByKind` → `streamingPartIdByKind` for clarity.
13. **[P3 maint]** Added cross-reference comment at top of `history.ts` pointing at the mirror reducer in `index.html` with the no-bundler rationale.
14. **[P3 maint]** `applyPartRemoved` routes the divergence note through `state.notes` + `state.order` (new `note` entry kind in the reconciler) instead of appending directly to `logEl` — the next render() pass no longer trims it.

## Test additions

Five new cases added:
- `terminal status is sticky — a late completed after failed stays failed`
- `resetActiveParts forces a fresh part on the next delta`
- `snapshot exposes insertionOrder and syntheticPartCounter for hydration`
- `removeFromPart clears active-part tracker pointing into the removed tail`
- `todo with only "name" key is accepted as the entry title`

Result: **22/22 tests pass** (was 17), TypeScript strict mode clean, embedded HTML JS parses, endpoint smoke-test confirms new guards (409/400/413 paths).

## Deferred (gated_auto — needs deliberate design work)

1. **[P2 corr]** Hydration race window: frames landing between `GET /history` snapshot and the SSE subscribe handshake can be lost. Fix requires either (a) moving the snapshot computation inside `start(controller)` of the SSE route, or (b) adding a per-connection frame buffer keyed on snapshot sequence. Too large for autofix; land as a follow-up.
2. **[P3 maint]** Frame-shape coupling in `index.ts` — the `onNotification` callback peeks at `update.sessionUpdate` and calls `snapshot()` mid-fanout. Architectural cleanup: move `synthesizeFromToolUpdate` into `SessionHistory.append()` so the bridge stays at record-and-fan-out.

## Residual risks (reported, not fixed)

- Synthetic partId collisions across multiple simultaneous UI clients remain possible (single-client PoC — flagged in README).
- HTML reducer has no automated coverage; the two reducers can drift silently between releases despite the new cross-reference comment. A browser-harness probe is a separate plan.
- `structuredClone` runs on every `tool_call_update` via `snapshot()` when the synth helper inspects state — O(N) in history size per call. Acceptable for PoC scale (~60 frames per turn per README).

## Pre-existing (out of scope, acknowledged)

- `SECRET_KEY_PATTERN` in `acp-stdio.ts` over-redacts `totalTokens`/etc (README pre-production TODO #3).
- `POST /rpc` has no body size cap — unchanged from v0.

## Verdict

**Ready to merge with fixes applied.** The two deferred findings are architectural follow-ups that don't block the research deliverable (13 UI requirements exercised). The research question the plan set out to answer — *can a real chat UI be built over ACP v1 + OpenCode's documented extensions?* — is answered "yes" with the concrete evidence in `acp-poc/README.md`'s new verdict table.
