# Deploys nobody can see

This guide explains how to deploy Chopin updates on a single server with zero downtime. Editors and active Planners then see no reload, no banner, no lost keystroke, and no duplicate reply. It is for operators who run Chopin behind a reverse proxy. It covers Stage 1 (overlapping restarts with two slots on one host). It does not cover active-active scaling across many hosts.

For zero downtime, run two container slots (`chopin-a` and `chopin-b`) behind a reverse proxy. The two slots share one PostgreSQL database. Start the idle slot in standby (`HANDOVER=wait`). Then stop the active slot, so that it finishes its drain before it gives the `chopin:writer` lease to the new slot. For a reference configuration of Caddy and Docker Compose, see [`deploy/overlap`](../deploy/overlap).

## Handover lifecycle

When you start the new slot with `HANDOVER=wait` while the active slot holds `chopin:writer`, the new slot goes into **standby**. These rules apply in standby:

- **Health endpoints:** `GET /api/health/live` returns `200 standby` while the slot waits, and `200 live` after that. `GET /api/health/ready` returns `503`. `GET /api/health/handover` returns `200 standby`. It stays `200` through startup and for 2 seconds after readiness. Then it returns `503 steady`, so that steady-state deploys send handover pre-connects to the incoming standby. If a second deploy starts within that grace window of 2 seconds, clients use `/ws` instead, with no error.
- **Held requests:** Health checks and production static assets load immediately. These rules apply to other requests, which include pre-connected `/ws/handover` upgrades:
  - They wait up to `HANDOVER_HOLD_MS`, and then return `503` with `Retry-After: 1`.
  - Standby holds 512 requests at the same time at most, of all kinds. At that limit, it returns `503` immediately for each new request that it would hold.
  - The slot runs authentication and admission only after it holds `chopin:writer` and is ready.
  - For a call to `/mcp`, the body of the `503` is a JSON-RPC error. This error tells that Chopin restarts, that nothing in the request ran, and to send it again.
