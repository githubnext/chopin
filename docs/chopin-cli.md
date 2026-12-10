# Hosted runner pool and `chopin` CLI

This guide explains how the hosted runner pool of Chopin works. It also tells how operators configure the server and the pool API. Then it tells how to install and run the `chopin` command-line interface (CLI) on Linux and Windows pool virtual machines (VMs). It is for operators who build pool VM images and run pool fleets. For the sandbox internals of each operating system, see [Isolated agent sessions](sessions/README.md). For the deployment of the server, see [Self-hosting](self-hosting.md).

Chopin runs remote Planners, codebase investigations, and builds on a pool of Linux and Windows VMs that the server owns. People who use Chopin do not install the `chopin` CLI, and do not connect their own computers. Operators build pool VM images and run `chopin` on each VM. Each pool VM makes only outbound HTTPS requests. Chopin never connects inward to a VM.

## The pool

All pool VMs pull Planners, builds, and investigations from one line:

- **One VM per document (runner):** The Planner, the investigations, and the builds of a document share one leased pool VM. This VM matches the operating system (OS) and the capability needs of the document. Other documents never share that runner.
  - **What requests a runner:** These events request a runner:
    - A Chat message or a comment to the Planner.
    - A retry of a failed Chat request (by its sender) or of a comment.
    - A saved answer to a Planner decision.
    - The start of a build, or a click on **Run** on an investigation.
    - MCP calls that a member caused (see [Hand an instruction to the Planner](mcp-tools.md#hand-an-instruction-to-the-planner)).
    - Work that waits and stays after a reopen or a restart. This includes kept **Build plan** clicks, for up to an hour.
  - **Typing wake:** When a person types in the composer of Chat while the Planner sleeps, Chopin starts a speculative wake on one machine at most. This wake has no retries, no migration, and no scaler demand. If no message comes within 5 minutes, the requests that wait cancel, and leased runners sleep on the usual idle timers.
  - **What does not request a runner:** These events do not request a runner:
    - To open, read, scroll, or reconnect, or to create a document.
    - To write a draft of a comment or an answer.
    - Background checks, scheduled work, and automatic follow-ups (`as: "system"`).

    A document window that keeps the focus keeps an existing runner awake. The window reports the focus one time each minute, for up to 30 minutes after the last message, build, or turn. It does not request a new runner.
  - **Shared runner memory:** On connectors that advertise `chopin-connector-shared-budget: 1`, builds and investigations run next to the Planner, limited only by build slots. On Linux, under memory pressure (OOM), the kernel stops builds first, unless a build lowered its own score. The kernel takes back Planner memory last. For the Windows rules, see [Windows pool sessions (MXC)](sessions/windows.md#cpu-and-memory-share). On older connectors, builds wait for room from the Planner. Idle saved Planners release their room immediately (see [Run builds on the pool](implementation-lifecycle.md#running-builds-on-the-pool)).
- **Runner lifecycle:**
  - **Idle sleep:** A runner sleeps when it stays idle with a saved Planner for the idle timeout of its OS. With `SNAPSHOT_IMAGES=on`, this timeout is 5 minutes on Linux and 30 minutes on Windows. With `SNAPSHOT_IMAGES=off`, it is 30 minutes on each OS. `POOL_RUNNER_RELEASE_MINUTES` sets one value for all OSes, from 5 to 120 minutes. The release timer starts when the runner is quiet. These rules apply to Planners with unsaved files:
    - Chopin never releases their runner, however long they stay idle. A Planner whose client cannot tell that its files are saved (no `portable-idle`) counts as unsaved (see [Idle Planners and saved turns](agent-connection.md#idle-planners-and-saved-turns)).
    - The release timer starts after a later turn saves the files.
    - `GET /api/pool/machines` and `GET /api/pool/demand` show `unsavedPlanner: true` for that runner.
  - **Closing and max life:** A runner closes 12 hours after its lease. This time counts from the lease, not from the last turn or run. A runner also closes when the needs of the document become larger than the capabilities of the VM. A closing runner accepts no new work. After its active work completes, it becomes **spent**. These rules apply:
    - No timer stops turns, builds, or investigations in progress.
    - A Planner with unsaved files stays on the closing runner, and its turns continue to run there. It stops when a turn saves the files. Then the runner becomes spent. Builds and other Planners do not start on that runner.
    - A message that arrives before the save of the last turn waits up to 30 seconds for the save. A Build press, or other work for the Planner, waits the same way. If the files are saved in that time, the Planner stops, and the message runs on a different runner. If the client says that the files are not saved, or the 30 seconds pass, the message and the other waiting work run on the closing runner. So a person who keeps sending messages cannot keep a closing runner open.
    - With snapshot images on, a report that the files are saved counts only after Chopin checks the snapshot. Until then, the message keeps waiting, within the same 30 seconds.
    - Failed turns that Chopin did not send do not mark files as unsaved.
    - The next work continues silently from the saved state on a different runner. The autoscaler replaces spent VMs.

    This matches the sleep-on-idle, wake-on-message model of [Devin](https://docs.devin.ai/admin/billing/usage).
  - **Attach deadlines and two-miss stalls:** The runner closes, and the document moves, in either of these cases:
    - A Planner does not attach within 10 minutes. The time while the VM is disconnected does not count.
    - A Planner exits two times in sequence because of machine faults. Faults of the AI account of a user do not count.

    After two misses in sequence, the document claims no other VM until one of these events occurs:
    - A person asks again. A page that opens, or a Retry by a different person, does not count.
    - An operator resets the start breaker.
    - A person deletes the document.
- **A VM that loses its connection:** Chopin holds a runner for 2 minutes, so that the same VM can reconnect, in two cases:
  - Nothing of its document has started yet. An example is `--install-service` when it gives the work to the service.
  - Its connector service restarts cleanly (for example, `systemctl --user restart chopin`), or crashes and reconnects within 90 seconds.

  On a restart, these things occur:
  - Running Planner turns, builds, and investigations end. The files of the Planner stay on the disk.
  - Builds and investigations go back into the line, or report the loss of the machine.
  - Chat offers **Retry** to the sender of the interrupted message (see [Chat](chat.md#talk-with-the-planner)).

  In other cases, 90 seconds of silence, or a revocation by an operator, marks the VM as lost immediately. After 2 minutes, a held runner whose VM did not reconnect is lost, and Chat reports the unsaved files that Chopin dropped.
- **Start breaker:** Each OS has its own start breaker. As a result, a fault in the full image pauses only the Planners of that OS. These rules apply:
  - Three start failures in sequence from machine faults, on three different runners and across at least two documents, open the breaker of that OS. The status is `waiting`, with `reason: "pool-start-paused"`. New VM demand stops. Builds, investigations, and the other OS continue.
  - After 5 minutes, the breaker tries one VM half-open. The wait increases up to 1 hour. An attach that succeeds closes the breaker.
  - `POST /api/pool/start-breaker/reset` resets the breakers of all OSes, and clears two-miss stalls. It also tries again the stalled documents that have messages that wait.
- **One OS per document, and sizes:**
  - Writers choose **Linux** or **Windows** in the Chat composer. They can do this until a person first asks Chopin to work on the document. The first turn of the Planner also ends the choice, if it comes first.
  - Agents set `os` when they create a document (`linux` by default). This fixes the OS immediately.
  - After that, a change of the OS returns `409 os-fixed` (`PUT /api/documents/:id/needs`) or `os-fixed` (`set_document_needs`). For the other OS, create a new document.
  - Operators set the runner size of each OS on **Runners** (`/runners`). The default is 8 vCPU and 32 GB RAM. Linux has 2–32 cores, and Windows has 4–32 cores, at 4 GB for each core. Operators monitor the **Running**, **Idle**, and **Queued** counts.
  - Chopin sends CPU and memory caps for each size on connect and on `wait_for_work`, clamped to the host. An example is `8` CPUs and `28 GiB` for `size:8`. As a result, larger fallback VMs keep the same cap. A change of size starts at the next pool deploy.
- **Fair turns:** When the pool is full, waiting work runs in turn, by person. The person who waited longest since their last turn goes first, and the oldest work of each person goes first. Optional concurrency caps for each user (`POOL_PLANNERS_PER_USER`, `POOL_RUNS_PER_USER`) apply when you set them.
- **Identity of each requester:** A pool VM holds no personal GitHub login and no AI keys. Each launch gets these items:
  - A GitHub App token for one repository, for one hour, that gives credit to the requester (see [GitHub App identity](github-app-identity.md)).
  - Scoped AI proxy stand-ins for the payer of the turn (see [AI credentials](hosted-agent.md#ai-credentials)).
- **A slow database:** Before a VM accepts a launch as the runner of its document, the server records the lease in its database. These rules apply:
  - If the database did not record the lease within 2 seconds, the server stops its wait. The launch keeps its place in the line, and no VM gets a lease for the next 2 seconds.
  - If the database still wrote that lease, the VM accepts no work for a time. This time ends when the write ends, and the server reads the record of the VM again.
  - If not, the next request of the VM for work tries again.
  - `GET /api/pool/demand` waits 2 seconds at most for the state of the pool to update. Then it answers from what the server knows.

## Server configuration and pool API

Set `CHOPIN_OPERATORS` to the GitHub logins of the operators, separated by commas. Each operator must have signed in to Chopin one time. Operators authenticate with a browser session or with `Authorization: Bearer GITHUB_TOKEN`, where `GITHUB_TOKEN` is the GitHub bearer token of the operator.

The server reads these pool settings from its environment:

| Variable                             | Default    | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------------------------ | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHOPIN_OPERATORS`                   | unset      | GitHub logins that manage the pool, separated by commas. If it is unset, the pool is disabled.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `POOL_DEFAULT_NEEDS`                 | `os:linux` | Capability labels, separated by commas. Chopin adds them when a document names no label of that kind.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `POOL_PLANNERS_PER_USER`             | unset      | Optional maximum of Planners at the same time for each person (1–100).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POOL_RUNS_PER_USER`                 | unset      | Optional maximum of builds and investigations at the same time for each person (1–100).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `POOL_RUNNER_RELEASE_MINUTES`        | unset      | Idle minutes (5–120) before Chopin releases a runner whose Planner is saved. This applies to each runner. If it is unset: Linux 5 and Windows 30 with `SNAPSHOT_IMAGES` on, or 30 for each OS with it off.                                                                                                                                                                                                                                                                                                                                                                                                             |
| `POOL_CONNECTIONS_MAX`               | `4096`     | Maximum of live pool connections that one server process accepts at the same time (32–100,000). Each pool VM holds 4 at most.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `CHOPIN_POOL_ATTESTATION_TENANT`     | unset      | Microsoft Entra tenant ID for the pairing of Azure VMs by managed identity. Set it with the next four variables, or set none of them.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `CHOPIN_POOL_ATTESTATION_AUDIENCE`   | unset      | The token audience that Chopin requests from the Azure Instance Metadata Service (IMDS), for example `https://management.azure.com/`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `CHOPIN_POOL_ATTESTATION_RESOURCES`  | unset      | Allowed IDs of Azure resource groups or Flexible Virtual Machine Scale Sets (VMSS), separated by commas.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `CHOPIN_POOL_ATTESTATION_PRINCIPALS` | unset      | Allowed object IDs (`oid`) of user-assigned managed identities, separated by commas.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `CHOPIN_POOL_ATTESTATION_IDENTITIES` | unset      | Allowed resource IDs (`xms_mirid`) of managed identities, separated by commas.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `POOL_COPIER_SCALE_SET`              | unset      | The Flexible scale set whose machines copy the sealed saved point of a fork, with snapshot encryption on. A machine is a copier only where the scaler mapped its paired VM with this set as its `scaleSet` (see [Scaler registration](pool-image-pairing.md#scaler-registration)). If it is unset while snapshot encryption is on, no document starts from a saved point (`409 fork-unavailable`, which names this setting). The server does not start if the value is not the resource ID of a scale set, is outside `CHOPIN_POOL_ATTESTATION_RESOURCES`, or is set without the `CHOPIN_POOL_ATTESTATION_*` settings. |

### Operator and scaler endpoints

Operators and scalers manage the pool through these HTTP endpoints:

| Endpoint                                          | Auth                       | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/pool/pairing-keys`                     | Operator                   | Makes a one-time `chopin_pk_…` key for VMs that are not on Azure (`{ "label", "ttlMinutes" }`, up to 60 minutes, 15 by default).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `POST /api/pool/scaler-tokens` / `DELETE .../:id` | Operator                   | Makes a `chopin_sc_…` token for the scaler (`{ "name" }`, 1–100 characters). The token can read the demand, drain and undrain VMs, retire VMs, report deleted VMs, manage attestation mappings, and fence VMs. The answer is `201 { "token", "id" }`. `DELETE` with its `id` revokes it (`200 { "revoked": true }`). An `id` that is not a live token answers `404 not-found`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `POST /api/pool/status-tokens` / `DELETE .../:id` | Operator                   | Makes a read-only `chopin_ps_…` token for `GET /api/pool/machines`, `GET /api/pool/demand`, and `GET /api/pool/snapshot-storage` (`{ "name" }`, 1–100 characters). The answer is `201 { "token", "id" }`. `DELETE` with its `id` revokes it (`200 { "revoked": true }`). An `id` that is not a live token answers `404 not-found`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `GET /api/pool/machines`                          | Operator / status          | Lists the pool VMs, with connection state, version, sandbox, capabilities, and active counts. `unsavedPlanner: true` shows a runner whose Planner has unsaved files: Chopin does not release that runner. It shows no user identities.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `GET /api/pool/snapshot-storage`                  | Operator / status          | Reports how much space the saved Planner files of each document use in the snapshot store after its last cleanup, the largest first: `{ "store", "bytes", "documents": [{ "document", "repository", "bytes", "objects", "measuredAt" }] }`. With encryption on, it adds `"unreadable": { "keyUnavailable", "unopened", "measuredAt" }`. These are the IDs of the documents that the last cleanup kept whole because it could not open their key or their manifests, and the time of that cleanup. See [How the snapshot store works](self-hosting.md#how-the-snapshot-store-works).                                                                                                                                                                                                                                                                                                                                   |
| `GET /api/pool/demand`                            | Operator / scaler / status | Reports the state of each VM: `leased`, `builder` for a VM leased for a [base build](pool-image-bases.md), `closing`, `spent`, `resourceId`, `closeWhy` after a runner closes, and `unsavedPlanner: true` while its Planner has unsaved files. The values of `closeWhy` are `start-deadline` (for a Planner that never attached, or a base build that made no base), `idle`, `max-life`, `needs-change`, `drain`, `gone`, and `built`. It also reports free room, `unplaceable` waits, `sizes`, counts for each OS, and `startBreakers`: the start breaker of each OS, `closed`, or `open`/`half-open` with `openedAt`, `retryAt`, and `probing`. `startBreaker` is `closed` while the breakers of all OSes are closed. If not, it is the breaker of the held OS (with `os`) that tries again first. Planners that a breaker holds, and typing wakes that can take no runner, are not in `unplaceable` and `waiting`. |
| `POST /api/pool/start-breaker/reset`              | Operator                   | Closes the start breaker of each OS, clears two-miss stalls of documents, and tries again the stalled documents that have queued Chat messages.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `PUT /api/pool/sizes`                             | Operator                   | Sets the runner core count of each OS (`{ "linux"?: 2\|4\|8\|16\|32, "windows"?: 4\|8\|16\|32 }`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `PUT /api/pool/caps/:userId`                      | Operator                   | Sets the `{ "planners", "runs" }` caps of a user.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `POST` / `DELETE /api/pool/machines/:id/drain`    | Operator / scaler          | Drains a spare or spent VM, also across restarts. It refuses leased runners with `409 machine-leased`. `DELETE` undrains a spare of the current size.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST /api/pool/machines/:id/retire`              | Operator / scaler          | Revokes a drained, idle VM (`204`). Delete the VM only after `204`. It refuses a busy VM (`409 machine-busy`), a leased VM (`409 machine-leased`), or a VM that it cleans (`503`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POST /api/pool/machines/:id/deleted`             | Scaler                     | Records that a retired or spent VM is gone, after Azure confirms that the VM and its disks are deleted. It answers `204`, and `204` again for a repeat. It refuses a VM in service (`409 machine-not-retired`), a call from an operator (`403 scaler-required`), and an ID that is not one of its pool machines (`404 pool-machine-not-found`). The data that the VM held counts as erased only from then. A server with this route answers `"poolMachineDeleted": true` from `GET /api/connector/version`. A `404` with a different code, or with no code, means that this Chopin does not have the route yet. Keep the report, and send it again after the upgrade of Chopin.                                                                                                                                                                                                                                       |
| `GET /api/pool/machines/:id/work`                 | Operator                   | Lists the work that Chopin records on a live pool VM as `{ "work", "workHash" }` (see [Revoke a VM only if its work is unchanged](#revoke-a-vm-only-if-its-work-is-unchanged)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `POST /api/pool/machines/:id/revoke`              | Operator                   | Revokes a pool VM immediately. It sends unclaimed work back to the line, and stops active runs. With `{ "expectWorkHash" }` from `GET .../work`, it revokes only while the work of the VM is still that list. A conditional revoke that revokes the VM answers `{ "revoked": true, "work", "ended" }`. A revoke without `expectWorkHash`, and a revoke of a VM that is already revoked, answer `{ "revoked": true }` only. If the work changed, it answers `409 work-changed` with the current `work` and `workHash`, and revokes nothing.                                                                                                                                                                                                                                                                                                                                                                            |
| `POST /api/pool/attestations/fence`               | Operator / scaler          | Fences an Azure VM resource ID permanently, before you delete a VM that never paired (`204`, or `409 attestation-in-use` if it is live). With snapshot images on, this name fence needs a scaler token and `os: windows`, for a configured Windows pool resource. Fence Linux VMs by UUID through `DELETE /api/pool/attestations/mappings` (see [Pair Azure pool machines for snapshot images](pool-image-pairing.md)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

For example, to make a scaler token, run this command as an operator:

```sh
curl -fsS -X POST https://CHOPIN_HOST/api/pool/scaler-tokens \
  -H "Authorization: Bearer $GITHUB_TOKEN" -H "Content-Type: application/json" \
  -d '{ "name": "pool-scaler" }'
```

Replace `CHOPIN_HOST` with the host of your Chopin server. `GITHUB_TOKEN` is your GitHub token as an operator. The answer is `{ "token": "chopin_sc_…", "id": "…" }`. Keep `token` secret, and keep `id` to revoke the token.

When Azure confirms that a retired pool VM and its disks are deleted, the scaler reports that the VM is gone:

```sh
curl -fsS -X POST https://CHOPIN_HOST/api/pool/machines/MACHINE_ID/deleted \
  -H "Authorization: Bearer $SCALER_TOKEN" -H "Content-Type: application/json" -d '{}'
```

Replace `MACHINE_ID` with the `id` of the machine from `GET /api/pool/demand`. `SCALER_TOKEN` is the `chopin_sc_…` token of the scaler. The answer is `204`. No other request records that a VM is gone. These rules apply:

- A retirement of a machine stops its work, but its VM can still exist.
- A removal of its attestation mapping only stops its UUID from a new pairing.
- A server that answers `"poolMachineDeleted": true` from `GET /api/connector/version` has this route.

A pool status token or scaler token used on an endpoint for operators only answers `403 operator-required`. An endpoint that cannot answer now answers `503 unavailable` with `Retry-After: 5`. An example is when the database of Chopin does not respond. A `503` does not tell whether the request had an effect. As a result, wait that number of seconds, and then do these steps:

- Send a `GET`, `PUT`, or `DELETE` again as it was. Also send a drain, retire, deleted, revoke, or fence request again as it was. Each is safe to repeat. For a revoke with `expectWorkHash`, first follow [Revoke a VM only if its work is unchanged](#revoke-a-vm-only-if-its-work-is-unchanged). It tells a known cleanup that is still owed from an unknown result. A repeat can answer that there is nothing left to do, for example `404 not-found` for a token that is already revoked.
- Send a start-breaker reset again. It asks for the documents that the first reset could not do, if the same Chopin server process answers both. If Chopin restarted between them, it tries each waiting message again when it starts. But it cannot promise each one, so the sender of a message that still waits can have to send another.
- Make a pairing key again. A new key for the same label replaces a key that is not spent yet.
- Make a scaler token or status token again only if you still need one. The first request possibly made a token that you did not receive. Nobody holds that token, but it stays active.

A request whose body is not JSON, or whose fields do not fit the endpoint, answers `400` with `{ "error": "invalid-request", "message" }`. The `message` tells up to three problems, for example:

```text
The request doesn't fit this route: `name` needs a string; it has a field this route doesn't take (it takes only `name`).
```

These rules apply to the message:

- It names a field that the endpoint declares in backticks, with what the field needs, by a path of up to three names. An example is `` `patch.mutationId` ``. It calls each other field "a field". Examples are a key that you chose in a map, or a field more than three levels down.
- It never names a field that the endpoint does not accept. It tells where the field is, and names the fields that are accepted there. Examples are ``it has a field this route doesn't take (it takes only `name`)`` and `` `patch` has a field it doesn't take (it takes only …) ``. It does not list the accepted fields where the list is too long, or where the place has no name. A place has no name under a key that you chose, or more than three levels down.
- An endpoint can accept more than one form of body. Then it tells what did not fit in the one form whose fields the body names. If the body names the fields of none of its forms, or of more than one, the message lists the forms. An example is `` the body needs one of these forms: `{ needs }` or `{ os }` ``.
- The message never quotes a value that the request sent.

An endpoint that accepts a JSON body, such as `POST /api/pool/scaler-tokens`, answers a request with no body with `400` and `The request has no body: send its fields as JSON.` `GET` endpoints accept no body.

**Azure VM attestation:** Give pool VMs a user-assigned managed identity with **no Azure role**. Chopin verifies the IMDS JSON Web Token (JWT): `RS256`, the Entra v1 issuer, the audience, `oid`, `xms_mirid`, and Flexible VM `xms_az_rid`. It never accepts Uniform scale sets. Each VM pairs by attestation one time at most. After that, it gets `409 attestation-in-use`, so that retired VMs cannot return.

For Linux pool machines that use image snapshots, see [Pair Azure pool machines for snapshot images](pool-image-pairing.md).

**Capability labels:** Each pool VM must report exactly one OS (`os:linux` or `os:windows`, added automatically). It must also report exactly one `size:CORES` label on the ladder of that OS. If not, Chopin answers `422 pool-labels-invalid`.

### Revoke a VM only if its work is unchanged

A revoke ends all the work on the VM. To end only work that you checked, read the work of the VM first. Then revoke the VM with the hash of what you read:

```sh
curl -fsS https://CHOPIN_HOST/api/pool/machines/MACHINE_ID/work \
  -H "Authorization: Bearer $GITHUB_TOKEN"
curl -sS -X POST https://CHOPIN_HOST/api/pool/machines/MACHINE_ID/revoke \
  -H "Authorization: Bearer $GITHUB_TOKEN" -H "Content-Type: application/json" \
  -d '{ "expectWorkHash": "WORK_HASH" }'
```

Replace `MACHINE_ID` with the machine ID of the VM. Replace `WORK_HASH` with the `workHash` that the first request answered.

- **`work`** lists, in sorted sequence, each piece of work that Chopin records on the VM, in any state:
  - `credential:DOCUMENT:DIGEST`: a Planner credential.
  - `launch:LAUNCH:PROVIDER:DIGEST`: an AI launch.
  - `investigation:INVESTIGATION@TIME`.
  - `hold:DOCUMENT:GENERATION:FENCING:SESSIONS`: a Planner link hold.
  - `build:DOCUMENT:BUILD`.
  - `lease:DOCUMENT@TIME`: its runner lease.

  `DIGEST` is the first 16 hex digits of the SHA-256 of the stored digest. `SESSIONS` is the same for the sessions of the hold, as PostgreSQL writes them as text. As a result, a hold that gets more work shows as a different item. `TIME` is UTC with six fractional digits and no zone, or `-` when no time is stored.
- **`workHash`** is the SHA-256, in hex, of the `work` array as compact JSON.
- **The revoke** reads the work again in the same database transaction that revokes the VM. These rules apply:
  - If the work is no longer the list that you read, it answers `409 work-changed` with the current `work` and `workHash`, and revokes nothing. Check the new list before you try again.
  - If not, it answers `{ "revoked": true, "work", "ended" }`. `ended` is the part of `work` that the revoke ended: all items except the investigations and builds that already finished.
- **A `503` that carries `ended`** means that the VM is revoked. But Chopin could not yet finish the end of what ran there, or disable its database login. Keep the `work` and `ended` of that answer. Then send the revoke again to finish. The VM is already revoked, so the repeat ends nothing more and lists nothing.
- **A `503` without `ended`** does not tell whether Chopin revoked the VM. As a result, read its work before you try again. After the revocation, `GET .../work` answers `404`.
- **A VM that is already revoked** answers `{ "revoked": true }` with no `ended`, as a revoke without a hash does, because this request ended nothing.

No work can be added to the VM between that read and the revoke. The revoke holds the writer lease exclusively and locks the row of the VM. This blocks credentials, AI launches, link holds, investigation claims, and runner leases at the same time, until the revocation commits.

A build request that is already in progress, and placed after the revoke commits, is stopped by the cleanup after the revoke. It does not show in `ended`. Work that is removed at the same time, for example an expired Planner credential, can still show in `ended` from the read of the revoke.

## Built-in coding agents

`chopin` installs pinned Agent Client Protocol (ACP) agent runtimes in advance, inside the sandbox tools directory of each VM. No agent sign-in on the host is necessary:

| Agent                                                                                               | In its sandboxes                              | Connect with      | Runs                               | Tested with Chopin |
| --------------------------------------------------------------------------------------------------- | --------------------------------------------- | ----------------- | ---------------------------------- | ------------------ |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server) | `@github/copilot@1.0.114`                     | `--agent copilot` | `copilot --acp --allow-all`        | Yes                |
| [Atomic](https://github.com/bastani-inc/atomic-acp)                                                 | `atomic@0.12.2`, `@bastani/atomic-acp@0.0.35` | `--agent atomic`  | `ATOMIC_ACP_HEADLESS=1 atomic-acp` | Yes                |

Extra arguments after `--` go to the agent, for example `chopin connect --agent atomic -- --model openai/gpt-5.5`. Builds use the Chat model choice of the document where the agent offers it (see [Which model a build runs](implementation-lifecycle.md#which-model-a-build-runs)).

To install a custom ACP agent or Planner backend, use these options:

- `--install 'COMMAND'` or `--planner-install 'COMMAND'`: repeatable. Each option is one complete command. Linux runs it in POSIX `sh`, and Windows runs it in PowerShell 5.1.
- `--install-from DIRECTORY`: optional. `DIRECTORY` is a host folder. During the tools build only, it is mounted read-only at `/install-from` on Linux, or copied to `$env:CHOPIN_INSTALL_FROM` on Windows. Symlinks are refused.

Each install command runs one time, while `chopin` builds the tools of the sandbox. These rules apply:

- The pinned Node.js and npm of `chopin` are on `PATH`, and `npm_config_prefix` points at the tools. As a result, `npm install -g PACKAGE` installs `PACKAGE` there.
- The program that `--agent`, the command after `--`, or `--planner-command` names must be on the `PATH` of the tools at the end. If none of the install commands supplies the program of a command, `chopin` refuses that command before it pairs or builds anything.

## Install and prepare pool VM images

Pool VMs run a pinned `chopin` binary that is part of their OS image. `chopin` never updates itself in place. To upgrade `chopin`, build a new image, and let the scaler replace the old VMs.

### Before you begin

Make sure that you have these items:

- A Linux x86_64 VM, or a Windows 11 26H2+ x64 VM, only for the Chopin runner pool.
- The origin of your Chopin server (`CHOPIN_URL`). Also, either the settings for Azure managed-identity attestation, or a `CHOPIN_POOL_KEY` that an operator made.
- `curl` (Linux) or PowerShell (Windows), to run the verified installer.

### Install `chopin`

Install a specific version with the verified installer scripts: `install.sh` on Linux, and `install.ps1` on Windows. Both scripts verify `checksums.txt`. When `gh` is present, they also run `gh attestation verify`. To skip that step, set `CHOPIN_VERIFY_ATTESTATION=0`.

On Linux, run this command:

```sh
curl -fsSL https://github.com/githubnext/chopin/releases/latest/download/install.sh | sh -s -- 0.0.84
```

On Windows (PowerShell), run these commands:

```powershell
$env:CHOPIN_VERSION = '0.0.84'
irm https://github.com/githubnext/chopin/releases/latest/download/install.ps1 | iex
```

### 1. Prepare OS prerequisites

Complete the prerequisites for the operating system of your VM:

- **Linux (x86_64):** Install these items:
  - `bubblewrap`, `slirp4netns`, and `uidmap`.
  - Microsoft eXecution Container (MXC) `lxc-exec`, owned by root.
  - The two AppArmor profiles (`mxc-lxc-exec`, `mxc-bwrap`).

  No hardware virtualization is necessary (see [Linux pool sandboxes (MXC)](sessions/linux.md#what-a-pool-machines-image-needs)). With snapshot encryption on, also disable swap, and send core dumps to files, not to programs. For example, run `systemctl disable --now apport`, and set `kernel.core_pattern=core` under `/etc/sysctl.d/`. The service sets the soft and hard core limits to `0`. It does not get snapshot keys if swap is active, if core dumps go to a program, or if a core limit is not zero.
- **Windows (x64, Windows 11 26H2+):** Do these steps:
  1. Create a local user only for this purpose. This user is not an administrator, and has Local Security Authority (LSA) secret auto-logon.
  2. From an elevated shell, run `chopin windows setup --for LOCAL_USER`, where `LOCAL_USER` is the name of that local user.

  Setup installs the session helper and the Projected File System (ProjFS) checkout projection. It enables Host Networking Service (`Containers-HNS`) and `Client-ProjFS`. It refuses NT LAN Manager (NTLM) sign-ins to file shares on all of the machine. If Windows must restart, it exits with `3010`. See [Windows pool sessions (MXC)](sessions/windows.md#pool-machines).

### 2. Stage the image (`chopin init`)

During the image build, run `chopin init` with `CHOPIN_URL` and the agent that the pool runs:

```sh
CHOPIN_URL=https://CHOPIN_HOST chopin init --agent atomic
```

Replace `CHOPIN_HOST` with the host of your Chopin server.

`chopin init` installs MXC, runs the sandbox start check, and builds the tools directory of each agent. It saves the settings that `chopin connect` runs at boot. It pairs nothing, installs no service, and does not contact the server. When it finishes, it prints the `chopin connect` command to run at boot.

You can run a Planner backend of your own, or label the machine for documents that need a tool. To do this, add those options. You must install the program of the Planner into the tools, so also give its install command:

```sh
CHOPIN_URL=https://CHOPIN_HOST chopin init --agent atomic \
  --planner-command PLANNER_COMMAND \
  --planner-install 'npm install -g PLANNER_PACKAGE' \
  --capability tool:cuda
```

Replace the following:

- `PLANNER_COMMAND`: the command that runs the Planner of a document, for example the program that `PLANNER_PACKAGE` installs.
- `PLANNER_PACKAGE`: the npm package that installs that program.

With snapshot images on, also add `--capability image:IMAGE_VERSION`. `IMAGE_VERSION` is a version that is new for each image that you build. Chopin builds the base of each repository for each pool image. For the setup of bases, see [Build repository bases](pool-image-bases.md#set-up-bases).

A Linux pool image can have the image helper and the snapshot engine. Then also give their paths and the base image size to `chopin init`, with the options before:

```sh
CHOPIN_URL=https://CHOPIN_HOST chopin init --agent atomic \
  --planner-command PLANNER_COMMAND \
  --planner-install 'npm install -g PLANNER_PACKAGE' \
  --capability image:IMAGE_VERSION \
  --snapshot-root SNAPSHOT_DISK \
  --image-helper HELPER_SOCKET \
  --snapshot-image-size 64GiB
```

Replace the following:

- `PLANNER_COMMAND` and `PLANNER_PACKAGE`: as in the previous example.
- `SNAPSHOT_DISK`: the absolute path of the snapshot disk of the image, for example `/var/lib/chopin-snapshots`. The snapshot engine is at `SNAPSHOT_DISK/engine/bin/atomic`.
- `HELPER_SOCKET`: the absolute path of the Unix socket of the image helper, for example `/run/chopin-images.sock`.

Without `--planner-command`, the Planners of the image do not run on the machine. Then only its base builds and its pairing use these settings.

The disk and the socket can show only at boot. As a result, `chopin init` checks only that both paths are absolute and that the size is valid. These checks occur later:

- The first `chopin connect` of the VM checks the socket of the helper before it pairs. If the socket fails the trust check, the VM can pair without the helper in only one case. The server must confirm that snapshot pairing is off for this OS, and no registration of a helper key can be pending. A server that does not answer is not a confirmation.
- When the service that it installs starts, it checks the socket. If the service runs Planners or builds bases, it also checks the snapshot disk and the engine.

See [The snapshot disk](#the-snapshot-disk---snapshot-root).

All the options of `chopin init` are in [Commands and environment](#commands-and-environment).

### 3. Boot and join the pool

At VM boot, connect with the prepared settings. Add only the VM name, the identity, `--install-service`, and the size label of the VM:

```sh
# Azure VM with user-assigned managed identity:
chopin connect --attest https://management.azure.com/ --attest-client-id CLIENT_ID \
  --name "$HOSTNAME" --capability size:8 --install-service

# Non-Azure VM with operator one-time key:
CHOPIN_POOL_KEY=PAIRING_KEY chopin connect \
  --name "$HOSTNAME" --capability size:8 --install-service
```

Replace `CLIENT_ID` with the client ID of the user-assigned managed identity. Replace `PAIRING_KEY` with the one-time `chopin_pk_…` key that an operator made.

These rules apply to the registration at boot:

- `--install-service` does these steps:
  1. It checks that the agent answers within 30 seconds.
  2. It pairs the VM.
  3. It connects one time and asks for no work. As a result, no runner gets a lease for a run that would leave with it.
  4. It installs and starts the background service, which accepts the work. On Linux, this is a delegated `systemd` user service. On Windows, it is a Task Scheduler sign-in task.
- At boot, the VM connects to the Chopin that `CHOPIN_URL` names. If it is not set, the VM connects to the Chopin that the image was prepared for. As a result, one image can serve any Chopin. When the two are different, `chopin` tells which one it connects to.
- A VM paired with one Chopin connects only to that Chopin. If you boot it with a `CHOPIN_URL` that names a different Chopin, `chopin` refuses before anything starts. For the other Chopin, make a new VM.
- A revoked or retired pool VM stops its service and never pairs itself again.
- A pool VM holds 4 live connections to Chopin at most, and opens 6 at most in any minute. These rules apply after either limit, or when the server already holds `POOL_CONNECTIONS_MAX` pool connections:
  - Chopin answers `429` or `503` with `Retry-After`.
  - `chopin` then waits that time, 10 minutes at most, and connects again without an exit.
  - Without `Retry-After`, its waits double up to a minute. An example is a machine of a person at its limit of 32 connections. At each try, it tells the reason from Chopin.

If the server enables snapshot pairing for Linux, give the socket of the image helper (`--image-helper`) to `chopin init`. At boot, give the resource ID of the VM (`--pool-resource-id`) to `chopin connect`. For the retry behavior, see [Pair a Linux pool VM on first boot](pool-image-pairing.md#pair-a-linux-pool-vm-on-first-boot).

## Sandbox

Each launch on a pool VM runs isolated from the host and from other launches. There is no fallback without a sandbox (see [Isolated agent sessions](sessions/README.md)):

- **Linux:** [Linux pool sandboxes (MXC)](sessions/linux.md) use `lxc-exec`, `bubblewrap`, and AppArmor. Each launch gets read-only OS and tools folders, a private working folder, an isolated network namespace, and cgroup v2 CPU and memory limits.
- **Windows:** [Windows pool sessions (MXC)](sessions/windows.md) use `wxc-exec.exe`. Each launch gets a temporary local agent account, a private desktop, and an isolated network compartment. Host services and NTLM sign-ins are refused, and Windows job objects apply limits.
- **Allowlist proxy:** Outbound HTTP and HTTPS get only to these hosts:
  - Chopin and GitHub.
  - Major AI providers.
  - Transport Layer Security (TLS) revocation hosts.
  - Standard public package and toolchain registries.
  - `--sandbox-host` entries (`HOST`, `*.HOST`, or `HOST:PORT`).

  Cloud metadata (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::/32`, `168.63.129.16`) and loopback literals are always blocked. Allowed loopback services of the host resolve only through `host.chopin.internal:PORT`, where `PORT` is the loopback port of the host.
- **AI accounts and session store:** Launches get scoped AI proxy stand-ins (`CHOPIN_AI_PROVIDERS`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `COPILOT_GITHUB_TOKEN`), routed through the local relay. They never get host keys. These rules apply to the session store:
  - When Chopin has `MACHINE_STORE_URL`, each launch gets a temporary login to the PostgreSQL session database of its repository. It never gets a shared machine database.
  - The machine can fail to prepare that store, for example because npm cannot install its storage adapter. Then its launches do not start until it can. Each launch tries again, one time each minute at most, and `chopin.log` and `chopin status` tell the reason.

## Which GitHub account pushes

All Git pushes and pull requests use the GitHub App bot of Chopin (`APP_SLUG[bot]`, where `APP_SLUG` is the slug of your GitHub App). They never use a personal login. These rules apply:

- Chopin removes personal GitHub environment variables and Secure Shell (SSH) (`GIT_SSH_COMMAND=false`).
- Tokens renew automatically for long builds, and Chopin revokes them when the work ends.
- The lifecycle bridge of each run connects through the loopback relay of its launch. The sandbox environment has no `CHOPIN_BRIDGE_TOKEN`.

See [GitHub App identity](github-app-identity.md#set-it-up).

Each launch gets a scoped Model Context Protocol (MCP) `/mcp` token (`CHOPIN_MCP_TOKEN_FILE`), and the attribution of the requester (`CHOPIN_STARTER_LOGIN`, `CHOPIN_STARTER_NAME`, `CHOPIN_STARTER_EMAIL`). How it gets GitHub access and credentials depends on the hosted services that it declares (`_meta["chopin/uses"]` or `--planner-uses`):

- **Default (no declarations):** The launch gets a 1-hour App token for one repository (`CHOPIN_GITHUB_TOKEN_FILE`, with an isolated `GH_CONFIG_DIR`).
- **`relay-git` (when the server advertises `gitRelay`):** Repository Git traffic uses the loopback relay of the launch. Chopin clears each `github.com` credential helper, and gives only a narrowed App token (without `contents: write`).
- **`relay-git` + `github-tools` (when the relay pushes through the git proxy of Chopin with `gitPush`, and the server advertises `githubTools`):** The launch gets no App token. Chopin omits `CHOPIN_GITHUB_TOKEN*` and `GH_CONFIG_DIR`, and sets `CHOPIN_GITHUB_TOOLS=1`. As a result, the launch uses the `/mcp` pull request tools of Chopin, not `gh`.
- **`relay-credentials`:** The connector keeps the real `/mcp` token and the Planner credential in its memory, and omits `CHOPIN_PLANNER_TOKEN`. It writes stand-ins for the launch to `CHOPIN_MCP_TOKEN_FILE` and `CHOPIN_PLANNER_TOKEN_FILE`.
- **`relay-git` + `relay-git-header`:** The Git configuration of the launch names the relay by a URL without the relay key of the launch. Git sends the key in an `x-chopin-relay-key` header, only to URLs under the relay, and follows no redirect from them. So the key is never on a command line, where Git puts each remote URL. Without `relay-git-header`, the key is part of the relay URL, as before. A repository other than the launch's gets a refusal from the relay, not a redirect to GitHub.

## Commands and environment

`chopin` has these commands:

| Command                                                                                                                         | What it does                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `chopin init [OPTIONS]`                                                                                                         | Stages a pool image during the image build. It installs MXC, runs the sandbox checks, builds the tools of the agents, and saves the settings. It pairs nothing.                            |
| `chopin connect --attest AUDIENCE [--attest-client-id CLIENT_ID] --name MACHINE_NAME --capability size:CORES --install-service` | At the first boot of an Azure VM: pairs it by managed identity, connects, and installs the background service.                                                                             |
| `chopin connect … --pool-resource-id RESOURCE_ID`                                                                               | At the first boot of an Azure VM, when the server pairs Linux VMs through the image helper: sets the full resource ID of the VM from provisioning.                                         |
| `CHOPIN_POOL_KEY=PAIRING_KEY chopin connect --name MACHINE_NAME --capability size:CORES --install-service`                      | At the first boot of a different VM: pairs it with a one-time key from an operator, connects, and installs the background service.                                                         |
| `chopin status [--json]`                                                                                                        | Shows the server, the pairing, the connector, the service, the sandbox, the capabilities, and the log path.                                                                                |
| `chopin windows setup --for LOCAL_USER`                                                                                         | On Windows, one time, from an elevated shell: installs the session helper and the checkout projection for `LOCAL_USER`, turns on HNS and ProjFS, and refuses NTLM sign-ins to file shares. |
| `chopin version`                                                                                                                | Prints the version.                                                                                                                                                                        |
| `chopin help`                                                                                                                   | Prints the help for each command. `--help` or `-h` after a command prints the help of that command.                                                                                        |

`chopin init` and `chopin connect` accept the same options for what the machine runs:

| Option                                           | What it does                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--agent AGENT_ID`                               | Runs a built-in agent: `copilot` or `atomic`. To run a different ACP agent, put its command after `--`.                                                                                                                                                                                                                                                                                                 |
| `--planner-command COMMAND`                      | Sets the command that runs document Planners on the machine, for `HARNESS=remote` servers.                                                                                                                                                                                                                                                                                                              |
| `--planner-uses SERVICE`                         | Repeatable. A hosted service that the Planner command uses: `relay-git`, `relay-git-header`, `github-tools`, or `relay-credentials`. `github-tools` and `relay-git-header` need `relay-git`. `github-tools` has an effect only where pushes go through the git proxy of Chopin and the server offers pull request tools. If not, the launch gets its GitHub token as before. Needs `--planner-command`. |
| `--capability LABEL`                             | Adds a capability label, for example `tool:cuda`. Repeatable. `chopin connect` also accepts the size of the machine, `size:CORES`. `chopin init` does not, because one image serves each size.                                                                                                                                                                                                          |
| `--env KEY=VALUE`                                | Gives an environment variable that is not secret to each launch. Repeatable. `PATH` and `CHOPIN_*` are not allowed.                                                                                                                                                                                                                                                                                     |
| `--install COMMAND`, `--planner-install COMMAND` | Runs a command that installs a custom agent or Planner into the tools. Repeatable.                                                                                                                                                                                                                                                                                                                      |
| `--install-from DIRECTORY`                       | Lets the install commands read `DIRECTORY` (at `/install-from` on Linux).                                                                                                                                                                                                                                                                                                                               |
| `--sandbox-host HOST`                            | Lets launches get to `HOST`, `*.HOST`, or `HOST:PORT` through the proxy. Repeatable.                                                                                                                                                                                                                                                                                                                    |
| `--image-helper SOCKET`                          | Sets the absolute path of the privileged helper socket of a Linux pool image. The VM pairs through it when Chopin has snapshot images on, and snapshots use it.                                                                                                                                                                                                                                         |
| `--snapshot-root DIRECTORY`                      | Sets the absolute path of the snapshot disk of a Linux pool image. The snapshot engine is at `DIRECTORY/engine/bin/atomic`. Needs `--image-helper`.                                                                                                                                                                                                                                                     |
| `--snapshot-image-size SIZE`                     | Sets the size of a repository base image built on the machine, in bytes or GiB, for example `64GiB`. It is at least 1 GiB, in whole 4096-byte blocks. Needs `--snapshot-root`.                                                                                                                                                                                                                          |
| `--guest-size CPUS:MEMORY_MIB`                   | Sets the size of each guest virtual machine on a Linux pool machine, for example `4:8192`. With it, repository bases are built in guest machines. See [Guest machines on a pool machine](#guest-machines-on-a-pool-machine). Needs `--snapshot-root`.                                                                                                                                                   |

A machine that `chopin init` staged runs on the settings that it saved. At boot, give `chopin connect` only `--name`, `--attest`, `--attest-client-id`, `--pool-resource-id`, `--capability size:CORES`, and `--install-service`.

### Exit codes

`chopin` exits with one of these codes, as `chopin help` lists them:

| Code   | Meaning                                                                                                                                                                                                                                                                              |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0`    | The command succeeded.                                                                                                                                                                                                                                                               |
| `1`    | The command ran and failed, or it cannot use a value that it got. Examples are an `--env`, a `--capability`, or an `--install-from` folder that is not valid. The message tells why, and what to do.                                                                                 |
| `2`    | The command was called incorrectly. Examples are an unknown command, option, or built-in agent, a missing value, or no agent. The message tells what to change, and ends with ``Run `chopin help` for every command and option.``. With no command at all, `chopin` prints the help. |
| `3`    | The VM already used its pairing token, or Chopin refused to pair it again after a lost answer, or the VM cannot register its helper key any more. Stop the retries. The scaler replaces the VM.                                                                                      |
| `130`  | A second Ctrl+C interrupted the command while it stopped.                                                                                                                                                                                                                            |
| `3010` | `windows setup` enabled a Windows feature that needs a reboot. Restart, and then run the same command again.                                                                                                                                                                         |

### Server URL and state folder

These environment variables configure the `chopin` CLI:

- **`CHOPIN_URL`:** The origin of the server, without a path (`https://chopin.example`; `http://` only for loopback). These rules apply:
  - Without it, `connect` uses the server saved in `config.json` (by `chopin init` or an earlier `connect`). If there is none, it uses the server of Chopin itself.
  - `connect` saves it to `config.json`. `--install-service` copies it into the service, which runs on that server.
- **`CHOPIN_HOME`:** Sets a different state directory. The default is `$XDG_STATE_HOME/chopin/connector` or `~/.local/state/chopin/connector`. On Windows, keep `CHOPIN_HOME` in the `%USERPROFILE%` of the pool user.
- **`CHOPIN_POOL_KEY`:** The one-time `chopin_pk_…` pairing key. `chopin` reads it only from the environment, and never saves it.

#### The snapshot disk (`--snapshot-root`)

When `chopin init` got `--snapshot-root DIRECTORY`, the connector runs the snapshot engine, `DIRECTORY/engine/bin/atomic`, for Planners that get a signed snapshot grant. It builds repository bases with the packages of that release in `DIRECTORY/engine/node_modules`. Neither enables snapshots at the server. See [Planner snapshot store](self-hosting.md#planner-snapshot-store-snapshot_store_url).

The `images`, `base`, `staging`, `slots`, and `exports` folders of the disk hold image data, cache, temporary files, mount points, and guest shares. These rules apply:

- Make the pool user the owner of `images`, with mode `0700` or `0755`, so that other users cannot change it. The image helper refuses each other owner, root included.
- The snapshot engine downloads bases into `images` only when two conditions are true. Root or the pool user owns each parent directory, and no other user can rename entries in them.

A Planner can start from its repository base (not from its own saved files), with no local content changes. The connector checks this by file content, not by index metadata. Then the connector moves the Planner forward to the head of the branch before it starts the agent:

- **Atomic copy-and-swap:** The connector builds a hard-linked copy in a random sibling directory, recorded with the image. It swaps in the copy only after the branch, the index, and the files all match the new commit. These rules apply:
  - A crash leaves a complete repository.
  - If a step fails, the connector deletes the copy and starts from the existing checkout.
  - Later starts remove each copy directory that stays.
- **Isolated Git invocation:** The connector runs Git with no launch credentials. It uses an isolated Git directory that contains only the objects, the index, and the files of the copy. As a result, restored repository configs, hooks, filters, file monitors, and credential helpers never run. If the branch moved after the base commit, Chopin sends the Planner an automatic follow-up. This follow-up tells that the repository setup did not run again for the newer commits.

The connector does not start when a different user could have put or changed these tools. Prepare the pool image so that these conditions are true:

- The engine, `DIRECTORY/engine/bin/atomic`, is a regular file. Root owns it and can run it, and only root can write it.
- Root owns `DIRECTORY/engine/node_modules/@bastani/atomic` and each parent directory. The group and other users cannot change them.
- Root owns the helper socket. Only root and the group of the socket can get to it. These rules apply to the first-boot `chopin connect`:
  - `chopin connect` verifies the socket and its parent directories before it pairs or starts. It does this even without `--snapshot-root`.
  - If the socket fails this check, a prepared image pairs without the helper only when Chopin confirms that snapshot images are off for this OS. No registration of a helper key can be pending. If `chopin` cannot get to Chopin, it does not pair.
  - `machine.json` records a pairing without the helper. The image then runs without snapshots until the VM is replaced.
- Root owns the snapshot disk, and all parent directories of the disk, the engine, and the helper socket. The group and other users cannot change them.
- `staging` on the snapshot disk belongs to the user of the connector, with mode `0700`. Chopin uses it for credential files.
- Each path is a real path (no symlinks), on a local ext4, XFS, Btrfs, or tmpfs filesystem. NFS, SMB, FUSE, and overlayfs are refused.

These are the important files in `CHOPIN_HOME`:

- `machine.json`: the machine token, mode `0600`.
- `config.json`: the saved connect settings and prepared settings, mode `0600`.
- `chopin.log` and `*.lock`.
- `mxc/`: the pinned MXC, the Linux tools, and the launch folders.
- `guests/`: clones, tokens, and state for each launch, mode `0700`. Chopin removes them at exit and at startup.
- `vm-launches/`: the record of the guest machines of a Linux pool machine, mode `0700`.
- `git/` and `agent-store/`.

#### Guest machines on a pool machine

You can make your Linux pool image with `chopin init --guest-size CPUS:MEMORY_MIB`. Then the connector builds repository bases in guest virtual machines of that size, not on the host. The image helper (`chopin init --image-helper`) starts these guest machines. Agents keep their sandbox. Without `--guest-size`, the connector starts no guest machine.

To build bases in guest machines, give `chopin init` the snapshot disk, the image helper, and the guest size:

```sh
CHOPIN_URL=https://CHOPIN_HOST chopin init --agent atomic \
  --capability image:IMAGE_VERSION \
  --snapshot-root SNAPSHOT_DISK \
  --image-helper HELPER_SOCKET \
  --guest-size 4:8192
```

Replace the following:

- `CHOPIN_HOST`, `IMAGE_VERSION`, `SNAPSHOT_DISK`, and `HELPER_SOCKET`: as in [Stage the image](#2-stage-the-image-chopin-init).
- `4:8192`: the CPUs and the memory in MiB of each guest machine. It must fit in the `size:CORES` of the machine, and in the CPU and memory budget of its runners. It must also fit in the largest guest that the image helper starts.

`chopin init` refuses `--guest-size` without `--snapshot-root`, because guest machines build bases under the snapshot disk.

At start, before it accepts any work, the connector does these steps:

1. It stops, through the image helper, each guest machine that an earlier start recorded and did not confirm as stopped. It does this whether or not the image has a guest size.
2. It checks the size against the `size:CORES` label of the machine, and the CPU and memory budget of its runners.
3. It asks the image helper whether it can start guest machines of that size.

The connector then tells whether guest machines are on and, if they are off, the reason. To make sure, read the log of the connector for the line that starts with `Guest VMs:`.

These rules apply to guest machines:

- **Proxy for each guest:** Each guest machine gets to the network only through its own proxy, which the connector serves on its slot address. A secret for each guest authenticates the proxy. Chopin gives this secret only in the environments of the steps. The proxy allows only the hosts on the agent allowlist and the store of the machine. These rules apply:
  - Each connection checks the secret: `CONNECT` for HTTPS, and plain HTTP with one request and an exact `Content-Length`.
  - The proxy refuses chunked bodies, upgrades, pipelining, and request headers that are not correct: a CR or LF alone, folded lines, or control characters.
  - Base-build saves scan for the secret, both in raw form and in encoded client forms.
- A size above a limit is refused. It is never made smaller.
- When the connector cannot use the guest size, or the check of the helper fails, the machine builds no bases at all. It does not build them on the host.
- A guest machine from an earlier start can have no confirmed stop. Until it stops, the machine builds no bases, on the host or in guests. These rules apply:
  - The connector waits up to a minute for this at start. It then tries again every minute while it runs, and tells when each guest is stopped.
  - It stops the tries, and ends each stop in progress, before it releases its state folder.
- Before each base build, and again when its guest machine starts, the connector checks the size against the current budget of the runners. While the budget is smaller, no base build starts, and a build that the connector already accepted ends without a run.
- The record is the `vm-launches` folder in the state folder of the connector. It can be a link, or a folder that a different user can write. Then the connector reads nothing in it, and stops nothing that it names. The connector then builds no bases until you make it a folder that only the user of the connector can write (mode `0700`).

### `chopin status --json`

`chopin status --json` writes one stable JSON object. Its keys never change names, and it contains no tokens:

| Key                          | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`, `protocol`        | The installed CLI version (`dev` from source) and the connector protocol version (`10`).                                                                                                                                                                                                                                                                                                                                   |
| `server`                     | `{ origin, source }` (`CHOPIN_URL`, `config`, or `default`).                                                                                                                                                                                                                                                                                                                                                               |
| `machine`                    | `{ paired, label, check, accepted, login?, detail? }`. The values of `check` are `accepted`, `revoked`, `reauthorize`, `update-required`, `unreachable`, `error`, and `not-paired`.                                                                                                                                                                                                                                        |
| `connectors`                 | Entries for the active connector or for old lock files: `pid`, `running`, `service`, `version`, `started`, `canRunPlanners`, `failures`, `waiting`, `builds`, and `pool`.                                                                                                                                                                                                                                                  |
| `connectors[].failures`      | The latest startup failure of each agent or Planner: `kind`, `document`, `how`, `lines`, `at`, `retryAt`, and optional `stopped: true`. `lines` has up to five recent `stderr` lines as `{ source, text }`. `source` is `launcher` for MXC `lxc-exec` or `bwrap`, which come first. If not, it is `backend`. Chopin removes launch secrets and terminal controls from the lines, and each line has 300 characters at most. |
| `pool`                       | `true` (each machine is a pool machine).                                                                                                                                                                                                                                                                                                                                                                                   |
| `capabilities`               | The advertised capabilities (`os:*`, `arch:*`, and the `--capability` labels).                                                                                                                                                                                                                                                                                                                                             |
| `service`                    | `{ state, manager, definition, log, notes, pid?, running?, installed? }`, or `{ state: "unknown", detail }`.                                                                                                                                                                                                                                                                                                               |
| `sandbox`                    | `{ engine, ... }`. `engine` is `mxc`, `windows`, or `none` with `reason` and optional `fix`. It includes `imageBuild`, and `guest: "windows"` on Windows.                                                                                                                                                                                                                                                                  |
| `windows`                    | On Windows only: `helper`, `projection`, `projectedFileSystem`, `smbNtlm`, and `signIn`. `smbNtlm` is `blocked`, `allowed` with `exceptions`, `unsupported`, or `unreadable`. `signIn` has `account`, `computer`, `session`, `autoLogon`, and `plainPassword`.                                                                                                                                                             |
| `log`, `baseDir`             | The path of the service log file, and the active state directory.                                                                                                                                                                                                                                                                                                                                                          |
| `serviceRuns`, `lastConnect` | The saved `ConnectSettings` for the service and for the most recent `connect`, or `null`.                                                                                                                                                                                                                                                                                                                                  |

## Troubleshoot

Use these sections when the Planner of a document does not start on the pool, or when a `chopin` command stops with an error.

<a id="a-planner-cant-start"></a>

### A Planner cannot start

When the Planner of a document fails to start again and again, Chat shows **This session can't start**, and then the reason from Chopin. The reason gives the type of failure, and how the launch ended. The last line shows one of these items, where `TIME` is the local time, for example 6:29 PM:

- **Waiting since TIME.**, when no machine answered yet.
- **Last tried at TIME.**, after a launch ended.

Next to the name of the Planner, its presence shows **Can't start**. These rules apply to the output of the launch:

- `chopin status` on the VM shows up to five recent `stderr` lines. Sandbox launcher errors (`bwrap:`, `lxc-exec`) come first. Chopin removes launch secrets from the lines.
- The connector reports these lines to Chopin when Chopin accepts them.
- The output of the launch never goes to the terminal of the connector or to `chopin.log`.

Examine `chopin status` and the `chopin.log` of the VM.

The pool image helper can find that the saved image of a Planner is too large to check. This is true whether the connector or Atomic called the helper. Then the Planner stops, and does not try again in a loop. Atomic 0.11.0 and later report `image-over-limit`. Earlier releases report `image-too-large`, which Chopin treats like a full disk, and tries again.

A stopped Planner starts again only when a person asks for it in Chopin. `chopin.log` and `chopin status` show `Stopped the Planner for DOCUMENT:`, and then one of these messages:

- The plain one-line message of the helper about the size and the limit.
- A generic message, when the message of the helper is not one plain line of printable ASCII without file paths. This message tells that the helper found the image too large to check, and gives its error code. It points to the service logs of the helper.

Chopin gets only a generic start failure. Saves that Chopin refuses as too large report as too large to save.

A Planner also stops this way when Chopin refuses its GitHub token or its Planner credential. `chopin.log` and `chopin status` then show `Stopped the Planner for DOCUMENT:`, and then the reason from Chopin. These rules apply:

- While the Planner is stopped, it stays on its machine but does not run there.
- The machine tells Chopin about the stop. Chopin never counts a stopped Planner as running.
- When a person asks for it again in Chopin, it starts one more time. If Chopin refuses it again, it stops again.

### CLI error messages

The following table lists common `chopin` CLI errors and how to correct them:

| Message starts with                                                     | What to do                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Unknown command: …`                                                    | To see the commands, run `chopin help`.                                                                                                                                                                                                                                                                                                                                            |
| `chopin init needs an agent` or `chopin connect needs an agent`         | Add `--agent copilot` or `--agent atomic`, or put the command of your ACP agent after `--`.                                                                                                                                                                                                                                                                                        |
| `curl or wget is required`                                              | Install `curl`, and then run the installer again.                                                                                                                                                                                                                                                                                                                                  |
| `could not download`                                                    | Examine the network access and `HTTPS_PROXY`, and then try again.                                                                                                                                                                                                                                                                                                                  |
| `… isn't writable by you`                                               | Correct the ownership of the install folder, and then try again.                                                                                                                                                                                                                                                                                                                   |
| `… is not on your PATH`                                                 | Add the printed directory to `PATH`.                                                                                                                                                                                                                                                                                                                                               |
| `… can't run Chopin's work`                                             | Read the printed reason. Linux pool VMs need x86_64 with MXC and AppArmor. Windows needs Windows 11 26H2+ x64.                                                                                                                                                                                                                                                                     |
| `chopin runs … of its own and doesn't know how to install it`           | Add `--install 'COMMAND'` (or `--planner-install 'COMMAND'`) to `chopin init`.                                                                                                                                                                                                                                                                                                     |
| `Can't reach Chopin at …`                                               | Examine `CHOPIN_URL`, the network connection, and the proxy settings.                                                                                                                                                                                                                                                                                                              |
| `… pool pairing key in CHOPIN_POOL_KEY, which isn't set`                | Set `CHOPIN_POOL_KEY` to a key that an operator made, or give `--attest AUDIENCE` on Azure.                                                                                                                                                                                                                                                                                        |
| `Chopin refused the pool pairing key`                                   | The key was spent, expired, or made for a different label. Make a new key.                                                                                                                                                                                                                                                                                                         |
| `… speaks connector protocol …`                                         | Build the pool VM image again with the `chopin` version that the message names.                                                                                                                                                                                                                                                                                                    |
| `… didn't answer ACP initialize`                                        | The agent did not start in its sandbox. Examine the `--install` commands and `chopin.log`.                                                                                                                                                                                                                                                                                         |
| `Couldn't build …`                                                      | Correct the `--install` command, the `--planner-install` command, or the `--install-from` folder that failed, and build again.                                                                                                                                                                                                                                                     |
| `… has no …`                                                            | The install command did not put the expected executable on the `PATH` in the tools folder.                                                                                                                                                                                                                                                                                         |
| `This machine is already paired with …`                                 | `--name` applies only to the first pairing. Replace the VM, or pair a new machine.                                                                                                                                                                                                                                                                                                 |
| `This machine is paired with …, and this connect would connect it to …` | A pool VM stays with the Chopin that it paired with. Boot it without `CHOPIN_URL`, or make a new VM for the other Chopin.                                                                                                                                                                                                                                                          |
| `The agent command saved in … can't run` (or `The Planner command …`)   | A person edited the saved settings by hand. Run the command that the message gives, which saves them again. On an image made by `chopin init`, this is `chopin connect --capability size:CORES --install-service` (or make the image again with `chopin init`). On other machines, it is `chopin connect` with the `--agent` and options of this machine, and `--install-service`. |
| `… --planner-command has an empty word`                                 | Give `--planner-command` a command with no empty quoted word, for example `--planner-command 'my-planner --acp'`.                                                                                                                                                                                                                                                                  |

An agent can fail to start because its sandbox could not start it. Then `… didn't answer ACP initialize` gives the full error of MXC, up to 2,000 characters, not cut to 200. The error tells these items:

- What failed.
- The call that failed, and its code. A Windows HRESULT also includes its Win32 error, as in `0x8007065f, Win32 error 1631 ERROR_CREATE_FAILED`.
- What MXC tells you to do.

<a id="whats-next"></a>

## Next steps

Continue with these guides:

- To configure Linux sandbox isolation, see [Linux pool sandboxes (MXC)](sessions/linux.md).
- To configure Windows isolation sessions, see [Windows pool sessions (MXC)](sessions/windows.md).
- To review the environment settings and the deployment steps of the server, see [Self-hosting](self-hosting.md).
