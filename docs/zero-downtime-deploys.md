# Deploys nobody can see

This guide explains how to deploy Chopin updates with zero downtime on a single server so editors and active Planners see no reload, banner, lost keystroke, or duplicate reply. It is for operators running Chopin behind a reverse proxy. It covers Stage 1 (overlapping two-slot restarts on one host), not multi-host active-active scaling.

To achieve zero downtime, run two container slots (`chopin-a` and `chopin-b`) behind a reverse proxy sharing one PostgreSQL database. Start the idle slot in standby (`HANDOVER=wait`), then stop the active slot so it finishes draining before handing over the `chopin:writer` lease. See [`deploy/overlap`](../deploy/overlap) for a reference Caddy and Docker Compose configuration.

## Handover lifecycle

Starting the new slot with `HANDOVER=wait` while the active slot holds `chopin:writer` puts the new slot in **standby**:

- `GET /api/health/live` returns `200 standby`, `GET /api/health/ready` returns `503`, and `GET /api/health/handover` returns `200 standby` (and stays `200` through startup and for 2 seconds after readiness, then returns `503 steady` so steady-state deploys route handover pre-connects to the incoming standby; if a second deploy begins within that 2-second grace window, clients fall back cleanly to `/ws`).
- Static assets serve immediately; other requests (including pre-connected `/ws/handover` upgrades, capped at 512 concurrently held requests) wait up to `HANDOVER_HOLD_MS` before returning `503` with `Retry-After: 1` and run authentication and admission only after the slot holds `chopin:writer` and reaches readiness. For a call to `/mcp`, that response's body is a JSON-RPC error saying that Chopin is restarting, that nothing in the request ran, and to send it again.
- On readiness, ordinary held requests wake immediately, while parked `/ws/handover` upgrades are released with random delays spread across a bounded window of up to 150 ms (sized from the held count at an 840-per-second target, capped at 150 ms) to reduce the simultaneous reconnect burst.
- Standby listens on PostgreSQL `NOTIFY` (`chopin_writer_lease`) so it wakes immediately when the active slot releases the lease, while continuing to check lock-free (`leases.peek`) every 100 ms as a backstop for lease expiry after a crash or a dropped listener.
- With stored credentials sealed under Key Vault, standby has Key Vault unwrap the keys of the stored sign-ins and their people's AI credentials while it waits, so taking over asks Key Vault less. This is best effort, within limits ([Seal stored credentials under a Key Vault key](self-hosting.md#seal-stored-credentials-under-a-key-vault-key)).

Sending `SIGTERM` to the active slot drains it in four phases:

