# Deploys nobody can see

Chopin supports zero-downtime restarts on a single server so people editing documents or chatting with a Planner see no reload, no banner, no lost keystroke, and no duplicate agent reply.

**How it works in one sentence:** you run two container slots (`chopin-a` and `chopin-b`) behind a reverse proxy on one PostgreSQL database, start the new version in standby (`HANDOVER=wait`), and stop the old version so it drains cleanly and hands the single-writer database lease to the waiting slot in under a second.

This guide covers Stage 1 of zero-downtime upgrades (overlapping restarts on one host). Later stages (automated migration safety checks, multi-writer scaling, and rolling connector updates) are listed under [What is not done](#what-is-not-done). Chopin does not bundle a reverse proxy; [`deploy/overlap`](../deploy/overlap) provides a reference Caddy and Docker Compose setup for local testing.

## What happens in a deploy

When you start the new container with `HANDOVER=wait` while the old container still holds the `chopin:writer` database lease, the new container boots in **standby** instead of exiting:

- `GET /api/health/live` returns `200 standby`, while `GET /api/health/ready` returns `503`.
- Static frontend files are served immediately. Any other HTTP request or WebSocket upgrade waits up to `HANDOVER_HOLD_MS` before returning `503` with `Retry-After: 1` (a safety net if a proxy cannot queue requests).
- Every 100 ms, the standby container checks the lease row with a lock-free read and claims the lease only once it sees the old process release it (or expire).

Once the new container is warm, your deploy script sends `SIGTERM` to the **old** container. The old process then drains in four phases:

1. **Stop taking new work:** Stays ready and serves active users, sends `Connection: close` on every HTTP response so the proxy closes idle keep-alive sockets, stops refreshing GitHub tokens, and stops starting new Planner turns (browser requests wait to be resent to the new server; `invoke_planner` calls return `planner-unavailable` so callers can retry).
2. **Wait for active Planner turns:** Lets running turns (in Chat and threads) finish for up to `HANDOVER_TURN_WAIT_MS` without dropping WebSockets. At the deadline, any turn still running on a `turn-handover` remote client is handed off to the new server (see [A Planner turn across a deploy](#a-planner-turn-across-a-deploy)). Any other running turn stops with a notice, and a human message whose reply was cut re-queues once for the new server to pick up.
3. **Checkpoint documents:** Saves and checkpoints all open documents while still serving.
4. **The cut (in strict order):**
   1. `GET /api/health/ready` switches to `503 draining` for the entire `HANDOVER_UNREADY_MS` window while the server still finishes incoming requests. It logs how many readiness checks arrived (zero means the proxy is not checking readiness actively).
   2. Stops accepting new TCP connections without dropping existing sockets.
   3. Waits up to `HANDOVER_REQUEST_WAIT_MS` for in-flight HTTP requests to finish. Any request still running at the deadline has its connection closed without a response (its handler is aborted, and the event is logged).
   4. Stops admitting document edits, commits remaining state, and writes active remote Planner link holds to PostgreSQL (see [A remote Planner and its machine](#a-remote-planner-and-its-machine)).
   5. Releases the `chopin:writer` database lease.
   6. Sends a restart notice to connected clients, closes WebSockets with code `1012`, and exits `0`.

**What happens to in-flight user actions:**

- **Chat messages:** Any message already admitted before step 4 commits and returns normally. Messages sent during step 4 receive no reply; the browser sees the `1012` close and resends the message with the same request ID to the new server, saving it once without showing an error.
- **Document edits:** The editor keeps unacknowledged updates locally and replays them cleanly after reconnecting.
- **Build button presses:** Not automatically resent by the page; if one hits the cut, the user can click again.
- **MCP requests:** No new request enters after step 2. Only a request still running past the step 3 timeout gets dropped (the proxy retries `GET` and returns `502` for non-`GET`). `invoke_planner` calls hitting a closed Chat return `planner-unavailable`, which callers retry through the proxy once the new slot is ready.

The new container claims the lease within ~100 ms, finishes startup, switches `/api/health/ready` to `200`, and retires any legacy deferred-turn rows (see [Storage](storage.md#a-live-database-from-an-earlier-release)). The proxy adopts the new slot, forwards held requests, and browser tabs reconnect quietly before showing any offline notice.

### The latency budget

Measured from the moment the old server releases the lease (when WebSockets close), the handover targets:

| Step                                                    | Target budget              |
| ------------------------------------------------------- | -------------------------- |
| Standby process sees lease release                      | 100 ms (poll interval)     |
| New process finishes startup under the lease            | 300 ms                     |
| Reverse proxy active health check marks new slot ready  | 250 ms (health interval)   |
| Proxy retries a held request against the ready slot     | 100 ms (`lb_try_interval`) |
| **Worst-case total from lease release to first answer** | **~750 ms**                |

Browser tabs reconnect within ~1.2 s and do not show a "reconnecting" banner until 1.5 s (or 5 s after an announced restart), leaving comfortable margin. In local tests with `bun scripts/overlap.ts` (20 process handovers and 10 Compose deploys), zero HTTP requests failed and handover gaps measured 94 to 379 ms (with one Compose outlier at 1.19 s).

## What the proxy must do

Whether users notice a restart depends heavily on the reverse proxy in front of Chopin. Your proxy must:

- **Actively poll `/api/health/ready`:** Route new traffic only to an upstream returning HTTP `200`, at a short interval (for example 250 ms). Passive-only checks miss the unready window and route requests to a shutting-down listener.
- **Match `HANDOVER_UNREADY_MS` to the poll interval:** Set `HANDOVER_UNREADY_MS` slightly longer than the proxy's health interval (for example `300` ms for a `250` ms check). Check the server logs on deploy; zero readiness checks logged during the window indicates a proxy misconfiguration.
- **Queue and retry requests while no slot is ready (for all HTTP methods):** Covers the brief sub-second gap between lease release and the next health check.
- **Leave open WebSockets alone:** Do not tear down active WebSockets when a slot turns unready; Chopin closes them itself right after releasing the lease.
- **Never synthesize 4xx errors during failover:** Older browser tabs treat a `4xx` on reconnect as a permanent refusal and stop retrying.

Health endpoints (`/api/health/live` and `/api/health/ready`) require no authentication and return a short plain-text status word.

### Caddy reference configuration

[`deploy/overlap/Caddyfile`](../deploy/overlap/Caddyfile) shows the verified Caddy setup:

```caddyfile
reverse_proxy chopin-a:8787 chopin-b:8787 {
	lb_policy first
	lb_try_duration 5s
	lb_try_interval 100ms
	health_uri /api/health/ready
	health_interval 250ms
	health_timeout 1s
	health_status 200
}
```

Why each setting matters (verified on Caddy 2.11.9):

- `lb_policy first` always picks the single ready slot because only the lease holder returns `200` on `/api/health/ready`.
- `lb_try_duration 5s` holds incoming requests across the unready window, in-flight drain, and lease handover for every HTTP method (`GET`, `POST`, `PUT`, `DELETE`). Without it, requests hitting a closed listener fail immediately with `502`.
- `lb_try_interval 100ms` and `health_interval 250ms` keep failover well below Caddy's defaults (250 ms and 30 s).
- `health_timeout 1s` with `health_fails 1` detects a stalled process quickly because `/api/health/ready` reads only in-memory state (no database query). If you raise `health_fails` to `2`, double `HANDOVER_UNREADY_MS` plus margin so two `503` checks fit inside the window.
- Omit `lb_retry_match`: the old process never rejects already-routed requests with `503`, and retrying `503` under `lb_policy first` only loops against the same upstream.

Place the `reverse_proxy` block inside your production site block and validate with `caddy validate` before deploying.

## Two slots and a deploy script

Define two identical services (`chopin-a` and `chopin-b`) pointing at the same image tag, configuration, and PostgreSQL database, both with `HANDOVER=wait`.

Never run bare `docker compose up --detach` after updating the image: Compose would recreate both slots simultaneously and cause downtime. Always target only the idle slot:

1. **Build the image carrying previous frontend assets:** Pass the currently running image as `PREVIOUS_IMAGE` (`docker build --build-arg PREVIOUS_IMAGE=<running-image>`) so open browser tabs keep loading their lazy JS chunks during the transition (see [Self-hosting](self-hosting.md#deploy-the-docker-image)). Database migrations run at container startup and must be **expand-only** (see [Rollback](#rollback)).
2. **Pull only the app slots:** `docker compose pull chopin-a chopin-b` (avoids unintentionally pulling a new database or proxy image).
3. **Start the idle slot:** `docker compose up --detach --no-deps chopin-<idle-slot>`.
4. **Wait for standby health:** Poll the new slot's `GET /api/health/live` until it returns `200 standby` (or `200 ready` if the old slot had already crashed).
5. **Let the proxy discover the new slot's DNS name:** Sleep at least `health_timeout + health_interval` (1.5 seconds for the reference Caddy config) before stopping the old slot, because Docker DNS lookup delays on a stopped container name otherwise extend the gap.
6. **Stop the old slot gracefully:** `docker compose stop chopin-<serving-slot>` (sends `SIGTERM` and waits up to `stop_grace_period`).
7. **Verify readiness:** Confirm `GET /api/health/ready` returns `200` on the new slot. Keep the stopped old container around until you trust the release, then alternate slots on the next deploy.

If the new slot fails before reaching standby (bad config or failed migration), the old slot keeps serving unaffected: simply stop the failed container and fix the issue.

### Settings

| Scope                   | Setting                         | Reference value                         |
| ----------------------- | ------------------------------- | --------------------------------------- |
| Both slots              | `HANDOVER`                      | `wait`                                  |
| Both slots              | `HANDOVER_UNREADY_MS`           | `300` (health interval + 50 ms)         |
| Both slots (optional)   | `HANDOVER_TURN_WAIT_MS`         | `10000` (default)                       |
| Both slots (optional)   | `HANDOVER_REQUEST_WAIT_MS`      | `1000` (default)                        |
| Both slots (optional)   | `HANDOVER_PLANNER_WINDOW_MS`    | `10000` (default)                       |
| Both slots (optional)   | `HANDOVER_HOLD_MS`              | `20000` (default)                       |
| Compose service         | `stop_grace_period`             | `30s`                                   |
| Image build             | `PREVIOUS_IMAGE` build arg      | Currently running image                 |
| Container `HEALTHCHECK` | Liveness probe                  | `GET /api/health/live`                  |
| Both slots              | Shared volume `/var/lib/chopin` | Preserves `HARNESS=atomic` working dirs |

Full variable descriptions live in [Self-hosting](self-hosting.md#runtime-configuration).

Keep three operational constraints in mind:

- Ensure `HANDOVER_TURN_WAIT_MS + HANDOVER_UNREADY_MS + HANDOVER_REQUEST_WAIT_MS + ~3s` fits comfortably inside `stop_grace_period`; otherwise Docker kills the old container before it releases the lease and the new slot waits out the 30-second lease TTL (causing visible downtime).
- Both slots must share identical `SESSION_ENCRYPTION_KEY`, `APP_ORIGIN`, `PREVIOUS_ORIGINS`, and `GITHUB_APP_CLIENT_ID`; never rotate those in the same deploy as a code upgrade.
- Container health checks must hit `/api/health/live`, not `/api/session`, because standby slots hold normal requests.

## A remote Planner and its machine

Under `HARNESS=remote`, external Planner clients and pool machines also survive overlapping restarts cleanly:

- **Persisted holds:** At the cut, the old server saves each active remote Planner's sessions, open questions, and unacknowledged answers to `planner_link_holds` with a handover window of `HANDOVER_PLANNER_WINDOW_MS`. The new server starts counting that window only once it loads the hold. While the client is reconnecting inside the window, the document still displays the machine as connected. A Chat message, `invoke_planner` call or Retry sent right then waits for the client to resume and then goes ahead; it is refused only if the window runs out without the client coming back, and the draft is kept. The composer's model picker also stays as it was: the new server tells the room what the Planner offers only once the client is back and has reported its models (or the window has run out), never a person's own account list in between.
- **Fast client reconnect (`restart-notice`):** Clients that advertise `restart-notice` receive a `restarting` frame with `reconnectWithinMs` before the `1012` close, reconnect immediately, and retry `resume` every 250 ms on `retry` responses. If the client beats the owner's browser tab back to the new server, the server holds `resume` until the browser cookie restores the session. See [Agent connection](agent-connection.md#when-the-server-is-restarting).
- **Clients without `restart-notice`:** See a `1012` close and reconnect on their normal backoff; if that exceeds the handover window, the document shows the machine as away until it reconnects.
- **Paired machine backends:** Because issued Planner credentials are stored by hash in PostgreSQL, the new server accepts valid credentials immediately with no `401`. Restored holds count as active documents on the new server so the connector's first poll keeps running those Planners rather than stopping them.

## A Planner turn across a deploy

A reply still running when `HANDOVER_TURN_WAIT_MS` ends is handled in one of two ways:

- **Remote clients with `turn-handover`:** The old server finishes any already-started document writes, sends `turn-handover` to keep the turn running, records the turn's cursor (`seq`), completed write results, and reply digest in `planner_link_holds` before releasing the writer lease, and exits. The new server holds Chat busy until the client resumes and continues seamlessly in the same reply without replaying already-applied frames. If the client does not return within the handover window (at least 30 seconds), Chat ends the reply with a reconnect notice. See [A turn across a restart](agent-connection.md#a-turn-across-a-restart).
- **All other turns** (in-process harnesses, remote clients without `turn-handover`, or background jobs): The old server stops the turn with a notice in Chat.
  - A person's message whose reply was stopped re-queues once in place: it restarts cleanly if the stopped turn made only read calls, continues from the saved Atomic session if it made writes under `HARNESS=atomic`, or leaves the notice and **Retry** button otherwise.
  - Background jobs return to `pending` without spending retry attempts.
  - On an ungraceful crash, the next server marks interrupted replies with a notice and offers **Retry**.

Handover state lives inside `planner_link_holds` rather than the document sidecar, so rolling back never breaks document loading (an older release ignores handed-over turns in a hold and ends them as before). However, rolling back to a release that reads `chat_queue` without restart-recovery metadata will start a re-queued message as a brand-new turn—even after a stopped reply that already called a write tool.

## Rollback

- **Expand-only migrations:** Whenever an old and new server share a database during a deploy, migrations must only add tables or columns and never drop or rename fields the running release reads. Breaking schema cleanups require a stop-then-start deploy.
- **Rolling back past new migrations:** Earlier releases refuse unknown migration IDs, so rolling back across newly applied migrations requires restoring a database backup taken before those migrations.
- **Legacy deferred-turn rows:** Retiring old `planner_deferred_turns` rows adds no new migration and leaves the table intact, so rolling back requires no database restore for that change.

## Try it locally

`scripts/overlap.ts` runs repeated overlapping handovers behind Caddy while continuously sending requests, failing if any request returns non-2xx, the gap exceeds `--max-gap-ms` (default 1.5 s), or an old process exits non-zero:

```bash
# Test two Docker Compose slots (production-like flow):
docker build --tag chopin:one .
bun scripts/overlap.ts compose up --image chopin:one
docker build --build-arg PREVIOUS_IMAGE=chopin:one --tag chopin:two .
bun scripts/overlap.ts compose deploy --image chopin:two
bun scripts/overlap.ts compose down

# Test 20 local process handovers against a disposable database:
bun run build
bun scripts/overlap.ts processes --database 'postgresql://chopin:chopin@127.0.0.1:5432/overlap' --hand-overs 20
```

### Browser handover test

`e2e/handover.e2e.ts` (included in `bun run e2e`) exercises full browser handovers with live typing, unsent drafts, open comments, MCP sessions, paired machine Planners, and browser-owned Planners (including foreground, background-throttled, and frozen tabs via DevTools protocol in `e2e/background-browser.ts`).

Key behaviors verified by the browser test:

- Continuous typing across a restart produces zero connection banners, zero reloads, and every typed character saved once in order.
- Active Planner turns finish cleanly without being cut off or duplicated; messages sent during the handover window either steer the running turn or are sent again by the browser to the new server, which holds them until the Planner is back, without any being refused, lost or left at "Sending"; the composer's model picker doesn't change across a deploy; messages already waiting in line when the deploy begins are saved with their document and started by the new server.
- Open Decision cards remain answerable across a restart, and answers reach the resumed Planner exactly once.
- Background and frozen tabs defer the offline grace timer until the tab is visible or unfrozen (`countGrace`), avoiding false offline flashes. (A tab kept frozen by the browser longer than the 10 s handover window is a known bounded exception where the Planner appears away until thawed.)
- Measured handover gaps across 88 local runs averaged 238 ms (117 to 361 ms behind Caddy), well within the 750 ms target. Run `CHOPIN_E2E_PROXY=caddy bun run e2e e2e/handover.e2e.ts` to test against the real Caddy container instead of the built-in `e2e/holding-proxy.ts`.

## Deploy under load

`scripts/deploy-under-load.ts` (also runnable via the manual `.github/workflows/deploy-under-load.yml` workflow) stress-tests repeated overlapping deploys with concurrent editors, MCP clients, a pool machine running a build, a pool machine per document running its Planner, and continuous Planner requests:

```bash
# Against two local host processes with Caddy in Docker:
bun run build
bun scripts/deploy-under-load.ts --database 'postgresql://chopin:chopin@127.0.0.1:5432/chopin' \
  --documents 20 --editors 60 --hand-overs 10 --type-ms 1000

# Against the built Docker image in two-slot Compose mode:
docker build --tag chopin:load .
bun scripts/deploy-under-load.ts --mode compose --image chopin:load \
  --documents 20 --editors 60 --hand-overs 10 --type-ms 1000
```

Use `--proxy holding` if Docker is unavailable, `--report <path>` to save the JSON report (default `.scratch/deploy-under-load.json`), and `--restart-jitter-ms` to tune client reconnect jitter.

### Pass/fail gates

The run exits non-zero if any of these gates fail:

| Gate                                                                                                 | What it guarantees                      |
| ---------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Every old server exits `0`                                                                           | Clean drain within `stop_grace_period`  |
| First proxied response arrives within 750 ms of lease release (`--max-gap-ms`)                       | Within handover latency budget          |
| Zero non-2xx HTTP responses (except documented non-GET requests closed at the in-flight cut timeout) | Restarts stay invisible to HTTP callers |
| Every client reconnects within the quiet window (5 s for announced restarts, 1.5 s otherwise)        | No visible disconnect banner            |
| Zero forced `replaced` document resets                                                               | No jarring editor resets                |
| Every typed word appears in PostgreSQL exactly once and in order                                     | Zero lost or duplicated edits           |
| Every Planner request is handled once (started, steered, or cleanly refused) with none stuck waiting | No lost or duplicated Planner turns     |
| Every MCP and API call succeeds                                                                      | External agents keep working            |
| No remote Planner is dropped or misses its resume window                                             | Machines stay visibly connected         |
| Background build finishes `Built` with all tasks completed and PRs reported                          | Long-running machine builds survive     |

### Measured baseline results

Tested on a 256-core Linux host with Bun 1.4.4, PostgreSQL 17, and Caddy 2.11 (all gates passing):

| Scenario                                                      | Deploys | First answer after lease release | Non-2xx responses | Words lost/doubled |
| ------------------------------------------------------------- | ------- | -------------------------------- | ----------------- | ------------------ |
| Docker image, 20 docs, 60 clients, 1 word/sec, 4 MCP sessions | 10      | 183 to 288 ms                    | 0 of 15,136       | 0 of 6,638         |
| Docker image, 3 docs, 6 clients, active machine build         | 3       | 227 to 592 ms                    | 0 of 4,201        | 0 of 794           |
| Host processes, 20 docs, 60 clients, Caddy                    | 10      | 146 to 354 ms                    | 0 of 13,218       | 0 of 6,038         |

Findings from load testing:

- **HTTP failover stays well inside 750 ms** with zero dropped requests.
- **Cold-start reconnect surge at 60 clients:** Under 60 concurrent clients on 20 documents, ~10% of clients took between 1.5 s and 2.8 s to reopen their document (inside the 5 s announced-restart window, but above the stricter 1.5 s target) because the fresh server opens all 20 documents from scratch on one thread. At 20 clients or fewer, all reconnects stayed under 1.5 s.
- **CPU headroom is essential:** A single-process server already saturated near 100% CPU (for example 240 edits/sec) cannot answer readiness checks or drain within `stop_grace_period`. Watch old-process CPU in the load report; values above ~90% mean the host is overloaded rather than measuring deploy latency.

## What is not done

These later stages from the zero-downtime design are not implemented yet:

- **Release safety (Stage 2):** automated expand-only migration verification, canary checks with automatic rollback, relaxed migration-ID validation for rollbacks, and running migrations outside the startup critical path.
- **Multi-process scaling (Stage 3):** running multiple active servers simultaneously with document-level ownership and routing.
- **Connected machine upgrades (Stage 4):** automatically updating `chopin` CLI connectors while idle and resuming runs.
- **Scheduled load runs:** `deploy-under-load.yml` currently runs only when triggered manually.
