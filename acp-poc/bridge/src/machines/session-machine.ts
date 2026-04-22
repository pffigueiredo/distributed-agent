// Session lifecycle state machine for the ACP PoC bridge.
//
// Replaces four cooperating module-level variables that plan 001 and plan 002
// accumulated in acp-poc/bridge/src/index.ts:
//
//   1. `activeSession: Session | null`          → the `active` state + context
//   2. `sessionNewInFlight: Promise | null`     → the `creatingSession` state
//   3. `session.turnInFlight: boolean`          → parallel child `turnFSM`
//   4. `session.sawRealPlanThisTurn: boolean`   → parallel child `planSynthFSM`
//
// Modelling these together makes illegal states unrepresentable:
//   - a turn cannot be "in flight" without an active session
//   - plan-synth gating resets automatically at every turn boundary
//   - agent death atomically clears session, turn, and plan-synth
//
// Plan: docs/plans/2026-04-22-003-refactor-xstate-state-machines-plan.md
// See §"High-Level Technical Design" for the state-chart diagram.

import type { WebSocket } from "ws";
import { setup, assign } from "xstate";
import { SessionHistory } from "../history.ts";

export interface SessionContext {
  sessionId: string | null;
  newResponse: unknown | null;
  history: SessionHistory | null;
  wsClients: Set<WebSocket>;
}

export type SessionEvent =
  | { type: "SESSION_NEW_REQUESTED" }
  | {
      type: "SESSION_NEW_SETTLED";
      sessionId: string;
      newResponse: unknown;
    }
  | { type: "SESSION_NEW_FAILED"; error: string }
  | { type: "PROMPT_STARTED" }
  | { type: "PROMPT_SETTLED" }
  | { type: "REAL_PLAN_FRAME" }
  | { type: "AGENT_DIED" }
  | { type: "WS_CLIENT_ATTACHED"; ws: WebSocket }
  | { type: "WS_CLIENT_DETACHED"; ws: WebSocket };

export const sessionMachine = setup({
  types: {
    context: {} as SessionContext,
    events: {} as SessionEvent,
  },
  actions: {
    // Mint a new SessionHistory and stash the session/new response so
    // concurrent and later callers can reply idempotently.
    mintSession: assign({
      sessionId: (_, params: { sessionId: string; newResponse: unknown }) =>
        params.sessionId,
      newResponse: (_, params: { sessionId: string; newResponse: unknown }) =>
        params.newResponse,
      history: (_, params: { sessionId: string; newResponse: unknown }) =>
        new SessionHistory(params.sessionId),
    }),
    // Agent died or session ended: clear context back to the noSession shape.
    // WS close is performed by the caller (it needs the close code + reason);
    // here we just forget the clients so subsequent fan-out skips them.
    clearSession: assign({
      sessionId: null,
      newResponse: null,
      history: null,
      wsClients: () => new Set<WebSocket>(),
    }),
    attachClient: assign({
      wsClients: ({ context }, params: { ws: WebSocket }) => {
        const next = new Set(context.wsClients);
        next.add(params.ws);
        return next;
      },
    }),
    detachClient: assign({
      wsClients: ({ context }, params: { ws: WebSocket }) => {
        const next = new Set(context.wsClients);
        next.delete(params.ws);
        return next;
      },
    }),
  },
}).createMachine({
  id: "session",
  context: {
    sessionId: null,
    newResponse: null,
    history: null,
    wsClients: new Set<WebSocket>(),
  },
  initial: "noSession",
  // WS client attach/detach can happen in any state (a client may open
  // before session/new returns; a client may close after agent death before
  // the close code is observed by the browser). Handle at the root.
  on: {
    WS_CLIENT_ATTACHED: {
      actions: {
        type: "attachClient",
        params: ({ event }) => ({ ws: event.ws }),
      },
    },
    WS_CLIENT_DETACHED: {
      actions: {
        type: "detachClient",
        params: ({ event }) => ({ ws: event.ws }),
      },
    },
  },
  states: {
    noSession: {
      on: {
        SESSION_NEW_REQUESTED: { target: "creatingSession" },
      },
    },
    creatingSession: {
      on: {
        SESSION_NEW_SETTLED: {
          target: "active",
          actions: {
            type: "mintSession",
            params: ({ event }) => ({
              sessionId: event.sessionId,
              newResponse: event.newResponse,
            }),
          },
        },
        SESSION_NEW_FAILED: {
          target: "noSession",
        },
      },
    },
    active: {
      type: "parallel",
      on: {
        AGENT_DIED: {
          target: "noSession",
          actions: "clearSession",
        },
      },
      states: {
        // Turn lifecycle: `idle` ↔ `inFlight`. PROMPT_STARTED requires
        // current status be `idle` (the index.ts guard already checks; if
        // it slips through, XState drops the transition silently because
        // `idle → idle` isn't declared).
        turnFSM: {
          initial: "idle",
          states: {
            idle: {
              on: {
                PROMPT_STARTED: { target: "inFlight" },
              },
            },
            inFlight: {
              on: {
                PROMPT_SETTLED: { target: "idle" },
              },
            },
          },
        },
        // Plan-synth gating: once a real `plan` frame has been seen this
        // turn, suppress todowrite-derived synthesis. `PROMPT_SETTLED`
        // resets at turn boundaries so the next turn starts fresh.
        planSynthFSM: {
          initial: "awaitingSignal",
          states: {
            awaitingSignal: {
              on: {
                REAL_PLAN_FRAME: { target: "realPlanSeen" },
              },
            },
            realPlanSeen: {
              on: {
                PROMPT_SETTLED: { target: "awaitingSignal" },
              },
            },
          },
        },
      },
    },
  },
});