- **Release at readiness:** At readiness, ordinary held requests continue immediately. Parked `/ws/handover` upgrades continue after random delays, spread across a window of up to 150 ms, to decrease the burst of reconnects. The window size comes from the count of parked `/ws/handover` upgrades, at a target of 840 each second, with a cap of 150 ms. Other held requests do not count.
- **Lease watch:** Standby listens on PostgreSQL `NOTIFY` (`chopin_writer_lease`), so that it wakes immediately when the active slot releases the lease. It also checks without a lock (`leases.peek`) every 100 ms. This check is a backstop for a lease that expires after a crash, or for a listener that stopped.
- **Key Vault:** Stored credentials can be sealed under Key Vault. Then, while standby waits, Key Vault unwraps the keys of the stored sign-ins, and of the AI credentials of their people. As a result, the takeover makes fewer requests to Key Vault. This is best effort, within limits ([Seal stored credentials under a Key Vault key](self-hosting.md#seal-stored-credentials-under-a-key-vault-key)).

When you send `SIGTERM` to the active slot, it drains in four phases:

1. **It stops new work:** These rules apply:
   - It sends `Connection: close` on HTTP responses, stops the refresh of GitHub tokens, and starts no new Planner turns.
   - An `invoke_planner` instruction, or an `orchestrate` `instruct` instruction, that comes during this time waits in the line, saved. The new server starts it.
   - An automatic follow-up that would run immediately stays. The new server sends it as soon as its Planner can accept it.
   - It starts no experiment sweeps, and no cleanup of expired machine connections. It waits for that work if it already runs, including cleanup that a connecting machine started. A slow sweep delays the cut.
   - While it waits, the server logs the pending work and `experiment_sweep_drain_ms` every 30 seconds. Then it logs the final wait.
2. **It waits for active Planner turns:** It waits up to `HANDOVER_TURN_WAIT_MS`, and does not drop WebSockets. At the deadline, `turn-handover` remote turns go to the new server (see [A Planner turn across a deploy](#a-planner-turn-across-a-deploy)). Other running turns stop cleanly, and go back into the line one time where applicable.
3. **It checkpoints documents:** It saves and checkpoints open documents, and continues to serve traffic.
4. **It runs the cut in this strict sequence:**
   1. It returns `503 draining` from `/api/health/ready` and `/api/health/handover` for `HANDOVER_UNREADY_MS`. These rules apply during this time:
      - It finishes requests in progress, and continues to acknowledge edits on open WebSockets.
      - It logs the count of readiness checks. A count of zero shows that the proxy is not configured correctly.
      - When `HANDOVER=wait` is enabled, it sends an early `session:restarting` notice to open document sockets (`early: true`, `nextPath: "/ws/handover"`). It does not close them. As a result, browsers pre-connect to the standby slot during `unready`.
   2. It stops new TCP connections, and keeps open sockets alive.
   3. It waits up to `HANDOVER_REQUEST_WAIT_MS` for HTTP calls in progress, and cancels the calls that remain. A call of a machine connector that waits for work gets an answer immediately, with no work. As a result, the connector asks the new slot.
   4. It stops document edits, commits the final state, and saves remote Planner holds to `planner_link_holds`.
   5. It waits up to 20 seconds (from phase 1) for GitHub token refreshes in progress to save their answers. Then it releases `chopin:writer`. If a refresh still ran after 20 seconds, or could not store its answer, it logs one warning. The warning gives the count, and lists the sign-ins of those refreshes. Without this wait, used refresh tokens would fail at reload (see [When GitHub refuses a token refresh](authentication.md#when-github-refuses-a-token-refresh)).

      During a Key Vault outage under a credential retirement, the slot can hold renewals in memory ([`/api/health/credentials`](self-hosting.md#health-endpoints-and-smoke-test)). Before it releases the lease, the slot tries one more time to store them. It waits 20 seconds at most for these renewals. These rules apply to each renewed sign-in token that it did not store:
      - First, Chopin marks the custody record of the token as unknown. If it cannot mark the record, or the renewal was already stored, it revokes nothing.
      - Then it revokes at GitHub that renewed token, and only that token.
      - It clears the custody record only when GitHub confirms the revocation. If not, the record stays for an operator to acknowledge.
      - Users sign in again after their current token expires.
      - AI sign-in renewals that Chopin did not store, and renewals lost in a crash, stay in custody records for an operator.
   6. It sends restart notices, closes WebSockets with code `1012`, and exits with `0`.

The new slot wakes when the lease is released. It claims the lease, returns `200` from `/api/health/ready`, and serves the held requests. The worst-case budget is 750 ms, from the release of the lease to the first proxy response that succeeds. These rules apply to browsers:

- Browsers stay silent for 5 seconds after an announced restart.
- Editor updates without an acknowledgement are sent again, with no error.
- Chat messages sent during the cut are sent again with the same request ID.
- With `HANDOVER=wait`, the restart notice tells each browser to reconnect immediately, because the proxy holds that try until the new slot is ready.
- A server without `HANDOVER=wait` does not tell this. Each browser first waits a random time of up to 1 second, so that open tabs do not all return at the same instant.

## Reverse proxy requirements

Your reverse proxy must do these things:

- Poll `/api/health/ready` actively, faster than `HANDOVER_UNREADY_MS`. The reference polls every 100 ms with `HANDOVER_UNREADY_MS=150`. `/api/health/ready` reads only state in memory, never PostgreSQL.
- Queue and try again all HTTP methods while no slot is ready.
- Leave open WebSockets alone.
- Never make `4xx` errors itself during failover.

If no slot becomes ready before the hold timeout of the proxy, return `503` with `Retry-After`. Do this only when the proxy never sent the request to a slot. These rules apply:

- On `/oauth/token` and `/oauth/revoke`, return the JSON error `temporarily_unavailable`.
- On `/mcp`, return a JSON-RPC error that tells that nothing ran, and when to try again.
- Send the own responses of Chopin through without changes. Never change proxy `502`/`504` errors into errors that are safe to try again, because a slot possibly read the request.

The following part of [`deploy/overlap/Caddyfile`](../deploy/overlap/Caddyfile) shows a verified configuration for Caddy 2.11:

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

Each request waits up to `lb_try_duration` (5 seconds) for a ready slot. It tries again every `lb_try_interval` (25 ms) while no slot is ready. During a handover, nobody sees that wait. While no slot answers at all, each request takes about 5 seconds to get its `503`. Do not set `lb_retry_match`. If you increase `health_fails` to `2`, double `HANDOVER_UNREADY_MS`, and add a margin.

## Deploy across two slots

Run two container slots (`chopin-a` and `chopin-b`) that take turns. A new release then warms up in standby before the serving slot drains.

### Before you begin

Make sure of these conditions:

- Both slots share one PostgreSQL database. They have the same `SESSION_ENCRYPTION_KEY`, `APP_ORIGIN`, `PREVIOUS_ORIGINS`, and `GITHUB_APP_CLIENT_ID` values. When you run `HARNESS=atomic`, they also share `/var/lib/chopin`.
- Each new database migration is **expand-only**. As a result, old and new slots can share PostgreSQL during the handover.

Both slots use the handover settings in the following table:

| Setting                                      | Reference value            | Notes                                                                                                                             |
| -------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `HANDOVER`                                   | `wait`                     | Necessary on both slots.                                                                                                          |
| `HANDOVER_UNREADY_MS`                        | `150`                      | The proxy `health_interval` plus 50 ms. The default is `300`, safe for intervals up to 250 ms.                                    |
| `HANDOVER_TURN_WAIT_MS` / `_REQUEST_WAIT_MS` | `10000` / `1000`           | The defaults. Make sure that the sum plus 3 s fits in `stop_grace_period`.                                                        |
| `HANDOVER_PLANNER_WINDOW_MS` / `_HOLD_MS`    | `10000` / `20000`          | The reconnect window of a remote Planner, and the hold cap of standby.                                                            |
| `stop_grace_period` / `HEALTHCHECK`          | `60s` / `/api/health/live` | Gives time for an active experiment sweep before Docker forces a stop. Never point the container `HEALTHCHECK` at `/api/session`. |

The Docker grace period covers the full stop: background work, the wait for the Planner turn, and the readiness and request windows. It also covers document saves and the shutdown of storage. The reference grace period of 60 seconds leaves time to report a sweep that did not finish at 30 seconds. If Docker forces a stop, examine the logs of the outgoing slot for `experiment_sweep_drain_ms`. Then make the grace period longer before you try a deploy again.

### Run the two-slot deploy

Never run only `docker compose up --detach`, because it creates both slots again at the same time. Always use only the idle slot as the target:

1. Build the new image with `--build-arg PREVIOUS_IMAGE=RUNNING_IMAGE`, so that open browser tabs can continue to load earlier JavaScript chunks. Replace `RUNNING_IMAGE` with the tag of the image that serves traffic, for example `chopin:one`. BuildKit does not accept an image ID there.
2. Pull the updated images for both slots:

   ```bash
   docker compose pull chopin-a chopin-b
   ```

3. Start only the idle slot:

   ```bash
   docker compose up --detach --no-deps chopin-IDLE_SLOT
   ```

   Replace `IDLE_SLOT` with `a` or `b`.
4. Poll `GET /api/health/live` on the new slot until it returns `200 standby` (or `200 live`).
5. Wait at least `health_timeout + health_interval`, so that the DNS of the proxy finds the new slot. This is 1.1 seconds in the Caddy reference. The reference script waits 1.5 seconds.
6. Stop the active slot gracefully (`SIGTERM`):

   ```bash
   docker compose stop chopin-SERVING_SLOT
   ```

   Replace `SERVING_SLOT` with the slot that served traffic.
7. Make sure that `GET /api/health/ready` returns `200` on the new slot.

## A remote Planner and its machine

Remote Planners continue to work across overlapping restarts because of these behaviors:

- **Persisted holds:** At the cut, Chopin saves these items to `planner_link_holds`: active remote Planner links, sessions, open questions, and answers without an acknowledgement. It keeps them for `HANDOVER_PLANNER_WINDOW_MS`, counted from the load of the lease. Chat requests, `invoke_planner`, and **Retry** wait in that window. Model pickers keep their state until the client reports again.
- **Fast reconnect (`restart-notice`):** Clients get `restarting` (`reconnectWithinMs`) before the WebSocket close `1012`. They try `resume` again every 250 ms. Pool runner `chopin_p_` credentials are validated immediately from PostgreSQL, with no `401`. See [When the server is restarting](agent-connection.md#when-the-server-is-restarting).
- **Credential withdrawal:** Only the server that holds the writer lease can remove the Planner credentials of a machine. If a withdrawal finishes late, it cannot remove credentials that the next server issued.

The outgoing server can try to close an AI launch after it lost the writer lease. Then it logs that it skipped the cleanup. This message is for information only. It does not mean that the Planner lost its connection. The incoming server removes launches that it does not own, when it starts and at later sweeps. Other cleanup failures still show as errors.

## A Planner turn across a deploy

Planner turns in progress continue across a deploy as follows:

- **Remote clients with `turn-handover`:** These rules apply:
  - The outgoing server finishes the write tools in progress, and sends `turn-handover` (`after` and `withinMs`).
  - It saves the turn cursor and the results of the completed writes in `planner_link_holds`, and exits.
  - The new server continues the same reply, and does not send frames again.
  - If the client does not return within the window (at least 30 seconds), Chat posts a reconnect notice.

  See [A turn across a restart](agent-connection.md#a-turn-across-a-restart).
- **Other turns:** They stop cleanly, with a notice. These rules apply:
  - Read-only turns go back into the line one time, in place. `HARNESS=atomic` turns that possibly changed state go back into the line one time, from their saved session.
  - `HARNESS=remote` turns that started to run offer **Retry**, because the machine runs its own tools.
  - Turns that still opened their Planner session when the drain started sent nothing, under each harness. Their message goes back into the line. Chat shows the notice "A restart interrupted this reply, so @NAME's message waits to be answered again." The new server runs it one time.
  - Background jobs go back to `pending`, and do not use retry attempts. After a crash that is not clean, the next server recovers from the last saved state (see [Chat](chat.md)).

**Rollback:** Keep migrations expand-only, so that old and new slots can share PostgreSQL during the handover. To roll back past new migrations, you must restore a backup from before the upgrade.

## Verify locally and under load

To run the handover test with two Docker Compose slots locally, run these commands:

```bash
docker build --tag chopin:one .
bun scripts/overlap.ts compose up --image chopin:one
docker build --build-arg PREVIOUS_IMAGE=chopin:one --tag chopin:two .
bun scripts/overlap.ts compose deploy --image chopin:two
bun scripts/overlap.ts compose down
```

To run the browser handover suite, run this command. To test against real Caddy, set `CHOPIN_E2E_PROXY=caddy`.

```bash
bun run e2e e2e/handover.e2e.ts
```

To test handovers under load from editors, Model Context Protocol (MCP) clients, pool builds, and Planners at the same time, run this command:

```bash
bun scripts/deploy-under-load.ts \
  --mode compose \
  --image chopin:two \
  --documents 20 \
  --editors 60 \
  --hand-overs 10 \
  --type-ms 1000
```

`scripts/deploy-under-load.ts`, and the manual `.github/workflows/deploy-under-load.yml` workflow, make sure of these results:

- Zero exits with a code other than zero.
- A failover gap of 750 ms or less.
- Zero HTTP responses outside 2xx.
- Zero lost or duplicate edits or Planner turns.
- Zero dropped pool Planners.
- Completed builds.

Keep the CPU of the server below 90%, so that readiness checks and the drain finish in `stop_grace_period`.

## Scope limits

This guide does not cover these capabilities, which are not implemented:

- **Release safety (Stage 2):** Automatic checks of expand-only migrations, canary rollback, and out-of-band migrations.
- **Multi-process scaling (Stage 3):** More than one active writer server, with routing for each document.
- **Load test scheduling:** Scheduled load runs. Run `.github/workflows/deploy-under-load.yml` manually from GitHub Actions.
