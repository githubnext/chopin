# Deploys nobody can see

Chopin supports zero-downtime restarts on a single server so editors and active Planners see no reload, banner, lost keystroke, or duplicate reply.

**How it works:** Run two container slots (`chopin-a` and `chopin-b`) behind a reverse proxy on one PostgreSQL database. Start the new slot in standby (`HANDOVER=wait`), then stop the old slot so it drains cleanly and hands the `chopin:writer` lease over in under a second.

This covers Stage 1 (overlapping restarts on one host). [`deploy/overlap`](../deploy/overlap) provides a reference Caddy and Docker Compose setup.

## What happens in a deploy

Starting the new slot with `HANDOVER=wait` while the old slot holds `chopin:writer` puts it in **standby**:

- `GET /api/health/live` returns `200 standby`; `GET /api/health/ready` returns `503`.
- Static assets serve immediately; other requests wait up to `HANDOVER_HOLD_MS` before returning `503` with `Retry-After: 1`.
- Every 100 ms, standby checks the lease lock-free (`leases.peek`) and claims it once released or expired.

Sending `SIGTERM` to the **old** slot drains it in four phases:

1. **Stop taking new work:** Sends `Connection: close` on HTTP responses, stops refreshing GitHub tokens, and stops starting new Planner turns (`invoke_planner` returns `planner-unavailable`).
2. **Wait for active Planner turns:** Waits up to `HANDOVER_TURN_WAIT_MS` without dropping WebSockets. At the deadline, `turn-handover` remote turns hand off to the new server ([A Planner turn across a deploy](#a-planner-turn-across-a-deploy)); other running turns stop cleanly and re-queue once if appropriate.
3. **Checkpoint documents:** Saves and checkpoints open documents while still serving.
4. **The cut (in strict order):**
   1. `/api/health/ready` returns `503 draining` for `HANDOVER_UNREADY_MS` while still finishing requests (logs readiness-check count; zero indicates proxy misconfiguration).
   2. Stops accepting new TCP connections while keeping open sockets alive.
   3. Waits up to `HANDOVER_REQUEST_WAIT_MS` for in-flight HTTP calls, aborting leftovers.
   4. Stops document edits, commits final state, and saves remote Planner holds to `planner_link_holds`.
   5. Releases `chopin:writer`.
   6. Sends restart notices, closes WebSockets with code `1012`, and exits `0`.

The new slot claims the lease within ~100 ms, marks `/api/health/ready` `200`, and serves held requests (~750 ms worst-case budget; browsers stay silent for 5 s after an announced restart). Unacknowledged editor updates replay cleanly, and Chat messages sent during the cut resend with the same request ID.

## Reverse proxy requirements (Caddy reference)

Your proxy must actively poll `/api/health/ready` (at ~250 ms, shorter than `HANDOVER_UNREADY_MS`), queue and retry all HTTP methods while no slot is ready, leave open WebSockets alone, and never synthesize `4xx` errors during failover.

Verified [`deploy/overlap/Caddyfile`](../deploy/overlap/Caddyfile) (Caddy 2.11):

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

Omit `lb_retry_match`; if you raise `health_fails` to `2`, double `HANDOVER_UNREADY_MS` plus margin.

## Two-slot deploy procedure

Never run bare `docker compose up --detach`, which recreates both slots at once. Always target only the idle slot:

1. Build the new image with `--build-arg PREVIOUS_IMAGE=<running-image>` so open tabs keep loading old JS chunks. Migrations run at startup and must be **expand-only**.
2. `docker compose pull chopin-a chopin-b`
3. `docker compose up --detach --no-deps chopin-<idle-slot>`
4. Poll the new slot's `GET /api/health/live` until `200 standby` (or `200 ready`).
5. Sleep at least `health_timeout + health_interval` (1.5 s) so proxy DNS discovers the new slot.
6. `docker compose stop chopin-<serving-slot>` (graceful `SIGTERM`).
7. Confirm `GET /api/health/ready` returns `200` on the new slot.

| Setting                                      | Reference value            | Notes                                                       |
| -------------------------------------------- | -------------------------- | ----------------------------------------------------------- |
| `HANDOVER`                                   | `wait`                     | On both slots.                                              |
| `HANDOVER_UNREADY_MS`                        | `300`                      | Proxy `health_interval` + 50 ms.                            |
| `HANDOVER_TURN_WAIT_MS` / `_REQUEST_WAIT_MS` | `10000` / `1000`           | Defaults; ensure sum + 3 s fits inside `stop_grace_period`. |
| `HANDOVER_PLANNER_WINDOW_MS` / `_HOLD_MS`    | `10000` / `20000`          | Remote Planner reconnect window and standby hold cap.       |
| `stop_grace_period` / `HEALTHCHECK`          | `30s` / `/api/health/live` | Never point container `HEALTHCHECK` at `/api/session`.      |

Both slots must share identical `SESSION_ENCRYPTION_KEY`, `APP_ORIGIN`, `PREVIOUS_ORIGINS`, and `GITHUB_APP_CLIENT_ID` (and `/var/lib/chopin` under `HARNESS=atomic`).

## A remote Planner and its machine

- **Persisted holds:** At the cut, Chopin saves active remote Planner links, sessions, open questions, and unacknowledged answers to `planner_link_holds` for `HANDOVER_PLANNER_WINDOW_MS` (counted from lease load). Chat requests, `invoke_planner`, and Retry wait inside that window and model pickers keep their state until the client reports back.
- **Fast reconnect (`restart-notice`):** Clients receive `restarting` (`reconnectWithinMs`) before close `1012` and retry `resume` every 250 ms. Pool runner `chopin_p_` credentials validate immediately from PostgreSQL with no `401`. See [Agent connection](agent-connection.md#when-the-server-is-restarting).

## A Planner turn across a deploy

- **Remote clients with `turn-handover`:** Old server finishes in-flight write tools, sends `turn-handover` (`after`, `withinMs`), saves the turn cursor and completed write results in `planner_link_holds`, and exits. The new server resumes the same reply cleanly without replaying frames (if the client does not return within the ≥30 s window, Chat posts a reconnect notice). See [A turn across a restart](agent-connection.md#a-turn-across-a-restart).
- **Other turns:** Stopped cleanly with a notice; read-only or `HARNESS=atomic` turns re-queue once in place, and background jobs return to `pending` without spending retry attempts.

**Rollback:** Keep migrations expand-only so old and new slots can share PostgreSQL during handover. Rolling back past new migrations requires restoring a pre-upgrade backup.

## Verify locally and under load

```bash
# Two-slot Compose handover test:
docker build --tag chopin:one .
bun scripts/overlap.ts compose up --image chopin:one
docker build --build-arg PREVIOUS_IMAGE=chopin:one --tag chopin:two .
bun scripts/overlap.ts compose deploy --image chopin:two
bun scripts/overlap.ts compose down

# Browser handover suite (use CHOPIN_E2E_PROXY=caddy for real Caddy):
bun run e2e e2e/handover.e2e.ts

# Stress test with concurrent editors, MCP, pool build, and Planners:
bun scripts/deploy-under-load.ts --mode compose --image chopin:two \
  --documents 20 --editors 60 --hand-overs 10 --type-ms 1000
```

`scripts/deploy-under-load.ts` (and manual `.github/workflows/deploy-under-load.yml`) enforces zero non-zero exits, ≤750 ms failover gap, zero non-2xx HTTP responses, zero lost/duplicated edits or Planner turns, zero dropped pool Planners, and completed builds. Keep server CPU below ~90% so readiness checks and draining complete inside `stop_grace_period`.

## What is not done

- **Release safety (Stage 2):** Automated expand-only migration checks, canary rollback, and out-of-band migrations.
- **Multi-process scaling (Stage 3):** Multiple active writer servers with per-document routing.
- **Scheduled load runs:** `deploy-under-load.yml` currently runs manually.
