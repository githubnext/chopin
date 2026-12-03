# Agents in Windows sessions

On a Windows machine, `chopin` runs every Planner, build and coding agent in a Windows session of its
own. Each launch gets its own Windows account, desktop and network, which go when it ends. A Windows
machine never runs microVMs; a Linux machine runs [NVX microVMs](nvx-sandbox.md).

The sessions are Windows isolation sessions, which `chopin` makes with Microsoft eXecution Container
(MXC). The code is `apps/connector/src/windows-sandbox.ts`, behind the same `Sandbox.spawn` every
launch goes through.

## What a launch gets

- **Its own account and desktop.** Windows makes an agent account for the launch and deletes it at
  the end. The launch's programs run in that account's own session, so computer use works on a
  desktop of its own: agent-desktop reads its UI tree and takes its screenshots. Nothing of the
  person's desktop, clipboard or windows is in reach.
- **Its own folder.** `C:\ProgramData\chopin-<id>\launches\<session>` holds its temporary files, its
  tools' homes and its repository clone. `chopin` makes it with access for only its own user,
  SYSTEM and administrators, in the same step that creates it. Then it lends the launch's account each
  folder inside that the launch uses, one by one, so the launch can never swap one of them for a link.
  Nothing the launch makes there can shut `chopin` out: an owner may change what it makes, but never
  who can reach it.
- **Its repository, made in its session.** The launch's own git clones its repository, from a
  read-only view of the repository's source, before its program starts. A relaunched Planner checks
  out its branch the same way. The host never runs git in a folder a launch writes, and never follows
  a path there.
- **The Planner's clone, kept.** A Planner's repository lives in
  `C:\ProgramData\chopin-<id>\planners\<id>` and outlives each launch, as its disk does on Linux. That
  folder is given once to a local group of that Planner's own. Each of its launches joins the group
  before its session signs in and leaves it at the end. Starting a Planner afresh (its reset) empties
  the folder and drops the group. Forgetting the Planner removes both the next time `chopin` starts.
  A guest Planner's go as soon as it leaves the machine (see below).
- **The person's checkout, read-only and live.** The owner's own Planner reads the owner's checkout,
  uncommitted files included, the way a Linux Planner reads its read-only share.
  `chopin-checkout-projection`, running as the person, shows the checkout inside the launch's folder
  with Windows' Projected File System.
  - Edits, new and deleted files, atomic saves and folder renames show on the launch's next read.
  - The launch can't write there.
  - A link that leads out of the checkout isn't shown.
  - The checkout's own permissions never change.
- **Only the helper hears it.** Before `chopin` sends the session helper anything, it checks who
  serves the helper's pipe: the helper's service, run by the service manager as LocalSystem from
  `C:\Program Files\Chopin`, on a pipe LocalSystem owns. A pipe anyone else makes under that name,
  as another user could while the helper restarts, is sent nothing, and `chopin` says so.
- **Its own network.** The session helper (`apps/session-helper`) gives each session a network
  compartment of its own. The only way out of it is `chopin`'s allow-list proxy, reached through a
  relay that adds a secret only that launch has. The launch's `localhost` is its own, so a server it
  starts doesn't clash with the person's or another launch's.
