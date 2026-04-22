// Tool call status state machine for the ACP PoC bridge.
//
// Models the `pending → in_progress → completed | failed` lifecycle with
// the two terminal states sticky — a late `completed` update must not
// overwrite an earlier `failed`, and vice versa. This invariant used to
// live in `reduceToolCallUpdate` as four guard checks of the form
// `if (!alreadyTerminal) { ... }`. Pulling it into a named machine and
// advancing via XState's pure `transition()` helper keeps the invariant
// declarative and the reducer synchronously hydrable from `snapshot()`.
//
// **Mirror:** the browser reducer in `acp-poc/web/index.html` duplicates
// this machine definition. The no-bundler constraint from plan 001 forbids
// shared imports across `bridge/` and `web/`. Keep both sides in sync.
//
// Plan: docs/plans/2026-04-22-003-refactor-xstate-state-machines-plan.md §Unit 3
// Mirror of this file's machine: acp-poc/web/index.html (Unit 6)

import { setup } from "xstate";

export type ToolCallStatus =
  | "pending"
  | "in_progress"
  | "completed"
  | "failed";

export const toolCallMachine = setup({
  types: {
    context: {} as Record<string, never>,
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
    pending: {
      on: {
        in_progress: { target: "in_progress" },
        completed: { target: "completed" },
        failed: { target: "failed" },
      },
    },
    in_progress: {
      on: {
        completed: { target: "completed" },
        failed: { target: "failed" },
      },
    },
    completed: { type: "final" },
    failed: { type: "final" },
  },
});

// Small helper; chosen over querying the machine's state-node metadata for
// legibility. Kept in this module so a future contributor who adds a
// status has exactly one place to update.
export function isTerminalStatus(s: ToolCallStatus): boolean {
  return s === "completed" || s === "failed";
}