1. **Stops taking new work:** Sends `Connection: close` on HTTP responses, stops refreshing GitHub tokens, and stops starting new Planner turns. An `invoke_planner` instruction, or an `orchestrate` `instruct` instruction, that arrives meanwhile waits in line, saved, and the new server starts it. An automatic follow-up that would have run at once is kept, and the new server delivers it as soon as its Planner can take it. Stops starting experiment sweeps and cleanup for expired machine connections. Waits for any of that work already running, including cleanup a connecting machine started. A slow sweep delays the cut. While it waits, the server logs pending work and `experiment_sweep_drain_ms` every 30 seconds, then logs the final wait.
2. **Waits for active Planner turns:** Waits up to `HANDOVER_TURN_WAIT_MS` without dropping WebSockets. At the deadline, `turn-handover` remote turns hand off to the new server (see [A Planner turn across a deploy](#a-planner-turn-across-a-deploy)); other running turns stop cleanly and re-queue once where appropriate.
3. **Checkpoints documents:** Saves and checkpoints open documents while continuing to serve traffic.
4. **Runs the cut in strict order:**
   1. Returns `503 draining` from `/api/health/ready` and `/api/health/handover` for `HANDOVER_UNREADY_MS` while finishing in-flight requests and continuing to acknowledge edits on open WebSockets (logs readiness-check count; zero indicates proxy misconfiguration). When `HANDOVER=wait` is enabled, sends an early `session:restarting` notice (`early: true`, `nextPath: "/ws/handover"`) to open document sockets without closing them so browsers pre-connect to the standby slot during `unready`.
   2. Stops accepting new TCP connections while keeping open sockets alive.
   3. Waits up to `HANDOVER_REQUEST_WAIT_MS` for in-flight HTTP calls and cancels any leftovers. A machine connector's call that waits for work is answered at once with no work, so it asks the new slot.
   4. Stops document edits, commits final state, and saves remote Planner holds to `planner_link_holds`.
   5. Waits up to 20 seconds (from phase 1) for in-flight GitHub token refreshes to save their answers, then releases `chopin:writer` (warning in logs if any exceeded 20 seconds; spent refresh tokens would otherwise fail on reload — see [When GitHub refuses a token refresh](authentication.md#when-github-refuses-a-token-refresh)).

      Before releasing the lease, the slot retries once to store any in-memory renewals held during a Key Vault outage under a credential retirement ([`/api/health/credentials`](self-hosting.md#health-endpoints-and-smoke-test)): each unstored renewed sign-in token is revoked at GitHub (that renewed token alone — clearing its custody record, or marking it unknown after 20 seconds for operator acknowledgement; users sign in again after their current token expires), while unstored AI sign-in renewals or crash-lost renewals stay in custody records for an operator.
   6. Sends restart notices, closes WebSockets with code `1012`, and exits `0`.

The new slot wakes on lease release, claims the lease, returns `200` from `/api/health/ready`, and serves held requests within a 750 ms worst-case budget. Browsers stay silent for 5 seconds after an announced restart, unacknowledged editor updates replay cleanly, and Chat messages sent during the cut resend with the same request ID. With `HANDOVER=wait`, the restart notice tells each browser to reconnect at once, because the proxy holds that attempt until the new slot is ready. A server without `HANDOVER=wait` doesn't say this, so each browser waits a random moment of up to 1 second first, and open tabs don't all return in the same instant.

## Reverse proxy requirements

Your reverse proxy must actively poll `/api/health/ready` faster than `HANDOVER_UNREADY_MS` (the reference polls every 100 ms with `HANDOVER_UNREADY_MS=150`; `/api/health/ready` reads in-memory state only, never PostgreSQL), queue and retry all HTTP methods while no slot is ready, leave open WebSockets alone, and never synthesize `4xx` errors during failover.

If no slot becomes ready before the proxy hold timeout, return `503` with `Retry-After` only when the proxy never forwarded the request to a slot:

- On `/oauth/token` and `/oauth/revoke`, return the JSON error `temporarily_unavailable`.
- On `/mcp`, return a JSON-RPC error stating nothing ran and when to retry.
- Pass Chopin's own responses through unchanged, and never rewrite proxy `502`/`504` errors as safe-to-retry because a slot might have read the request.

The following snippet from [`deploy/overlap/Caddyfile`](../deploy/overlap/Caddyfile) shows a verified Caddy 2.11 configuration:

```caddyfile
@handover {
	method GET
	header_regexp Connection (?i)(?:^|,)\s*upgrade\s*(?:,|$)
	header_regexp Upgrade (?i)^websocket$
	expression `{http.request.orig_uri} == "/ws/handover" || {http.request.orig_uri}.startsWith("/ws/handover?")`
}
reverse_proxy @handover chopin-a:8787 chopin-b:8787 {
	lb_policy first
	lb_try_duration 5s
	lb_try_interval 25ms
	health_uri /api/health/handover
	health_interval 100ms
	health_timeout 1s
	health_status 200
}
reverse_proxy chopin-a:8787 chopin-b:8787 {
	lb_policy first
	lb_try_duration 5s
	lb_try_interval 25ms
	health_uri /api/health/ready
	health_interval 100ms
	health_timeout 1s
	health_status 200
}
handle_errors 503 {
	header Retry-After 5
	@oauth path /oauth/token /oauth/revoke
	handle @oauth {
		header Content-Type application/json
		header Cache-Control no-store
		respond `{"error":"temporarily_unavailable","error_description":"Chopin is restarting"}` 503
	}
	@mcp path /mcp
	handle @mcp {
		header Content-Type application/json
		header Cache-Control no-store
		respond `{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"Chopin is restarting, and no server is serving yet. Nothing in this request was run. Send it again in a few seconds.","data":{"retryAfterSeconds":5}}}` 503
	}
	handle {
		respond "Chopin is restarting. Try again in a few seconds." 503
	}
}
```

Each request waits up to `lb_try_duration` (5 seconds) for a ready slot, retrying every `lb_try_interval` (25 ms) while no slot is ready. During a hand-over, that wait goes unnoticed. While no slot answers at all, each request takes about 5 seconds to get its `503`. Omit `lb_retry_match`. If you raise `health_fails` to `2`, double `HANDOVER_UNREADY_MS` plus margin.

## Deploy across two slots

Run two alternating container slots (`chopin-a` and `chopin-b`) so a new release warms in standby before the serving slot drains.

### Before you begin

Confirm the following prerequisites:

- Both slots share one PostgreSQL database and identical `SESSION_ENCRYPTION_KEY`, `APP_ORIGIN`, `PREVIOUS_ORIGINS`, and `GITHUB_APP_CLIENT_ID` values (plus `/var/lib/chopin` when running `HARNESS=atomic`).
- Every new database migration is **expand-only** so old and new slots can share PostgreSQL during handover.

Both slots use the handover settings listed in the following table:

| Setting                                      | Reference value            | Notes                                                                                                                         |
| -------------------------------------------- | -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `HANDOVER`                                   | `wait`                     | Required on both slots.                                                                                                       |
| `HANDOVER_UNREADY_MS`                        | `150`                      | Proxy `health_interval` plus 50 ms (default `300`, safe for intervals up to 250 ms).                                          |
| `HANDOVER_TURN_WAIT_MS` / `_REQUEST_WAIT_MS` | `10000` / `1000`           | Defaults; ensure the sum plus 3 s fits `stop_grace_period`.                                                                   |
| `HANDOVER_PLANNER_WINDOW_MS` / `_HOLD_MS`    | `10000` / `20000`          | Remote Planner reconnect window and standby hold cap.                                                                         |
| `stop_grace_period` / `HEALTHCHECK`          | `60s` / `/api/health/live` | Allow time for an active experiment sweep before Docker forces a stop. Never point container `HEALTHCHECK` at `/api/session`. |

The Docker grace period covers the full stop: background work, the Planner turn wait, and the readiness and request windows. It also covers document saves and storage shutdown. The reference 60-second grace period leaves time to report an unfinished sweep at 30 seconds. If Docker forces a stop, check the outgoing slot's logs for `experiment_sweep_drain_ms` and extend the grace period before retrying a deploy.

### Run the two-slot deploy

Never run bare `docker compose up --detach`, which recreates both slots at once. Always target only the idle slot:

1. Build the new image with `--build-arg PREVIOUS_IMAGE=RUNNING_IMAGE` so open browser tabs can keep loading prior JavaScript chunks. Replace `RUNNING_IMAGE` with the tag of the image serving traffic, such as `chopin:one`; BuildKit doesn't take an image ID there.
2. Pull the updated images for both slots:

   ```bash
   docker compose pull chopin-a chopin-b
   ```

3. Start only the idle slot:

   ```bash
   docker compose up --detach --no-deps chopin-IDLE_SLOT
   ```

   Replace `IDLE_SLOT` with `a` or `b`.
4. Poll `GET /api/health/live` on the new slot until it returns `200 standby` (or `200 ready`).
5. Wait at least `health_timeout + health_interval` (1.1 seconds in the Caddy reference; the reference script waits 1.5 seconds) so proxy DNS discovers the new slot.
6. Stop the active slot gracefully (`SIGTERM`):

   ```bash
   docker compose stop chopin-SERVING_SLOT
   ```

   Replace `SERVING_SLOT` with the slot that was serving traffic.
7. Confirm that `GET /api/health/ready` returns `200` on the new slot.

## A remote Planner and its machine

Remote Planners survive overlapping restarts through these behaviors:

- **Persisted holds:** At the cut, Chopin saves active remote Planner links, sessions, open questions, and unacknowledged answers to `planner_link_holds` for `HANDOVER_PLANNER_WINDOW_MS` (counted from lease load). Chat requests, `invoke_planner`, and **Retry** wait inside that window, and model pickers keep their state until the client reports back.
- **Fast reconnect (`restart-notice`):** Clients receive `restarting` (`reconnectWithinMs`) before WebSocket close `1012` and retry `resume` every 250 ms. Pool runner `chopin_p_` credentials validate immediately from PostgreSQL with no `401`. See [When the server is restarting](agent-connection.md#when-the-server-is-restarting).
- **Credential withdrawal:** Only the server holding the writer lease can remove a machine's Planner credentials. If a withdrawal finishes late, it can't remove credentials issued by the next server.

If the outgoing server tries to close an AI launch after losing the writer lease, it logs that it skipped cleanup. This message is informational; it doesn't mean the Planner lost its connection. The incoming server removes launches it doesn't own when it starts and on later sweeps. Other cleanup failures still appear as errors.

## A Planner turn across a deploy

In-flight Planner turns handle a deploy as follows:

- **Remote clients with `turn-handover`:** The outgoing server finishes in-flight write tools, sends `turn-handover` (`after` and `withinMs`), saves the turn cursor and completed write results in `planner_link_holds`, and exits. The new server resumes the same reply without replaying frames. If the client doesn't return within the window (at least 30 seconds), Chat posts a reconnect notice. See [A turn across a restart](agent-connection.md#a-turn-across-a-restart).
- **Other turns:** Stopped cleanly with a notice:
  - Read-only turns re-queue once in place, and `HARNESS=atomic` turns that might have changed state re-queue once from their saved session.
  - `HARNESS=remote` turns that started running offer **Retry** (because the machine runs its own tools).
  - Turns still opening their Planner session when drain began sent nothing under any harness; their message re-queues with the notice "A restart interrupted this reply, so @NAME's message waits to be answered again." for the new server to run once.
  - Background jobs return to `pending` without spending retry attempts. Unclean crashes defer recovery to the next server from last saved state (see [Chat](chat.md)).

**Rollback:** Keep migrations expand-only so old and new slots can share PostgreSQL during handover. Rolling back past new migrations requires restoring a pre-upgrade backup.

## Verify locally and under load

To run the two-slot Docker Compose handover test locally, run these commands:

```bash
docker build --tag chopin:one .
bun scripts/overlap.ts compose up --image chopin:one
docker build --build-arg PREVIOUS_IMAGE=chopin:one --tag chopin:two .
bun scripts/overlap.ts compose deploy --image chopin:two
bun scripts/overlap.ts compose down
```

To run the browser handover suite (set `CHOPIN_E2E_PROXY=caddy` to test against real Caddy), run:

```bash
bun run e2e e2e/handover.e2e.ts
```

To stress-test handovers under concurrent editors, Model Context Protocol (MCP) clients, pool builds, and Planners, run:

```bash
bun scripts/deploy-under-load.ts \
  --mode compose \
  --image chopin:two \
  --documents 20 \
  --editors 60 \
  --hand-overs 10 \
  --type-ms 1000
```

`scripts/deploy-under-load.ts` (and the manual `.github/workflows/deploy-under-load.yml` workflow) asserts zero non-zero exits, a failover gap of 750 ms or less, zero non-2xx HTTP responses, zero lost or duplicated edits or Planner turns, zero dropped pool Planners, and completed builds. Keep server CPU under 90% so readiness checks and draining finish inside `stop_grace_period`.

## Scope limits

This guide doesn't cover these unimplemented capabilities:

- **Release safety (Stage 2):** Automated expand-only migration checks, canary rollback, and out-of-band migrations aren't implemented.
- **Multi-process scaling (Stage 3):** Multiple active writer servers with per-document routing aren't implemented.
- **Load test scheduling:** Scheduled load runs aren't implemented; run `.github/workflows/deploy-under-load.yml` manually from GitHub Actions.
