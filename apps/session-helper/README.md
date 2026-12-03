# Chopin session helper

A small Windows service that Chopin's Windows setup installs once, with the owner's consent. On a
Windows machine, Chopin runs each Planner and build in an isolation session of its own: a fresh
agent account with its own Windows session and desktop. The helper gives each such session a
network of its own, which takes administrator rights:

- an HNS host namespace, whose compartment becomes the session's default, so every process the
  session starts gets its own `127.0.0.1` and no network adapter;
- a relay on that `127.0.0.1`, at the port of the owner's allow-list proxy, which carries each
  connection to the proxy in the host's compartment in a single non-blocking `WSAPoll` loop per
  launch, with per-relay and global concurrency caps plus connect and idle timeouts, opened with the
  launch's secret line so the proxy serves it only while the launch is live;
- a deny ACE for the session's agent account, first in the DACL of each named ALPC port of the
  services that would otherwise act for it beyond its compartment (the DNS Client, WinHTTP's
  auto-proxy service, the print spooler) and of each other interactive session's UI (its text
  input, desktop composition and shell), so it can neither resolve names nor reach the owner's
  desktop. The ACEs go at detach.

Everything else Chopin does on Windows runs unelevated, as the signed-in owner.

## Who may ask it what

- It answers on one named pipe, `\\.\pipe\chopin-session-helper`, owned by SYSTEM (`O:SY`), which
  only SYSTEM and the owner recorded at install may open, and only from this machine. Who asks is
  read from the pipe client's own token, never from the request. An agent account is refused even if
  it could open the pipe. Pipe I/O is overlapped with bounded per-request timeouts and a stop event,
  so a stalled client cannot wedge the service or delay shutdown.