- **Its share of the machine, the same as on Linux.** The pool sizes and lets in each launch as it
  does on Linux (see [Machine resources](nvx-sandbox.md#machine-resources)), and holds it to that
  share with a Windows job object. As the session helper gives the launch's session its network, it
  makes the launch's job. The job's memory limit is the launch's memory, and a hard cap on CPU holds
  it to its processors' share of the machine: 2 of 16 processors is 12.5% of the machine's time,
  however many threads the launch runs. A program that asks for more memory than the job has left
  gets an out-of-memory error, and the rest of the launch runs on. The job also holds at most 1,024
  processes at once: a browser with eight pages beside sixteen parallel jobs peaked at 46, and a
  program that starts processes without end is stopped there. An administrator can set another
  number, from 16 to 65,536, as the DWORD `JobProcessLimit` under
  `HKLM\SOFTWARE\Chopin\SessionHelper`.
  - **Every process of the session is in the job.** `chopin` starts each of the launch's programs
    through the helper's own program, `chopin-session-helper launch`, which joins the job before it
    starts the program. So the program, and everything it starts, is in the job from its first
    instruction. The launcher finds the program on the launch's tools' `Path` as cmd.exe finds it, an
    npm `.cmd` shim included, and never in the working directory, which a repository fills. The
    program's words reach it in an environment variable, never on its own command line, which the
    session's runner hands to cmd.exe. No process can leave the job: Windows refuses a breakaway, and a job a program
    makes of its own nests inside the launch's, still held to the launch's limits.
  - **Programs started any other way are swept in.** Every 250 ms the helper puts each process of
    the launch's account that isn't in the job into it. That catches a program Windows started for
    the account outside the launch's programs, through COM or WMI. One that can't join, because it
    runs in another session or in a job outside the launch's, is ended: it would run outside the
    launch's share.
  - **What is outside it.** A program started some way other than `chopin`'s launcher runs outside
    the job for up to 250 ms, until the next sweep. Protected processes Windows itself runs for the
    account, such as Defender's session helper, can't be opened by the helper and stay outside.
    While the helper itself isn't running, nothing is swept.
  - **Only the launch may join its own job.** The job is SYSTEM's. The launch's account may only
    join it, read it and read who owns it, never change its limits or its access, nor end it. No
    other launch's account can open it. The launcher joins only a job SYSTEM owns, so a job a launch
    made itself under its job's name is never joined, nor held by the helper.
  - **The pool's limits together.** A job holds the processes of one Windows session only, and each
    launch has a session of its own, so no one job can hold the pool the way one cgroup does on
    Linux. Instead the helper holds each Chopin's launches to the machine's limits together through
    their own jobs, every second:
    - each launch's memory limit is at most its share, and is lowered, never below what it uses
      now, so that the limits together never pass the memory limit;
    - where the machine's owner set fewer CPUs than it has, the launches' CPU caps are scaled down
      alike whenever their shares together pass that number.

    The pool reads what the launches use from their jobs, as it reads its cgroup's
    `memory.current` on Linux.
  - **A helper that restarts ends nothing.** A job outlives the helper while its processes run, and
    its name is permanent: Windows keeps it with no handle open, until the helper lets go of it once
    nothing of the launch runs. So no one else can take the name, and a helper that starts again holds
    the same job again by it, with the limits the job has and the machine's limits it was last told,
    which it keeps, and ends no process of it, launcher running or not. Each launcher also holds a handle to
    its job while its program runs.
- **No back doors through the machine's services or desktops.** The helper also closes, to the
  launch's account alone, the services that would act for it beyond its network: the DNS Client,
  WinHTTP's auto-proxy service and the print spooler. It closes every other session's desktop too:
  text input, composition and shell. If the DNS Client restarts, the helper closes it again within
  milliseconds. A launch that reached it in that moment keeps the connection while it runs, so
  `chopin` ends it, and its error says why.
- **Its tools.** Node, Git, the agent and the rest of its program's tools come from a read-only tools
  directory `chopin` builds for that program. Its program is named the way the tools' `Path` finds
  it, never by a path on the host.
- **Nothing of the owner's, for a guest.** A guest launch is one for someone other than the
  machine's owner, such as a teammate's on a Shared machine (see
  [Guest launches](nvx-sandbox.md#guest-launches) for what the connector gives one on any machine).
  A Windows machine doesn't take guest launches yet: it doesn't say `chopin-connector-guests: 1`, so
  Chopin places none there. A launch's account can still reach a folder the machine lets every
  account read or write, and until that's closed, a teammate's work stays off the owner's machine.
  What a guest launch gets on Windows once it does:
  - It is shown none of the owner's checkouts. Its repository's source, and what a guest Planner
    reads as its checkout, is its own clone in `<base>\guests\<launch>`, which the host made with
    that launch's own GitHub token. That folder holds its token folder and agent state too, and goes
    when the launch ends.
  - Each folder in it that the launch uses is lent to that launch's account alone, as any launch's
    is, and taken back when it ends.
  - When a guest Planner leaves the machine, its disk is removed. Its folder in
    `C:\ProgramData\chopin-<id>\planners`, its group, and everything its group was given go then
    too, not at the next start (`Sandbox.forgetDisk`).
- **Folders made before anything else.** Before `chopin` makes, lists or removes anything under
  `C:\ProgramData\chopin-<id>`, it makes that folder its own. It also makes the launches and
  Planners folders inside reachable by only its own user, SYSTEM and administrators. It refuses a
  link or another user's folder in their place.

## What the machine needs

- Windows 11 26H2, build 26300.9550 or later, on x64 or Arm64, where Windows can make isolation
  sessions. `chopin` asks Windows (`wxc-exec --probe`) as it connects. If it can't, `chopin` runs
  nothing and says why and how to fix it.
- `chopin` running in the person's interactive sign-in, where Windows lets it make sessions.
  `chopin service install` starts it each time they sign in.
- On a machine no one signs in to, such as one a server provisions: a local user of `chopin`'s own,
  not an administrator, whom Windows signs in by itself at boot (auto-logon), so that `chopin` runs
  in that user's interactive sign-in. Set it up for that user with
  [`chopin windows setup --for`](#setting-up-a-machine-no-one-signs-in-to), and run
  `chopin service install` as that user. Keep the user's password as the LSA secret Windows reads
  for auto-logon (`LsaStorePrivateData`, which Sysinternals Autologon uses), never in Winlogon's
  `DefaultPassword` registry value: every account on the machine can read that key, each launch's
  included, and the user it signs in can read every launch's folders.
- The session helper and the checkout projection installed, and Windows' Projected File System
  feature (`Client-ProjFS`) turned on. All three need an administrator once: see
  [The one-time setup](#the-one-time-setup). `chopin status` says whether the setup is done.
- MXC itself, which `chopin` installs on its first start. It downloads the `@microsoft/mxc-sdk`
  package its release pins (`MXC_RELEASE` in `apps/connector/src/windows-mxc.ts`), checks the
  package's SHA-256 and its `wxc-exec.exe`'s, and keeps it in `<base>\mxc\<version>`.

## The one-time setup

Run `chopin windows setup` from your own shell, not an elevated one: the session helper serves
whoever runs it. On a machine no one signs in to, an administrator uses `--for` instead (see
[Setting up a machine no one signs in to](#setting-up-a-machine-no-one-signs-in-to)). Windows asks an administrator to approve it. If no one approves, nothing changes.
Your `chopin` carries both programs, so nothing is downloaded.

Once approved, the setup runs Windows' own PowerShell, which it finds where Windows says System32
is. Before it runs any command, it stops looking at your PATH, your PowerShell modules and your
temporary folder, so nothing of yours runs as an administrator. It does these steps, in order:

1. It makes `C:\Program Files\Chopin` chopin's own: owned by the Administrators, and writable only
   by SYSTEM and the Administrators. It removes links, anything another account owns, and anything
   it didn't make there. Running it again repairs a broken install this way.
2. It copies the two programs into a private folder there. It checks each copy's SHA-256 against
   the one your `chopin` carries, then puts it in place. It never runs a file from a folder you
   can write.
3. It installs and starts the session helper for you, or leaves it alone when it already runs
   these programs for you.
4. It turns on the Projected File System.

If a step fails, the setup says what it did and what is left. Running `chopin windows setup` again
finishes it. One setup runs at a time on a machine. `chopin windows uninstall` removes the helper
and the projection, and leaves the Projected File System on.

### Setting up a machine no one signs in to

On a machine no person uses, such as one a server provisions, an administrator sets `chopin` up for
the local user it will run as:

```text
chopin windows setup --for <user> [--block-ntlm]
```

It runs from an elevated administrator's shell, or as SYSTEM, where Windows asks nothing, so it
needs no one at the screen. It does the same steps as above, for `<user>`: the session helper serves
that user, not whoever ran the command. `<user>` is a local account of this computer, given as
`<name>`, `.\<name>` or `<computer>\<name>`, and it must not be an administrator. `chopin` refuses
anything else before it changes anything: a domain or Microsoft account, an account this computer
doesn't have, or a member of the Administrators group. It takes no password; signing that user in at
boot is up to the machine's own provisioning (see [What the machine needs](#what-the-machine-needs)). It
exits 0 once everything is done, and 1 if it refused or a step failed, saying which step and what's
left. Run the same command again to finish it.

Windows starts that PowerShell with your environment and your registry settings, before chopin's
script runs, when you approve your own elevation (UAC's usual setting). .NET reads its `COR_*` and
`COMPLUS_*` variables then, and PowerShell its execution policy. Microsoft doesn't count elevating
as yourself as a security boundary: a program already running as you could act through it. With an
administrator's separate account, Windows starts it with theirs. Once chopin's script starts, it
sets PATH to System32, PATHEXT to `.EXE`, the module path to System32's, and the temporary folder to
one only SYSTEM and the Administrators can open, and turns the module analysis cache and module
autoloading off.

## Pool machines

A pool machine is one the server owns and lends to everyone it lets in (`chopin connect --pool`):
every launch on it is a guest launch, and no person signs in to it. It is set up as
[a machine no one signs in to](#setting-up-a-machine-no-one-signs-in-to): a local user of `chopin`'s
own, not an administrator, whom Windows signs in by itself when it starts (auto-logon), so that after
a restart it runs agents again without anyone signing in.

`chopin` checks its sign-in as it connects, and `chopin status` says it on its `Sign-in` line:

- On any Windows machine, `chopin` refuses to start in Windows' session 0, where services run, and
  says why: Windows makes isolation sessions only for a program in a sign-in.
- A pool machine's `chopin` says so when it runs as an account that isn't the computer's own (a
  domain or Microsoft account), and when Windows signs no one, or someone else, in at boot. It runs
  anyway: it is already in a sign-in, and only a restart would stop it.
- It also says so when Winlogon's registry key holds the auto-logon password (`DefaultPassword`),
  which every account on the machine can read (see [What the machine needs](#what-the-machine-needs)).
  It reads only whether the value is there, never the value.

## File shares

A launch's network leads nowhere but the proxy, but Windows' file sharing client works below it.
On its own, a launch could write files to a share on some server that accepts its account's
sign-in. Windows can only change that for the whole machine: `chopin windows setup --block-ntlm`
refuses NTLM sign-ins to file shares (`Set-SmbClientConfiguration -BlockNTLM`). Here is what
changes for you:

- Shares you reach with your domain sign-in, by name, keep working: they use Kerberos.
- Shares by IP address, Azure Files with a storage account key, and a NAS with its own local
  accounts stop working, until you add each one to the exceptions:
  `chopin windows smb-exception add <server>`. Use exact names or addresses; wildcards don't match.
  A launch can reach an excepted server too.
- `chopin windows smb-exception list` shows them, and `remove` takes one out.

The first time `chopin` changes this setting, it records how it was. `chopin windows allow-ntlm`
puts exactly that back. If the setting was changed by hand since `chopin` last set it,
`allow-ntlm` says what would change and does nothing. `chopin windows allow-ntlm --force` puts it
back anyway. `chopin status` says when `chopin` made the change.

Windows has this setting from Windows 11 24H2 on. On an older Windows, `chopin` changes nothing, and
`chopin status` says the gap remains.

## When a launch ends, or `chopin` dies

A launch ends in the order Windows needs:

1. Its session stops. A session that never started runs nothing, so it isn't stopped.
2. The helper takes back its network and its group memberships, and lets go of its job. Until
   nothing of the launch's account runs, it keeps ending the account's processes every 250 ms,
   wherever they run: a stop can leave some, which could start more outside any job. Only then does
   it forget the launch and let go of its job's name. A helper that started again in the meantime
   goes on with it the same way.
3. Windows deletes its account.
4. Its view of the person's checkout stops, and its folder goes.

If Windows won't stop a session, `chopin` says so. The session may still be running, so it keeps its
network, its closed services and its account. If Windows stops a session but won't delete it,
`chopin` says so too. In both cases `chopin` lets go of everything else, but the session keeps its
folder and its share of the machine's room for agents: something still running there may use it, so
nothing new is let in on top of it. `chopin` tries again to end the session every minute, and once
Windows ends it, its folder and its share go. If `chopin` stops first, the next start's sweep ends
the session.

Sessions outlive a `chopin` that dies: the agent account and its programs keep running. So each
start of `chopin` sweeps before it starts anything:

1. It ends the sessions a dead `chopin` left, which its records and Windows' own list of agent
   accounts name.
2. It asks the helper to take back what those sessions held.
3. It removes their folders, but only those whose session is gone. Another `chopin` sharing the state
   folder, and a session Windows wouldn't end, keep theirs.
4. It removes the folders and groups of Planners whose disks are gone.
5. A session it couldn't end holds its share of the machine's room for agents, at its kind's size,
   before anything is let in. `chopin` sweeps again every minute until Windows ends the session,
   then lets its share and its folder go.
6. Once the sessions are ended, so that none holds a file of theirs open, `chopin connect` removes
   what guest launches a dead `chopin` left in `<base>\guests`, before it takes any work. For each
   guest Planner's disk it finds, the Planner's folder and group go too (`Sandbox.forgetDisk`). What
   a session Windows wouldn't end still holds open is left for the next start.

A launch a dead `chopin` left keeps what its account was given on folders outside its own, such as
its agent home. Once the sweep deletes that account, those entries name an account that no longer
exists. Windows never gives its SID to another account, so they let no one in.

A Planner's group is different while it still exists. A launch a dead `chopin` left, not yet swept,
keeps the group in its sign-in token even after the group is deleted. So when a Planner starts
afresh or is forgotten, `chopin` first takes back everything its group was given, outside the
Planner's folder too, and only then deletes the group.

A view of the person's checkout never outlives `chopin`: its program ends when `chopin` does.
