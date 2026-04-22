---
module: acp-poc/bridge
category: integration-issues
date: 2026-04-22
problem_type: integration_issue
component: authentication
severity: high
symptoms:
  - "Browser EventSource fires onerror immediately after connecting with [SSE disconnected]"
  - "GET /events returns 403 from browser while POST /rpc succeeds on same origin"
  - "Prompts round-trip with stopReason=end_turn but streamed session/update frames never reach the UI"
  - "curl to GET /events without Origin header returns 403; with Origin header returns 200 and streams"
  - "Headless probe driver passes while real browser fails against the same bridge"
root_cause: logic_error
resolution_type: code_fix
related_components:
  - tooling
tags:
  - csrf
  - sse
  - eventsource
  - origin-header
  - same-origin
  - hono
  - acp
  - fetch-spec
---

# Uniform "Origin required" CSRF middleware breaks same-origin SSE/EventSource

## Problem

A same-origin `EventSource` GET to `/events` returned `403 forbidden origin: (none)` because the Origin/Host middleware required the `Origin` header on every request — but browsers omit `Origin` on same-origin GETs per the [Fetch spec](https://fetch.spec.whatwg.org/#http-origin-header). This broke the SSE channel while leaving POST `/rpc` working, so the UI connected, issued `initialize` / `session/new`, then immediately showed `[SSE disconnected]` and never rendered streamed assistant text or tool-call pills.

## Symptoms

- Browser console sequence on page load: `initialize` OK, `session/new` OK, `sessionId=ses_…` logged, then immediately `[SSE disconnected — reload the page to reconnect]`.
- User-typed prompts still POSTed successfully; `session/prompt returned stopReason=end_turn` appeared in the log.
- No streamed assistant text in the UI, no tool-call pills — only the final metadata line rendered.
- Bridge log showed no subprocess death, no port conflict, no `onDeath` firing. `ps -ef | grep 'opencode acp'` showed a healthy child; `lsof -i TCP:3001` showed only the bridge.
- Reproduced with curl: `GET /events` with `Origin` header → `200 OK` streaming; same request without `Origin` → `403 Forbidden`, body `forbidden origin: (none)`.

## What Didn't Work

1. **Hunting a dead subprocess.** Grepped `bridge.log` for exit signals — none. `ps` confirmed the ACP child was alive. Ruled out `onDeath` firing.
2. **Port conflict.** `lsof -i TCP:3001` returned only our bridge PID. No second binder stealing the socket.
3. **SSE framing / flush timing.** Suspected bytes weren't flushed fast enough; added an immediate `: connected` comment frame and shortened heartbeat from 10s → 3s (commit `eaf8f9b`). Valuable fix for SSE reliability, but did not address the browser-side disconnect — the browser never got past the response headers because the response was `403`. (session history) The SSE disconnect had two independent causes, not one: the idle-timeout bug and the Origin-403 bug coexisted, and fixing the first did not reveal the second visually — the symptom in the UI was identical either way.
4. **`@hono/node-server` chunked-encoding buffering.** Skimmed the adapter for ReadableStream buffering bugs. Nothing suspicious; not the cause.
5. **`c.req.raw.signal` undefined on Node.** The `?.addEventListener` guard was already defensive. Never the issue.
6. **Probe harness.** The project's `probe.ts` used `fetch` and sent `Origin:` on every request, so probes passed. This masked the bug and sent us chasing framing/subprocess theories instead of the middleware.
7. **(session history) Short curl timeout masked evidence early.** The first `curl --max-time 6` probe produced no output because the heartbeat interval was 10s at the time; that was misread as "server silent before data" and led to the framing hypothesis. A 12s timeout or an explicit `Origin:` comparison would have surfaced the split behavior immediately.

## Solution

Split the Origin rules by HTTP method. POST requires `Origin` present and matching (browsers always send it on POST). GET/HEAD/etc allow absent `Origin` (same-origin per Fetch spec) but still reject a mismatched `Origin` (cross-origin attackers always send it).

File: `acp-poc/bridge/src/index.ts`.

**Before:**
```ts
// Origin + Host middleware on every route except GET /.
app.use("*", async (c, next) => {
  const host = c.req.header("host");
  if (!host || !ALLOWED_HOST.has(host)) {
    return c.text(`forbidden host: ${host ?? "(none)"}`, 403);
  }

  const method = c.req.method;
  const pathname = new URL(c.req.url).pathname;
  const requiresOrigin = method !== "GET" || pathname === "/events";
  if (requiresOrigin) {
    const origin = c.req.header("origin");
    if (!origin || !ALLOWED_ORIGIN.has(origin)) {
      return c.text(`forbidden origin: ${origin ?? "(none)"}`, 403);
    }
  }
  await next();
});
```

**After:**
```ts
// Host: exact-match allowlist everywhere (DNS rebinding defense).
// Origin: strict on POST (browsers always send it), lenient-on-absent on GET
// (same-origin GETs omit Origin per the Fetch spec).
app.use("*", async (c, next) => {
  const host = c.req.header("host");
  if (!host || !ALLOWED_HOST.has(host)) {
    return c.text(`forbidden host: ${host ?? "(none)"}`, 403);
  }

  const origin = c.req.header("origin");

  if (c.req.method === "POST") {
    if (!origin || !ALLOWED_ORIGIN.has(origin)) {
      return c.text(`forbidden origin: ${origin ?? "(none)"}`, 403);
    }
  } else if (origin && !ALLOWED_ORIGIN.has(origin)) {
    return c.text(`forbidden origin: ${origin}`, 403);
  }

  await next();
});
```

Post-fix verification against a live bridge:
```
GET /events no-Origin    → 200 + ': connected sessionId=…' frame   OK
GET /events bad-Origin   → 403                                     OK
POST /rpc   no-Origin    → 403                                     OK
```

Commit: `1db1c74` on branch `feat/acp-stdio-viability`.

## Why This Works

- The [Fetch spec](https://fetch.spec.whatwg.org/#http-origin-header) says same-origin GETs do not carry an `Origin` header, but *any* cross-origin fetch — including `EventSource` — does. So "absent Origin on GET" uniquely identifies same-origin (or non-browser) traffic, and "present-but-mismatched Origin on GET" uniquely identifies the cross-origin-attacker case we want to block. Allowing absent and rejecting mismatched preserves the CSRF/DNS-rebinding defense for GET while unblocking the legitimate browser `EventSource`.
- Browsers send `Origin` on every POST, without exception. Absent `Origin` on POST therefore indicates a non-browser caller (curl, a compromised tool callback, server-side forgery), which is exactly the class of request we want to reject on a local bridge. Strict "present and matching" on POST is correct.
- `Host` is still checked on every request with an exact-match allowlist, so DNS rebinding attacks (which cannot forge `Host` against a browser's actual connection target but can try to smuggle alternate hostnames) remain blocked independent of the Origin logic.
- The earlier fix's asymmetry — "require Origin except on non-`/events` GETs" — was the exact wrong split: `/events` is the one route the browser *cannot* attach `Origin` to. Aligning the asymmetry with the spec's asymmetry is what makes the rule sound.

## Prevention

**Design rule.** On any bridge that serves POST APIs and GET-based streaming (SSE, long-polling, downloads) via Hono/Express/Fastify/raw Node, split Origin enforcement by method. Never apply "require Origin present" uniformly — it will silently break same-origin GET. Codify in review: if a middleware reads `c.req.header("origin")` and returns 403 on absent, it must be gated on `method === "POST"` (or an explicit list of state-changing methods).

**Test rule.** The regression is exactly "GET with no Origin must still reach the handler." A two-case test is sufficient — the mismatched-Origin and matching-Origin branches are unchanged and covered by happy-path tests elsewhere:

```ts
import { describe, it, expect } from "vitest";

// Assumes the bridge is already running on 127.0.0.1:3001 for this suite.
describe("origin middleware regression", () => {
  const base = "http://127.0.0.1:3001";
  const Host = "127.0.0.1:3001";

  it("GET /events with no Origin (same-origin EventSource) reaches handler", async () => {
    // Any sessionId string works — middleware runs before the handler's session check.
    const r = await fetch(`${base}/events?sessionId=probe`, { headers: { Host } });
    expect(r.status).not.toBe(403);
  });

  it("POST /rpc with no Origin is rejected by middleware", async () => {
    const r = await fetch(`${base}/rpc`, {
      method: "POST",
      headers: { Host, "content-type": "application/json" },
      body: "{}",
    });
    expect(r.status).toBe(403);
  });
});
```

**Review checklist.** Any middleware that reads `c.req.header("origin")` and returns 403 on an absent value must be gated on an HTTP method guard (`method === "POST"` or an explicit state-changing methods list). A line-scoped grep heuristic is unreliable for multi-line middleware blocks — handle this at review time, not as a CI regex.

**Harness rule.** Headless probes using Node `fetch` or curl-with-default-headers often include `Origin` on GET even when a real browser wouldn't. A passing probe suite does not imply a working browser experience. For any bridge a browser will talk to, include at least one end-to-end check that either (a) drives a real `EventSource` via Playwright, or (b) runs `curl -sN` explicitly omitting `-H 'Origin: …'` on GET. Document this harness-vs-browser asymmetry next to the test file. The project's `probe.ts` attached `Origin` on every fetch and must be updated to mirror browser behavior (omit `Origin` on same-origin GETs) so the probe suite would have caught this.

**Triage heuristic.** "POST works, GET/SSE doesn't, browser shows `onerror` immediately, no backend error logged" — first diagnostic is a 30-second curl: hit the GET route once with `-H 'Origin: http://…'` and once without. If the bare call returns 403, the Origin middleware is the culprit.

**Cross-references** (sibling learnings from the same session, worth capturing separately):

- SSE initial-write + 3s heartbeat (commit `eaf8f9b`) — required for browser SSE reliability independent of this Origin bug. Co-existed with this defect and produced the same `[SSE disconnected]` symptom, which delayed the Origin diagnosis.
- Idempotent `session/new` (commit `111aa3d`) — prevents self-DoS on reload when paired with strict 409 on duplicate.
- Over-broad credential-redaction regex swallowing `totalTokens` / `inputTokens`.
- Probe-vs-browser harness asymmetry — `probe.ts` sent `Origin` on every request and masked this bug.

## Follow-up (2026-04-22) — WebSocket port

Plan 002 (`docs/plans/2026-04-22-002-refactor-websocket-transport-plan.md`) ported the bridge's browser-facing transport from HTTP + SSE to a single WebSocket on `/ws`. **The POST-strict / GET-lenient split documented above is no longer load-bearing and has been collapsed**:

```ts
// Current policy (post-WS-port):
app.use("*", async (c, next) => {
  const host = c.req.header("host");
  if (!host || !ALLOWED_HOST.has(host)) return c.text("forbidden host", 403);
  const origin = c.req.header("origin");
  if (origin && !ALLOWED_ORIGIN.has(origin)) return c.text("forbidden origin", 403);
  const pathname = new URL(c.req.url).pathname;
  if (pathname !== "/" && !origin) return c.text("origin required", 403);
  await next();
});
```

**Why it is safe to collapse.** The whole reason for the split was that `EventSource` same-origin GETs omit `Origin` per the Fetch spec. After the port there is no `EventSource`. The browser's `GET /ws` upgrade request always carries `Origin` per [RFC 6455 §4.1](https://datatracker.ietf.org/doc/html/rfc6455#section-4.1), and the only remaining non-upgrade GET a browser issues is the `GET /` page load itself. One branch per condition; no transport-specific carve-outs.

**What this means for this learning.** The design rule and review checklist above *still apply* to any project that mixes POST APIs with GET-based streaming transports (SSE, long-polling, downloads). If a project is WebSocket-only for its streaming channel, this bug class becomes structurally unreachable — document that explicitly rather than copying the split forward by habit.

See `docs/solutions/best-practices/http-sse-vs-websockets-acp-bridge-2026-04-22.md` §Unit 6 for the full comparison.