- It has six requests: `attach`, `detach`, `join` and `drop` (a Planner's group), `sweep`,
  `status`. It runs no program and takes no path. Its own state lives under
  `HKLM\SOFTWARE\Chopin\SessionHelper` (readable only by SYSTEM and Administrators), and it touches
  only what its requests govern: HNS host namespaces, session compartment mappings, ALPC port DACLs,
  and the `chopin-*` SAM local groups it creates.
- `attach` acts only on an agent account Windows itself recorded as made for the owner, for a
  Chopin app (`RegistrationId` and `SID` under the owner's SID in
  `HKLM\SYSTEM\CurrentControlSet\Services\IsolationSession\Data2\Users`), signed in to exactly one
  session (matched by token SID). It refuses if the account's SID is missing, if a prior record is
  still deleting, or if any required endpoint deny fails (rolling back everything it did). Its relay
  leads only to a port where every listener belongs to the owner, checked again for every
  connection.
- `detach` and `sweep` act only on the sessions the helper itself recorded for the owner. They
  never touch another application's network namespaces, and a record is never dropped until both its
  endpoint deny ACEs and its HNS namespace have been undone cleanly.
- `install <owner SID>` refuses to install from any executable or ancestor directory writable by
  non-administrators up to the volume root (it expects an admin-only path such as
  `C:\Program Files\Chopin`), locks down the service object with a protected DACL granting control
  and stop rights (including `SERVICE_USER_DEFINED_CONTROL` / control 128) only to SYSTEM and
  Administrators while keeping read-only status/config queries for unprivileged users, configures
  SCM restart recovery for both crashes and non-zero exits, and updates and restarts an existing
  installation. `uninstall` sends the admin-only stop-if-idle service control (control 128) that
  checks under the helper's state lock for any live session — refusing without stopping if any
  launch is still signed in, or latching stopping (refusing new attaches and joins until the process
  exits) and waiting for a clean `SERVICE_STOPPED` exit (with watcher threads joined) if idle — then
  enables `SeDebugPrivilege`, undoes every remaining recorded session, endpoint deny ACE, and HNS
  namespace with a bounded deletion timeout, deletes all recorded `chopin-*` local groups, and
  deletes the service and registry state only once every undo succeeds (restarting the service for
  retry if any undo times out).

## Threats it is built against

- **An agent in a session** can't reach the pipe (its DACL), the host's compartment (it has no
  route there), or the proxy except through the relay, which adds the launch's secret itself. Nor
  can it stop or send user-defined controls to the service (the service object's protected DACL
  grants control rights only to SYSTEM and Administrators, protecting service availability against
  unprivileged DoS). Opening many idle connections hits the relay's per-launch and process-wide
  connection caps and idle timeout without spawning per-connection threads or exhausting handles.
- **Another local user** can't open the pipe, can't hijack the binary (the install path must be
  admin-only), and can't get a relay pointed at a port they took over (even via `SO_REUSEADDR`),
  since every listener on the proxy port is verified to belong to the owner on each connection. Nor
  can they serve the pipe in the helper's place: the helper reports `SERVICE_RUNNING` only after
  making its first instance exclusively (`FILE_FLAG_FIRST_PIPE_INSTANCE`), and always makes the next
  instance before it lets one go, so the name never lapses while it runs. While it isn't running,
  the connector checks a pipe's server (LocalSystem, running the installed helper) before it sends
  anything.
- **A member Windows wouldn't take out of a Planner's group** stays recorded as leaving. The
  helper tries again at every detach, start and sweep, and `status` lists it until it's out.
- **A deleted account's name given to a new account**, as Windows may: members and detaches match by
  SID, so the new account joins as itself, detaching an older record never strips the new account,
  and the old one is taken out at that join or at the next sweep.
- **A launch that outlives its connector** keeps a relay only until the helper's sweep. Even with
  one, a later connector's proxy never issued its secret, so it refuses the connection.
- **A crash of the helper** leaves sessions with their compartment and no relay, so no way out. On
  start it relays again only for sessions that finished attaching and are still live, detaches the
  rest (including mid-attach or mid-detach records), and makes the endpoints deny the running ones
  again. Because detach persists its deleting state before resetting a session's compartment, a
  crash can never leave an unmapped session treated as live.
- **A service that starts or restarts** makes its ports anew, without the ACEs. The helper watches
  the DNS Client (1 ms timer on restart, keeping the old process handle open to prevent PID reuse,
  and falling back to SCM notifications if a restart lasts over a minute), WinHTTP's demand-start
  auto-proxy service, and the print spooler via SCM status notifications. When any of them starts or
  restarts (including a demand-start of `WinHttpAutoProxySvc`), the helper denies its ports again
  under the same state lock as attach and detach, inspects each live launch's processes for an ALPC
  port connected to the new service process, and notes any launch with one as ended (without ever
  resurrecting a detached record); `status` lists it with why, and the connector ends it. Every
  endpoint is checked again each second, and a process that starts in an interactive session within
  a quarter second, for the UI ports a session makes as it goes.

## The checkout projection

The crate also builds `chopin-checkout-projection`, which is not a service and never runs as
SYSTEM. The connector starts one, as the person, for each launch that reads the person's checkout
(a Planner's, for example). It projects the checkout into a pre-created folder in the launch's
sealed space with Windows' Projected File System, the counterpart of the read-only share a Linux
launch reads the checkout through:

- the launch reads the checkout live: an edit, a new file, a deletion, a file replaced by a rename
  over it (an editor's atomic save), a file replaced by a directory or a directory by a file, or a
  folder renamed or removed shows on its next read, even an edit that keeps a file's size and last
  write time; an edit blocked by an open handle (`ERROR_SHARING_VIOLATION`) is queued and retried
  until it succeeds;
- the launch can't write there: the caller seals the folder read-only for the agent, the provider
  refuses to create a missing root folder, and its ProjFS notification callback vetoes in-place
  edits, deletes, renames, and hardlinks;
- the checkout's own access never changes;
- it shows only what resolves inside the checkout: a link that leads elsewhere isn't shown, and
  every answer comes from the file it opened and checked, so a link changed meanwhile can't lead it
  out;
- a link inside the checkout shows what it leads to, follows that file's changes, and its alias is
  pruned when removed or retargeted;
- large files stream in bounded 1 MiB sector-aligned chunks, and read errors fail cleanly instead of
  writing truncated data;
- when Windows drops change notifications (`ERROR_NOTIFY_ENUM_DIR` or zero-byte overflow), the
  watcher stays alive and checks everything projected so far again;
- it announces readiness only after the directory watcher is armed, drains stdin in a fixed buffer,
  and joins the watcher cleanly before stopping virtualization when stdin closes.

It needs the Projected File System feature (`Client-ProjFS`), which Chopin's Windows setup turns
on.

## Building

```powershell
cargo test
cargo build --release
```

The projection's tests (`tests/projection.rs`) project folders on the machine they run on, so they
need the Projected File System feature on there too:
`Enable-WindowsOptionalFeature -Online -FeatureName Client-ProjFS -NoRestart`, as an
administrator.

CI builds and tests it on Windows with the pinned toolchain, and checks its dependencies with
`cargo deny`. Both programs link the C runtime in statically for both x64 and ARM64
(`.cargo/config.toml`), so they run on a Windows with no Visual C++ runtime installed, as a fresh
Windows 11 has none.
