# Chopin session helper

A small Windows service that Chopin's Windows setup installs once, with the owner's consent. On a
Windows machine, Chopin runs each Planner and build in an isolation session of its own: a fresh
agent account with its own Windows session and desktop. The helper gives each such session a
network of its own, which takes administrator rights:

- an HNS host namespace, whose compartment becomes the session's default, so every process the
  session starts gets its own `127.0.0.1` and no network adapter;
- a relay on that `127.0.0.1`, at the port of the owner's allow-list proxy, which carries each
  connection to the proxy in the host's compartment, opened with the launch's secret line, so the
  proxy serves it only while the launch is live;
- a deny ACE for the session's agent account, first in the DACL of each named ALPC port of the
  services that would otherwise act for it beyond its compartment (the DNS Client, WinHTTP's
  auto-proxy service, the print spooler) and of each other interactive session's UI (its text
  input, desktop composition and shell), so it can neither resolve names nor reach the owner's
  desktop. The ACEs go at detach.

Everything else Chopin does on Windows runs unelevated, as the signed-in owner.

## Who may ask it what

- It answers on one named pipe, `\\.\pipe\chopin-session-helper`, which only SYSTEM and the owner
  recorded at install may open, and only from this machine. Who asks is read from the pipe
  client's own token, never from the request. An agent account is refused even if it could open
  the pipe.
- It has six requests: `attach`, `detach`, `join` and `drop` (a Planner's group), `sweep`,
  `status`. It runs no program and takes no path. It writes nothing but its own state, under `HKLM\SOFTWARE\Chopin\SessionHelper`, which only
  SYSTEM and Administrators may read.
- `attach` acts only on an agent account Windows itself recorded as made for the owner, for a
  Chopin app (`RegistrationId` under the owner's SID in
  `HKLM\SYSTEM\CurrentControlSet\Services\IsolationSession\Data2\Users`), signed in to exactly one
  session. Its relay leads only to a port a process of the owner's listens on, checked again for
  every connection.
- `detach` and `sweep` act only on the sessions the helper itself recorded for the owner. They
  never touch another application's network namespaces.

## Threats it is built against

- **An agent in a session** can't reach the pipe (its DACL), the host's compartment (it has no
  route there), or the proxy except through the relay, which adds the launch's secret itself.
- **Another local user** can't open the pipe, and can't get a relay pointed at a port they took
  over, since the owner of the listening process is checked for each connection. Nor can they
  serve the pipe in the helper's place: the helper makes its first instance only if the name is
  free, and always makes the next instance before it lets one go, so the name never lapses while
  it runs. While it isn't running, the connector checks a pipe's server (LocalSystem, running the
  installed helper) before it sends anything.
- **A member Windows wouldn't take out of a Planner's group** stays recorded as leaving. The
  helper tries again at every detach, start and sweep, and `status` lists it until it's out.
- **A deleted account's name given to a new account**, as Windows may: members are known by
  SID, so the new account joins as itself, and the old one is taken out at that join or at the
  next sweep.
- **A launch that outlives its connector** keeps a relay only until the helper's sweep. Even with
  one, a later connector's proxy never issued its secret, so it refuses the connection.
- **A crash of the helper** leaves sessions with their compartment and no relay, so no way out. On
  start it relays again for the sessions still running, detaches the rest, and makes the
  endpoints deny the running ones again.
- **A service that restarts** makes its ports anew, without the ACEs. The helper watches the DNS
  Client's process, and the moment it is running again (a 1 ms timer while it waits) denies the
  launches again: measured, a launch's lookups were still refused right after a restart. A process
  that connected to it in that moment keeps the connection while it runs, so the helper then looks
  through each launch's processes for a port connected to the DNS Client's new process, and notes
  any launch with one as ended; `status` lists it with why, and the connector ends it. Every
  endpoint is checked again each second, and a process that starts in an interactive session
  within a quarter second, for the UI ports a session makes as it goes.

## The checkout projection

The crate also builds `chopin-checkout-projection`, which is not a service and never runs as
SYSTEM. The connector starts one, as the person, for each launch that reads the person's checkout
(a Planner's, for example). It projects the checkout into a folder in the launch's sealed space
with Windows' Projected File System, the counterpart of the read-only share a Linux launch reads
the checkout through:

- the launch reads the checkout live: an edit, a new file, a deletion, a file replaced by a rename
  over it (an editor's atomic save), or a folder renamed or removed shows on its next read, even an
  edit that keeps a file's size and last write time;
- the launch can't write there, because its account may only read that folder;
- the checkout's own access never changes;
- it shows only what resolves inside the checkout: a link that leads elsewhere isn't shown, and
  every answer comes from the file it opened and checked, so a link changed meanwhile can't lead it
  out;
- a link inside the checkout shows what it leads to, and follows that file's changes;
- when Windows drops some of the checkout's changes, it checks everything projected so far again;
- it stops when its standard input closes, as when the connector ends the launch or dies.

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
`cargo deny`. Both programs link the C runtime in (`.cargo/config.toml`), so they run on a Windows
with no Visual C++ runtime installed, as a fresh Windows 11 has none.
