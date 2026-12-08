//! What the helper does for each request, over what Windows offers (`Platform`) and what it
//! recorded (`Store`). The decisions are small pure functions (`admit_attach`, `swept`); everything
//! that touches Windows is behind the two traits, and one lock guards every store mutation and
//! endpoint DACL edit together so watchers, detaches, and background deletions never race.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::endpoints::Agent;
use crate::jobs::{
	cpu_rates, lowered, memory_limits, planner_floor, shared_cpus, shared_limits, victims, Cpu, Job, Kind, Limits,
	Member, MemoryEvent, Pool, Share, AT_LIMIT, MIB,
};
use crate::request::{chopin_app_id, planner_group, Ended, Leaving, Request, Response};

/// At most this many sessions of one owner hold a compartment at once.
pub const RECORDS_PER_OWNER: usize = 64;

/// Why the helper ended a build of a pool that shares one budget, its runner's memory full.
pub const OUT_OF_MEMORY: &str =
	"Stopped for memory: this runner's memory was full, and its Planner keeps priority on it, so chopin ended this build.";

/// Why the helper ended a launch whose session still runs but whose relay secret it no longer has:
/// the secret lasts one boot, and the helper never relays without it.
pub const SECRET_GONE: &str =
	"Stopped: the session helper no longer has this launch's relay secret, so it can't relay for it again.";

/// Why the helper ended a launch an earlier helper attached, whose relay secret, kept on disk then,
/// it couldn't move into its volatile key: it relays only for a secret it has moved off the disk.
pub const SECRET_ON_DISK: &str =
	"Stopped: the session helper couldn't move this launch's relay secret off the disk, so it doesn't relay for it.";

/// Whether the helper ended `record`'s launch over its relay secret (`SECRET_GONE`, `SECRET_ON_DISK`):
/// such a launch keeps its isolation and its job until its session is gone, and never gets a relay
/// or an attach again, whatever its secret reads later.
fn ended_over_secret(record: &Record) -> bool {
	matches!(record.ended.as_deref(), Some(SECRET_GONE) | Some(SECRET_ON_DISK))
}

/// The code `status` gives a launch the helper ended for memory (`OUT_OF_MEMORY`).
pub const OUT_OF_MEMORY_CODE: &str = "out-of-memory";

/// How long a pass that ended builds for memory waits for Windows to take their memory back, so the
/// Planner is given it in that pass: longer where a Planner is joining, whose job is never made with
/// less than its floor while ended builds still hold it.
const ENDED_WAIT: Duration = Duration::from_secs(1);
/// How long one pass at ending a launch's account's every process (`Helper::end_pending`) goes on before it moves on to
/// the next launch; the launch stays isolated, and the next pass tries again.
const OWNER_STOP_WAIT: Duration = Duration::from_secs(1);
const JOINING_WAIT: Duration = Duration::from_secs(5);

/// What Windows recorded, when it made an agent account, under the account of the caller that
/// asked for it: the app it was made for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Marker {
	pub registration_id: String,
	pub sid: Option<String>,
}

/// A session the helper gave a compartment, kept until every per-launch change is undone. Written
/// before the namespace is made, with its id chosen first, so a crash at any step leaves a record
/// that recovery or sweep undoes cleanly.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Record {
	pub agent: String,
	pub owner: String,
	pub app_id: String,
	pub proxy_port: u16,
	/// The relay's secret: empty when the record holds none this boot, as after a reboot.
	pub secret: String,
	/// Whether the helper couldn't read the secret it keeps for this record (`secret` is then empty).
	/// The record stays in force: its account's endpoints stay denied, its job watched, and it holds
	/// its session against another attach. No relay starts for it, and its secret is never written
	/// back.
	pub secret_unreadable: bool,
	/// Whether the secret was read from the record itself, where a helper before the volatile key
	/// kept it on disk. It is moved off the disk before the helper relays for it again.
	pub secret_on_disk: bool,
	pub namespace: String,
	pub session: u32,
	/// The agent account's SID, which the machine's endpoints deny (see `crate::endpoints`).
	pub sid: Option<String>,
	pub compartment: Option<u32>,
	/// Why the launch must end, once the helper found it must (see `Ended`).
	pub ended: Option<String>,
	/// Whether the helper ended it for memory, its pool's being full (`OUT_OF_MEMORY`).
	pub out_of_memory: bool,
	/// True only after `attach` finished setting the compartment, relay, session mapping, and
	/// endpoint denies. A crash before this leaves `attached = false` so `recover` detaches it
	/// instead of treating a half-attached session as live.
	pub attached: bool,
	/// Detached (or rolling back a failed attach): kept until both `endpoints_undone` and
	/// `namespace_deleted` are true.
	pub deleting: bool,
	/// True when this launch has no endpoint deny ACEs left to remove (either never applied, no SID,
	/// or a full `enforce_endpoints` including its SID in `gone` succeeded).
	pub endpoints_undone: bool,
	/// True once Windows confirmed the HNS namespace is deleted (or not found).
	pub namespace_deleted: bool,
	/// The job that holds the launch's session to its share, made after the record that names it is
	/// written (see `crate::jobs`); none for a launch given no share, such as a tools build.
	pub job: Option<Job>,
	/// The launch ends with the process that attached it (`Request::Attach`'s `end_with_owner`). Kept, like the
	/// secret, only for this boot (the registry holds it in a volatile key): a helper that starts again ends every
	/// launch so marked, as the process it watched for each is no longer known to it.
	pub end_with_owner: bool,
}

/// The process that attached a launch with `endWithOwner`, held open (so its id is never another's) from the moment
/// its request was read on the pipe: the launch ends when it exits.
pub trait Owner: Send + Sync {
	/// Whether the process has exited.
	fn exited(&self) -> bool;
	/// The process's id, which it keeps while it runs.
	fn id(&self) -> u32;
	/// What a watch waits on for its exit: the process's handle, on Windows.
	fn handle(&self) -> usize;
}

/// The machine's processes, at one moment: each one's id and its user's SID; and whether every
/// process listed was read whole. Windows lists a process that ends while it is listed without its
/// user, and that one may have been any account's.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Processes {
	pub listed: Vec<(u32, String)>,
	pub whole: bool,
}

/// A launch whose account's processes the sweep looks at: a live one's join its job; an ending one's
/// (its record deleting) all end, wherever they run, until none is left.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct JobTarget {
	pub job: String,
	pub sid: String,
	pub session: u32,
	pub ending: bool,
}

/// How a namespace's deletion went: done, or under way, its record to be completed via
/// `Helper::complete_namespace_delete` once it finishes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Deleted {
	Now,
	Later,
}

/// What the helper needs of Windows.
pub trait Platform {
	/// What Windows recorded for `agent` under `owner`'s SID, if anything.
	fn marker(&self, owner: &str, agent: &str) -> Option<Marker>;
	/// The ids of the Windows sessions `agent` (bound to `sid` when known) is signed in to.
	fn sessions_of(&self, agent: &str, sid: Option<&str>) -> Vec<u32>;
	/// The SID of the user whose process listens on 127.0.0.1:`port` in the host's own compartment.
	fn listener_owner(&self, port: u16) -> Option<String>;
	fn new_namespace_id(&self) -> String;
	/// Makes the network namespace `id`, with no adapter, and answers its compartment.
	fn create_compartment(&self, id: &str) -> Result<u32, String>;
	/// Deletes `record`'s namespace: at once, or, while Windows holds it, in the background,
	/// calling `Helper::complete_namespace_delete` once it is gone. A deletion already under way is
	/// not started again.
	fn delete_compartment(&self, record: &Record) -> Result<Deleted, String>;
	/// Removes what the account `sid`, named `agent`, a launch's that has ended, left that would
	/// outlive it: scheduled tasks, WMI event subscriptions, services and firewall rules of its own.
	/// Its account may be gone already: where Windows kept only its name, that name is matched.
	fn remove_leftovers(&self, _sid: &str, _agent: &str) -> Result<(), String> {
		Ok(())
	}
	/// Makes agent-desktop's interaction-lock folder for the launch account `sid` afresh, its own
	/// alone, before anything of its launch runs (`crate::windows::agent_locks` on Windows). Answers
	/// why not, with the fix.
	fn make_agent_lock(&self, _sid: &str) -> Result<(), String> {
		Ok(())
	}
	/// Removes the lock folder of the launch account `sid`, whose launch has ended, never following
	/// a link in it.
	fn remove_agent_lock(&self, _sid: &str) -> Result<(), String> {
		Ok(())
	}
	/// Removes the lock folder of every launch account but those `live` names (by SID), and of every
	/// account that is gone; answers the SIDs whose folders went.
	fn sweep_agent_locks(&self, _live: &[String]) -> Result<Vec<String>, String> {
		Ok(Vec::new())
	}
	/// Deletes the namespace `id`, which nothing runs in, before it answers: gone already is done.
	/// A helper that can't is refused, so a check that can't run fails.
	fn delete_namespace(&self, _id: &str) -> Result<(), String> {
		Err("This helper can't delete a network namespace at once.".into())
	}
	fn set_session_compartment(&self, session: u32, compartment: u32) -> Result<(), String>;
	/// The compartment id Windows currently maps `session` to (`GetSessionCompartmentId`), or
	/// `None` if unspecified/unavailable.
	fn session_compartment(&self, session: u32) -> Option<u32>;
	/// Listens on 127.0.0.1:`port` in `compartment`; each connection is carried to the owner's proxy
	/// on 127.0.0.1:`port` in the host's own compartment, opened with the launch's line. Answers the
	/// relay's number, which no other start answers (`stop_relay_started`).
	fn start_relay(&self, compartment: u32, port: u16, secret: &str, owner: &str) -> Result<u64, String>;
	/// Closes the relay of `compartment` and every connection it carries, waiting until all sockets
	/// are dropped.
	fn stop_relay(&self, compartment: u32);
	/// Closes the relay of `compartment` as `stop_relay` does, only if it is the one the start that
	/// answered `number` made: never one started since for another launch given the same compartment.
	fn stop_relay_started(&self, compartment: u32, number: u64);
	/// The SID of local group `name`, if there is one.
	fn group_sid(&self, name: &str) -> Option<String>;
	/// Makes local group `name`; answers its SID.
	fn create_group(&self, name: &str) -> Result<String, String>;
	fn add_member(&self, group: &str, member: &str) -> Result<(), String>;
	/// Takes `member` out of local group `group`; done already if it isn't a member, or the group is gone.
	fn remove_member(&self, group: &str, member: &str) -> Result<(), String>;
	fn delete_group(&self, name: &str) -> Result<(), String>;
	/// Makes every endpoint deny `agents` as `crate::endpoints` says, and no longer deny the
	/// accounts `gone`. Processes every endpoint independently without aborting on the first error,
	/// and returns `Err` if any required endpoint failed.
	fn enforce_endpoints(&self, agents: &[Agent], gone: &[String]) -> Result<(), String>;
	/// Makes the UI ports of `processes` (newly started interactive-session processes) deny `agents`
	/// and no longer deny `gone`.
	fn enforce_ui(&self, _agents: &[Agent], _gone: &[String], _processes: &[(u32, u32)]) {}
	/// Makes service `service`'s ports deny `agents` and no longer deny `gone`; answers the names of
	/// the ports that were successfully enforced.
	fn enforce_service(&self, _service: &str, _agents: &[Agent], _gone: &[String]) -> Result<Vec<String>, String> {
		Ok(Vec::new())
	}
	/// A new job's name, random (`crate::jobs::job_name`).
	fn new_job_name(&self) -> String {
		String::new()
	}
	/// Makes the job `job`, held to `limits`, which only processes of the account `sid` may join of
	/// their own (by the launcher), and none may leave.
	fn create_job(&self, _job: &Job, _sid: &str, _limits: Limits) -> Result<(), String> {
		Err("This helper can't hold a launch to its share.".into())
	}
	/// Holds `job` again, after the helper started again: the job itself where its processes kept it,
	/// with the limits it has, else a new one of its name held to `limits`, which the sweep fills
	/// again; answers the limits it holds the job to now. Never ends a process.
	fn adopt_job(&self, _job: &Job, _sid: &str, _limits: Limits) -> Result<Limits, String> {
		Err("This helper can't hold a launch to its share.".into())
	}
	/// Closes the helper's handle to the job named `name`; its name stays. Done already if it isn't held.
	fn close_job(&self, _name: &str) {}
	/// Lets go of the job named `name` for good: its name goes now, the job with its last process.
	fn release_job(&self, _name: &str) {}
	/// Holds the job named `name` to `limits` from now on.
	fn set_job_limits(&self, _name: &str, _limits: Limits) -> Result<(), String> {
		Ok(())
	}
	/// Ends every process of the job named `name` at once, as Windows ends a job's.
	fn end_job(&self, _name: &str) -> Result<(), String> {
		Err("This helper can't end a launch's job.".into())
	}
	/// What the processes of the job named `name` commit now, in bytes.
	fn job_memory(&self, _name: &str) -> Option<u64> {
		None
	}
	/// The machine's processes now, or `None` where Windows wouldn't list them.
	fn processes(&self) -> Option<Processes> {
		Some(Processes { listed: Vec::new(), whole: true })
	}
	/// Every process of each launch's account in `processes` joins its job, or ends where it can't,
	/// or, for an ending launch, ends (`crate::jobs::sweep`).
	fn sweep_jobs(&self, _launches: &[JobTarget], _processes: &[(u32, String)]) {}
	/// Whether a process of the account `sid` that `processes` lists may run still: any listed but a
	/// protected one Windows runs for the account, which the helper can't end, while it runs. One that
	/// has ended since it was listed counts: it may have started another first, which only a later list
	/// holds.
	fn agent_runs(&self, _sid: &str, _processes: &[(u32, String)]) -> bool {
		false
	}
	/// How many logical processors the machine has.
	fn host_processors(&self) -> u32 {
		1
	}
	/// The program a launch's programs are started by, which joins them to their job first.
	fn launcher(&self) -> Option<String> {
		None
	}
}

/// Whether Windows gives a launch a network of its own here, as an attach would: a namespace made,
/// with its compartment, and deleted again, with nothing in it. Each failure says which step Windows
/// refused, in its own words.
pub fn probe_network(platform: &impl Platform) -> Result<(), String> {
	let id = platform.new_namespace_id();
	platform
		.create_compartment(&id)
		.map_err(|error| format!("Windows couldn't make a network of its own for a launch: {error}"))?;
	platform
		.delete_namespace(&id)
		.map_err(|error| format!("Windows made a network for a launch but couldn't delete it again: {error}"))
}

/// The live launches of `records` (fully attached, not deleting, with a compartment and SID), whose
/// accounts the machine's endpoints deny.
pub fn agents_of(records: &[Record]) -> Vec<Agent> {
	records
		.iter()
		.filter(|r| !r.deleting && r.attached && r.compartment.is_some())
		.filter_map(|r| Some(Agent { sid: r.sid.clone()?, session: r.session }))
		.collect()
}

/// The SIDs of deleting records whose endpoint deny ACEs have not yet been confirmed removed,
/// excluding any SID currently live.
pub fn pending_gone(records: &[Record], live: &[Agent]) -> Vec<String> {
	let mut gone = Vec::new();
	for record in records {
		if record.deleting && !record.endpoints_undone {
			if let Some(sid) = &record.sid {
				if !live.iter().any(|a| a.sid.eq_ignore_ascii_case(sid))
					&& !gone.iter().any(|g: &String| g.eq_ignore_ascii_case(sid))
				{
					gone.push(sid.clone());
				}
			}
		}
	}
	gone
}

/// A Planner's group the helper made, and for whom; and the accounts it made members of it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Group {
	pub name: String,
	pub owner: String,
	/// The agent accounts made members, by name, with their SIDs.
	pub members: Vec<(String, String)>,
	/// Members whose removal Windows refused, by name and SID: tried again at every detach, start and
	/// sweep until it is done, and listed by `status` until then.
	pub leaving: Vec<(String, String)>,
}

/// What the helper recorded.
pub trait Store {
	fn records(&self) -> Vec<Record>;
	/// Creates a new record in storage.
	fn create(&self, record: &Record) -> Result<(), String>;
	/// Updates an existing record only if it still exists and its `namespace` matches (never creates
	/// or resurrects a deleted record). Returns `Ok(true)` if updated, `Ok(false)` if missing or
	/// mismatched.
	fn update_if_match(&self, agent: &str, namespace: &str, record: &Record) -> Result<bool, String>;
	fn remove(&self, agent: &str);
	fn groups(&self) -> Vec<Group>;
	fn save_group(&self, group: &Group) -> Result<(), String>;
	fn remove_group(&self, name: &str);
	/// Each Chopin's limits for its launches together, by app id, as its connector last said.
	fn pools(&self) -> Vec<(String, Pool)>;
	/// Keeps `pool` as the limits of the Chopin of `app_id`, for a helper that starts again.
	fn save_pool(&self, app_id: &str, pool: Pool) -> Result<(), String>;
	/// The launch accounts, by SID with their names, whose leftovers aren't removed yet
	/// (`Helper::leftovers_tick`).
	fn leftovers(&self) -> Vec<(String, String)>;
	/// Keeps `sid`, the account named `agent`, among `leftovers`, for a helper that starts again too.
	fn keep_leftovers(&self, sid: &str, agent: &str) -> Result<(), String>;
	fn forget_leftovers(&self, sid: &str);
	/// The accounts, by SID, whose launch ended this boot with the process that attached it: none of them is
	/// attached again (kept, like what it follows, only for this boot).
	fn owner_ended(&self) -> Result<Vec<String>, String>;
	fn keep_owner_ended(&self, sid: &str) -> Result<(), String>;
	/// Whether the record of `agent` with `namespace` is there: an error when that can't be told, never `false`.
	fn has_record(&self, agent: &str, namespace: &str) -> Result<bool, String>;
}

/// How an attach may go on: a new compartment for `session` and `sid`, or the one already given,
/// the same request having been made again while the record is live.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Admitted {
	New { session: u32, sid: String },
	Same { compartment: u32 },
}

/// Whether the owner's attach of `agent` may go on, from what was looked up for it. The caller is
/// the owner recorded at install; the account is one Windows made for this owner, for a Chopin app,
/// with a known SID, signed in to exactly one session; the proxy port is the owner's; a deleting or
/// mismatched existing record is refused; and the owner holds fewer than `RECORDS_PER_OWNER`.
#[allow(clippy::too_many_arguments)]
pub fn admit_attach(
	install_owner: &str,
	caller: &str,
	app_id: &str,
	proxy_port_owner: Option<&str>,
	marker: Option<&Marker>,
	sessions: &[u32],
	existing: Option<&Record>,
	owner_records: usize,
	request: (&str, u16, &str),
) -> Result<Admitted, Response> {
	let (agent, proxy_port, secret) = request;
	if caller != install_owner {
		return Err(Response::refused("not-owner", "Only the person this helper was installed for may ask it."));
	}
	if !chopin_app_id(app_id) {
		return Err(Response::refused("not-chopin", "Only Chopin's sessions get a network from this helper."));
	}
	let sid = match marker {
		Some(marker) if marker.registration_id == app_id => match marker.sid.as_deref().filter(|s| !s.is_empty()) {
			Some(sid) => sid.to_string(),
			None => return Err(Response::refused("not-yours", format!("Windows recorded no SID for {agent}."))),
		},
		Some(_) => return Err(Response::refused("not-chopin", format!("{agent} wasn't made for this Chopin."))),
		None => return Err(Response::refused("not-yours", format!("Windows made no account {agent} for you."))),
	};
	if let Some(record) = existing {
		if ended_over_secret(record) {
			return Err(Response::refused(
				"attached",
				format!("{agent}'s launch was ended over its relay secret; it is detached once its session is gone."),
			));
		}
		if !record.deleting
			&& record.attached
			&& record.owner == caller
			&& record.app_id == app_id
			&& record.proxy_port == proxy_port
			&& record.secret == secret
			&& record.sid.as_deref() == Some(sid.as_str())
		{
			if let Some(compartment) = record.compartment {
				return Ok(Admitted::Same { compartment });
			}
		}
		return Err(Response::refused("attached", format!("{agent}'s session already has a network.")));
	}
	let [session] = sessions else {
		return Err(Response::refused(
			"no-session",
			format!("{agent} is signed in to {} Windows sessions; it must be exactly one.", sessions.len()),
		));
	};
	if proxy_port_owner != Some(caller) {
		return Err(Response::refused(
			"not-your-port",
			format!("No process of yours listens on 127.0.0.1:{proxy_port}."),
		));
	}
	if owner_records >= RECORDS_PER_OWNER {
		return Err(Response::refused("too-many", format!("You hold {RECORDS_PER_OWNER} sessions' networks already.")));
	}
	Ok(Admitted::New { session: *session, sid })
}

/// Whether a record's session is gone: deleting, never finished attaching, its account no longer
/// recorded by Windows for its owner and app, or no longer signed in to the session it was given.
pub fn swept(record: &Record, marker: Option<&Marker>, sessions: &[u32]) -> bool {
	record.deleting
		|| !record.attached
		|| marker.is_none_or(|m| m.registration_id != record.app_id)
		|| !sessions.contains(&record.session)
}

/// Snapshot of a live launch passed from `enforce_service_for_restart` to `connected_to` outside
/// the state lock.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveTarget {
	pub agent: String,
	pub namespace: String,
	pub sid: String,
	pub session: u32,
}

pub struct Helper<P: Platform, S: Store> {
	pub platform: P,
	pub store: S,
	/// The SID of the person the helper was installed for.
	pub owner: String,
	/// Guards all store record/group mutations and endpoint DACL edits together so watchers,
	/// detaches, attaches, and async namespace completions never race.
	lock: Mutex<()>,
	/// Each Chopin's limits for its launches together, by app id, as its connector last said (it says
	/// them again every few seconds, so a helper that started again soon knows them again).
	pools: Mutex<BTreeMap<String, Pool>>,
	/// Each Chopin's pool as a pass last held every one of its jobs to, by app id: what its connector is
	/// told the helper holds them to, which may lag what it asked.
	held: Mutex<BTreeMap<String, Pool>>,
	/// The limits each held job was last set to, by name; for one Windows may have taken only some of,
	/// the larger memory of what it was and what it was to be.
	applied: Mutex<BTreeMap<String, Limits>>,
	/// The jobs whose limits Windows may have taken only some of, set again on the next pass.
	unsure: Mutex<BTreeSet<String>>,
	/// For each launch attached with `endWithOwner`, by agent, its attachment: the record's namespace and the process
	/// that attached it, which the owner watch waits on (`Helper::watched_owners`, `Helper::owner_ended`).
	owners: Mutex<BTreeMap<String, Watched>>,
	/// The launches attached with `endWithOwner` on their way to their end, by agent and namespace: whose owner has
	/// exited, that a start found marked, or that their launcher or a sweep detaches. Each stays isolated until its
	/// account runs nothing (`Helper::end_pending`). Taken after `owners` where both are.
	ending: Mutex<BTreeMap<(String, String), Ending>>,
	/// Which of the owner watch's two threads run, a bit each (`Helper::set_owner_thread`): while both don't, no launch
	/// is attached with `endWithOwner`, and `status` says so.
	owner_watch: std::sync::atomic::AtomicU8,
	/// Held while a launch is taken toward its end (`Helper::finish_ending`), so no two do so at once.
	finishing: Mutex<()>,
	/// Accounts `(sid_lower, agent_lower)` whose leftovers sweep (`Helper::leftovers_tick`) is
	/// running outside `self.lock`: `attach` refuses a launch matching either the SID or the agent
	/// name until the sweep finishes, so `remove_leftovers` never tears down a newly attached launch.
	/// Taken after `self.lock` where both are held.
	sweeping_leftovers: Mutex<BTreeSet<(String, String)>>,
}

/// One launch the owner watch waits on: which record it is, its account, session and relay (its compartment and the
/// number its start answered), and the process it ends with.
#[derive(Clone)]
pub struct Watched {
	pub namespace: String,
	pub sid: Option<String>,
	pub session: u32,
	pub relay: (u32, u64),
	pub owner: Arc<dyn Owner>,
}

/// A launch on its way to its end (`Helper::end_pending`): its account and session, the relay it was attached with
/// while this helper runs it, and whether it ends for its owner's exit, which keeps the account from being attached
/// again.
#[derive(Clone)]
struct Ending {
	sid: Option<String>,
	session: u32,
	relay: Option<(u32, u64)>,
	owner_gone: bool,
}

impl<P: Platform, S: Store> Helper<P, S> {
	pub fn new(platform: P, store: S, owner: String) -> Self {
		Self {
			platform,
			owner,
			lock: Mutex::new(()),
			pools: Mutex::new(store.pools().into_iter().collect()),
			held: Mutex::new(BTreeMap::new()),
			applied: Mutex::new(BTreeMap::new()),
			unsure: Mutex::new(BTreeSet::new()),
			owners: Mutex::new(BTreeMap::new()),
			ending: Mutex::new(BTreeMap::new()),
			owner_watch: std::sync::atomic::AtomicU8::new(0),
			finishing: Mutex::new(()),
			sweeping_leftovers: Mutex::new(BTreeSet::new()),
			store,
		}
	}

	fn lock(&self) -> std::sync::MutexGuard<'_, ()> {
		self.lock.lock().unwrap_or_else(|e| e.into_inner())
	}

	/// Answers one checked request from `caller`, a SID read from its pipe client's token.
	pub fn handle(&self, caller: &str, request: Request) -> Response {
		self.handle_from(caller, None, request)
	}

	/// Answers one checked request from `caller`, a SID read from its pipe client's token, sent by `process`, the
	/// pipe client's process, held open where the request is an attach with `endWithOwner`.
	pub fn handle_from(&self, caller: &str, process: Option<Arc<dyn Owner>>, request: Request) -> Response {
		if caller != self.owner {
			return Response::refused("not-owner", "Only the person this helper was installed for may ask it.");
		}
		match request {
			Request::Attach { agent, app_id, proxy_port, secret, share, kind, end_with_owner } => {
				let owner = match (end_with_owner, process) {
					(false, _) => None,
					(true, Some(_)) if !self.owner_watching() => return Response::refused(
						"owner-watch-down",
						"The helper isn't watching processes now, so it can't end a launch with the one that asked.",
					),
					(true, Some(process)) => Some(process),
					(true, None) => return Response::refused(
						"owner-unknown",
						"The helper couldn't tell which process asked, so it can't end the launch with that process.",
					),
				};
				self.attach(caller, &agent, &app_id, proxy_port, &secret, share, kind, owner)
			}
			Request::Pool { app_id, pool } => {
				let _guard = self.lock();
				// Kept, so a helper that starts again holds a launch attached before it is told it again to
				// the pool, as every other.
				let known = self.pools.lock().unwrap_or_else(|e| e.into_inner()).get(&app_id).copied();
				if known != Some(pool) {
					if let Err(error) = self.store.save_pool(&app_id, pool) {
						return Response::refused("pool-failed", error);
					}
				}
				self.pools.lock().unwrap_or_else(|e| e.into_inner()).insert(app_id.clone(), pool);
				if let Err(error) = self.pool_apply_locked(&app_id, None) {
					return Response::refused("pool-failed", error);
				}
				let members: Vec<Record> =
					self.pool_members_locked(&app_id).into_iter().filter(|r| r.owner == caller).collect();
				let memory_used = members
					.iter()
					.filter_map(|r| r.job.as_ref().and_then(|job| self.platform.job_memory(&job.name)))
					.sum();
				// Shared only once a pass has held every job to this very pool, and while every live launch
				// of the Chopin's is held by a job and known for what it is: one with no job (a tools build)
				// isn't held to the budget at all, and one of no kind may be the Planner, which the helper
				// can't keep priority for.
				let holds = self.held.lock().unwrap_or_else(|e| e.into_inner()).get(&app_id) == Some(&pool);
				let shared_budget = pool.shared
					&& holds && self
					.store
					.records()
					.iter()
					.filter(|r| r.app_id == app_id && r.owner == caller && r.attached && !r.deleting)
					.all(|r| r.job.as_ref().is_some_and(|job| job.kind.is_some()));
				Response::Pooled { ok: true, memory_used, launches: members.len(), shared_budget }
			}
			Request::Detach { agent } => {
				let record = {
					let _guard = self.lock();
					let found = self.store.records().into_iter().find(|r| r.agent == agent && r.owner == caller);
					if found.is_none() {
						// A Planner launch may join a group before sign-in and detach without ever
						// attaching a record.
						self.leave_locked(|name, _| name == agent);
					}
					found
				};
				if let Some(record) = record {
					// One that ends with its owner ends as it would for its owner's exit: its isolation lifted only once
					// its account runs nothing, tried again until then.
					if record.end_with_owner {
						let key = (record.agent.clone(), record.namespace.clone());
						let _finishing = self.finishing.lock().unwrap_or_else(|e| e.into_inner());
						let fresh = self.ending_of(&record, false);
						let ending = self
							.ending
							.lock()
							.unwrap_or_else(|e| e.into_inner())
							.entry(key.clone())
							.or_insert(fresh)
							.clone();
						if !self.finish_ending(&key.0, &key.1, &ending) {
							return Response::refused(
								"detach-pending",
								"Its account still runs, or its end couldn't be recorded: the helper keeps ending it, and detaches it once nothing of it runs.",
							);
						}
						self.ended(&key, &ending);
						return Response::Done { ok: true };
					}
					let detached = self.detach(&record);
					if let Err(error) = detached {
						return Response::refused("detach-failed", error);
					}
				}
				Response::Done { ok: true }
			}
			Request::Join { agent, app_id, group } => self.join(caller, &agent, &app_id, &group),
			Request::Drop { group } => {
				let _guard = self.lock();
				let Some(found) = self.store.groups().into_iter().find(|g| g.name == group && g.owner == caller) else {
					return Response::Done { ok: true };
				};
				// Deleting the group takes every member out with it.
				match self.platform.delete_group(&found.name) {
					Ok(()) => {
						self.store.remove_group(&found.name);
						Response::Done { ok: true }
					}
					Err(error) => Response::refused("drop-failed", error),
				}
			}
			Request::Sweep => Response::Swept { ok: true, removed: self.sweep(caller) },
			Request::Probe => match probe_network(&self.platform) {
				Ok(()) => Response::Done { ok: true },
				Err(error) => Response::refused("network-unavailable", error),
			},
			Request::Status => {
				let _guard = self.lock();
				let records: Vec<Record> = self.store.records().into_iter().filter(|r| r.owner == caller).collect();
				let leaving = self
					.store
					.groups()
					.into_iter()
					.filter(|g| g.owner == caller)
					.flat_map(|g| g.leaving.into_iter().map(move |(agent, _)| Leaving { group: g.name.clone(), agent }))
					.collect();
				Response::Status {
					ok: true,
					end_with_owner: self.owner_watching(),
					version: env!("CARGO_PKG_VERSION"),
					records: records.len(),
					leaving,
					ended: records
						.into_iter()
						.filter(|r| !r.deleting && r.attached)
						.filter_map(|r| {
							let code = r.out_of_memory.then_some(OUT_OF_MEMORY_CODE);
							Some(Ended { agent: r.agent, reason: r.ended?, code })
						})
						.collect(),
				}
			}
		}
	}

	/// Marks every deleting record whose SID was in `gone` as `endpoints_undone = true`, removing it
	/// immediately if its namespace was already deleted. Caller must hold `self.lock`.
	fn settle_gone_locked(&self, gone: &[String]) {
		if gone.is_empty() {
			return;
		}
		for mut record in self.store.records() {
			if record.deleting
				&& !record.endpoints_undone
				&& record.sid.as_deref().is_some_and(|s| gone.iter().any(|g| g.eq_ignore_ascii_case(s)))
			{
				record.endpoints_undone = true;
				if self.finished_locked(&record, None) {
					self.remove_locked(&record);
				} else {
					let _ = self.store.update_if_match(&record.agent, &record.namespace, &record);
				}
			}
		}
	}

	/// Forgets a deleting record with nothing left to undo, letting go of its job's name first: the
	/// record is what names it to a helper that starts again. One whose owner's exit was seen stays until
	/// its end's pass has kept its account from being attached again (`Helper::ended`): a helper that
	/// starts again before that finds it, and keeps it so. Its watch goes with it, and both are held
	/// through the removal, so an owner exit is seen either before it, keeping the record, or not at all.
	/// Caller must hold `self.lock`.
	fn remove_locked(&self, record: &Record) {
		let key = (record.agent.clone(), record.namespace.clone());
		let mut owners = self.owners.lock().unwrap_or_else(|e| e.into_inner());
		let ending = self.ending.lock().unwrap_or_else(|e| e.into_inner());
		if ending.get(&key).is_some_and(|ending| ending.owner_gone) {
			return;
		}
		if owners.get(&record.agent).is_some_and(|w| w.namespace == record.namespace) {
			owners.remove(&record.agent);
		}
		if let Some(job) = &record.job {
			self.platform.release_job(&job.name);
		}
		self.store.remove(&record.agent);
	}

	/// Whether a deleting record has nothing left to undo: its endpoints and namespace, and, for a
	/// launch that had a job, every process of its account that the helper could end, which the sweep
	/// ends until none is left (a stop can leave some, and they could start more outside any job). That
	/// is known only from the job watcher's look at the machine's processes, which names the accounts
	/// `idle` of which nothing ran: without one, a launch that had a job isn't done yet.
	fn finished_locked(&self, record: &Record, idle: Option<&[String]>) -> bool {
		if !record.endpoints_undone || !record.namespace_deleted {
			return false;
		}
		// A launch the sweep ends (one with a job, or one that ended with its owner) goes once its account runs nothing.
		let swept = record.job.is_some() || record.end_with_owner;
		match (swept, &record.sid, idle) {
			(true, Some(sid), Some(idle)) => idle.iter().any(|s| s.eq_ignore_ascii_case(sid)),
			(true, Some(_), None) => false,
			_ => true,
		}
	}

	/// Checks whether any other non-deleting record currently owns `session` (fallback when the
	/// kernel compartment id is unavailable). Caller must hold `self.lock`.
	fn session_reused_locked(&self, agent: &str, session: u32) -> bool {
		self.store.records().iter().any(|other| !other.deleting && other.agent != agent && other.session == session)
	}

	/// Returns true when `session` should be reset to compartment 1 for `record`: exact check
	/// `GetSessionCompartmentId(session) == record.compartment` when both are known, falling back to
	/// `!session_reused_locked` otherwise. Caller must hold `self.lock`.
	fn should_reset_session_locked(&self, record: &Record) -> bool {
		match (record.compartment, self.platform.session_compartment(record.session)) {
			(Some(comp), Some(current)) => current == comp,
			_ => !self.session_reused_locked(&record.agent, record.session),
		}
	}

	/// Computes the accounts that endpoints must deny right now: every live attached launch, plus
	/// any deleting launch whose session is still signed in and still mapped to its compartment
	/// (keeping denies in place if a compartment reset failed or crashed before completing). Caller
	/// must hold `self.lock`.
	fn live_agents_locked(&self, records: &[Record]) -> Vec<Agent> {
		let mut live = agents_of(records);
		for record in records {
			if record.deleting && !record.endpoints_undone {
				if let (Some(sid), Some(comp)) = (&record.sid, record.compartment) {
					if self.platform.session_compartment(record.session) == Some(comp)
						&& self.platform.sessions_of(&record.agent, Some(sid)).contains(&record.session)
						&& !live.iter().any(|a| a.sid.eq_ignore_ascii_case(sid))
					{
						live.push(Agent { sid: sid.clone(), session: record.session });
					}
				}
			}
		}
		live
	}

	/// Removes what each ended launch's account left that would outlive it, once no active record
	/// names the account: nothing of it runs, or is policed, any more. A deleting record whose
	/// endpoints are already undone, that isn't still being torn down by `finish_ending`, and whose
	/// account has no running processes in a whole process list taken after observing `deleting`
	/// doesn't hold back cleanup while Windows' HCN namespace deletion waits on TCP TIME_WAIT (the
	/// record itself still stays until namespace deletion completes). Its agent-desktop lock folder
	/// goes first (`Platform::remove_agent_lock`), then the rest (`Platform::remove_leftovers`). Its
	/// SID stays kept until all of it is done, through a helper that starts again. Then the lock
	/// folders of every other account no active record names go (`Platform::sweep_agent_locks`).
	/// Answers why Windows wouldn't, for each it wouldn't.
	pub fn leftovers_tick(&self) -> Vec<String> {
		let deleting_candidates: Vec<(String, String, String)> = {
			let _guard = self.lock();
			let ending = self.ending.lock().unwrap_or_else(|e| e.into_inner());
			self.store
				.records()
				.into_iter()
				.filter(|r| {
					r.deleting && r.endpoints_undone && !ending.contains_key(&(r.agent.clone(), r.namespace.clone()))
				})
				.filter_map(|r| Some((r.agent, r.namespace, r.sid?)))
				.collect()
		};
		let idle_deleting: BTreeSet<(String, String, String)> = if deleting_candidates.is_empty() {
			BTreeSet::new()
		} else if let Some(processes) = self.platform.processes().filter(|p| p.whole) {
			deleting_candidates
				.into_iter()
				.filter(|(_, _, sid)| !processes.listed.iter().any(|(_, user)| user.eq_ignore_ascii_case(sid)))
				.collect()
		} else {
			BTreeSet::new()
		};
		let holds_account = |r: &Record, ending: &BTreeMap<(String, String), Ending>| -> bool {
			let Some(sid) = r.sid.as_deref() else { return false };
			!(r.deleting
				&& r.endpoints_undone
				&& !ending.contains_key(&(r.agent.clone(), r.namespace.clone()))
				&& idle_deleting
					.iter()
					.any(|(a, n, s)| a == &r.agent && n == &r.namespace && s.eq_ignore_ascii_case(sid)))
		};
		let active = |records: &[Record], ending: &BTreeMap<(String, String), Ending>, sid: &str| {
			records
				.iter()
				.any(|r| holds_account(r, ending) && r.sid.as_deref().is_some_and(|s| s.eq_ignore_ascii_case(sid)))
		};
		let ended: Vec<(String, String)> = {
			let _guard = self.lock();
			let records = self.store.records();
			let ending = self.ending.lock().unwrap_or_else(|e| e.into_inner());
			self.store.leftovers().into_iter().filter(|(sid, _)| !active(&records, &ending, sid)).collect()
		};
		struct SweepingGuard<'a> {
			set: &'a Mutex<BTreeSet<(String, String)>>,
			entry: (String, String),
		}
		impl Drop for SweepingGuard<'_> {
			fn drop(&mut self) {
				self.set.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.entry);
			}
		}
		let mut refused = Vec::new();
		for (sid, agent) in ended {
			// Under the lock, so no attach of an account of the same SID makes its folder meanwhile;
			// also reserve `(sid, agent)` across `remove_leftovers` so a concurrent HCN completion
			// cannot let a new launch attach for this SID or agent name while cleanup is in flight.
			let _sweeping = {
				let _guard = self.lock();
				let records = self.store.records();
				let ending = self.ending.lock().unwrap_or_else(|e| e.into_inner());
				if active(&records, &ending, &sid) {
					continue;
				}
				drop(ending);
				let entry = (sid.to_ascii_lowercase(), agent.to_ascii_lowercase());
				self.sweeping_leftovers.lock().unwrap_or_else(|e| e.into_inner()).insert(entry.clone());
				let guard = SweepingGuard { set: &self.sweeping_leftovers, entry };
				if let Err(error) = self.platform.remove_agent_lock(&sid) {
					refused.push(error);
					continue;
				}
				guard
			};
			match self.platform.remove_leftovers(&sid, &agent) {
				Ok(()) => {
					let _guard = self.lock();
					let records = self.store.records();
					let ending = self.ending.lock().unwrap_or_else(|e| e.into_inner());
					if !active(&records, &ending, &sid) {
						self.store.forget_leftovers(&sid);
					}
					drop(ending);
					drop(_sweeping);
				}
				Err(error) => refused.push(error),
			}
		}
		{
			let _guard = self.lock();
			let records = self.store.records();
			let ending = self.ending.lock().unwrap_or_else(|e| e.into_inner());
			let live: Vec<String> =
				records.into_iter().filter(|r| holds_account(r, &ending)).filter_map(|r| r.sid).collect();
			drop(ending);
			if let Err(error) = self.platform.sweep_agent_locks(&live) {
				refused.push(error);
			}
		}
		refused
	}

	/// Deletes `record`'s namespace outside `self.lock`, then settles `namespace_deleted` under
	/// `self.lock` if deletion finished immediately.
	fn delete_and_complete(&self, record: &Record) -> Result<(), String> {
		match self.platform.delete_compartment(record)? {
			Deleted::Now => self.complete_namespace_delete(&record.agent, &record.namespace),
			Deleted::Later => {}
		}
		Ok(())
	}

	/// Called once Windows finishes deleting `namespace` (synchronously or from the background
	/// deletion thread). Sets `namespace_deleted = true` and removes the record iff `endpoints_undone`
	/// is also true, under `self.lock`.
	pub fn complete_namespace_delete(&self, agent: &str, namespace: &str) {
		let _guard = self.lock();
		let Some(mut record) =
			self.store.records().into_iter().find(|r| r.agent == agent && r.namespace == namespace && r.deleting)
		else {
			return;
		};
		record.namespace_deleted = true;
		if self.finished_locked(&record, None) {
			self.remove_locked(&record);
		} else {
			let _ = self.store.update_if_match(&record.agent, &record.namespace, &record);
		}
	}

	#[allow(clippy::too_many_arguments)]
	fn attach(
		&self,
		caller: &str,
		agent: &str,
		app_id: &str,
		proxy_port: u16,
		secret: &str,
		share: Option<Share>,
		kind: Option<Kind>,
		owner: Option<Arc<dyn Owner>>,
	) -> Response {
		let rollback_ns: Option<(Record, &'static str, String)>;
		{
			let _guard = self.lock();
			let records = self.store.records();
			let existing = records.iter().find(|r| r.agent == agent);
			// A session on its way to its end isn't attached again, whatever the store shows of its record now.
			if self.ending.lock().unwrap_or_else(|e| e.into_inner()).keys().any(|(name, _)| name == agent) {
				return Response::refused(
					"attached",
					"This session is on its way to its end, so it can't be attached now.",
				);
			}
			// Nor is one still watched whose record the store doesn't show, unless the store says that record is gone:
			// only the record itself lets its attachment be asked for again.
			if existing.is_none() {
				let watched =
					self.owners.lock().unwrap_or_else(|e| e.into_inner()).get(agent).map(|w| w.namespace.clone());
				if watched.is_some_and(|namespace| self.store.has_record(agent, &namespace) != Ok(false)) {
					return Response::refused(
						"attached",
						"This session ends with the process that attached it, and the helper can't read its record now.",
					);
				}
			}
			let marker = self.platform.marker(caller, agent);
			// An account whose launch ended with its owner is never attached again this boot; nor any while the
			// helper can't read which those are.
			let ended = match self.store.owner_ended() {
				Ok(ended) => ended,
				Err(error) => {
					return Response::refused(
						"state-unreadable",
						format!("The helper couldn't read which launches ended with their owner: {error}"),
					)
				}
			};
			if marker
				.as_ref()
				.and_then(|m| m.sid.as_deref())
				.is_some_and(|sid| ended.iter().any(|e| e.eq_ignore_ascii_case(sid)))
			{
				return Response::refused(
					"owner-ended",
					"This session's launch ended with the process that attached it, so it can't be attached again.",
				);
			}
			let marker_sid = marker.as_ref().and_then(|m| m.sid.as_deref());
			if self.sweeping_leftovers.lock().unwrap_or_else(|e| e.into_inner()).iter().any(
				|(sweeping_sid, sweeping_agent)| {
					sweeping_agent.eq_ignore_ascii_case(agent)
						|| marker_sid.is_some_and(|sid| sweeping_sid.eq_ignore_ascii_case(sid))
				},
			) {
				return Response::refused(
					"attached",
					"The helper is still removing what this account's previous launch left, so it can't be attached yet.",
				);
			}
			let sessions = self.platform.sessions_of(agent, marker.as_ref().and_then(|m| m.sid.as_deref()));
			let port_owner = self.platform.listener_owner(proxy_port);
			let (session, sid) = match admit_attach(
				&self.owner,
				caller,
				app_id,
				port_owner.as_deref(),
				marker.as_ref(),
				&sessions,
				existing,
				records.iter().filter(|r| r.owner == caller).count(),
				(agent, proxy_port, secret),
			) {
				Ok(Admitted::Same { compartment }) => {
					// One that ends with its owner is the same only to that very process, and only while it is watched:
					// never once it is ending, nor to a launch asking without the flag.
					if let Some(record) = existing.filter(|r| r.end_with_owner) {
						let watched = owner.as_ref().is_some_and(|owner| {
							self.owners
								.lock()
								.unwrap_or_else(|e| e.into_inner())
								.get(agent)
								.is_some_and(|w| w.namespace == record.namespace && w.owner.id() == owner.id())
						});
						let ending = self
							.ending
							.lock()
							.unwrap_or_else(|e| e.into_inner())
							.contains_key(&(agent.to_string(), record.namespace.clone()));
						if ending || !watched {
							return Response::refused(
								"attached",
								"This session ends with the process that attached it, which is another, or it is ending.",
							);
						}
					}
					let job = existing.and_then(|r| r.job.as_ref()).map(|job| job.name.clone());
					let launcher = job.as_ref().and_then(|_| self.platform.launcher());
					let end_with_owner = existing.is_some_and(|r| r.end_with_owner);
					let session_id = existing.map_or(0, |r| r.session);
					return Response::Attached { ok: true, compartment, session_id, job, launcher, end_with_owner };
				}
				Ok(Admitted::New { session, sid }) => (session, sid),
				Err(refused) => return refused,
			};
			if owner.as_ref().is_some_and(|owner| owner.exited()) {
				return Response::refused("owner-gone", "The process that asked has already exited.");
			}

			let job = share.map(|share| Job { name: self.platform.new_job_name(), share, kind });
			let mut record = Record {
				agent: agent.into(),
				owner: caller.into(),
				app_id: app_id.into(),
				proxy_port,
				secret: secret.into(),
				secret_unreadable: false,
				secret_on_disk: false,
				namespace: self.platform.new_namespace_id(),
				session,
				sid: Some(sid.clone()),
				compartment: None,
				ended: None,
				out_of_memory: false,
				attached: false,
				deleting: false,
				endpoints_undone: true,
				namespace_deleted: false,
				job: job.clone(),
				end_with_owner: owner.is_some(),
			};
			// Kept before the record that names it, so a helper that dies at any point after still
			// removes what the launch's account leaves, once it has ended.
			if let Err(error) = self.store.keep_leftovers(&sid, agent) {
				return Response::refused("compartment-failed", error);
			}
			if let Err(error) = self.store.create(&record) {
				return Response::refused("compartment-failed", error);
			}
			// agent-desktop's lock folder for the account, made afresh before anything of the launch runs,
			// after the record and the kept SID that remove it (`leftovers_tick`), whatever the helper dies
			// in. Its SID is the one Windows recorded for it, never one a request names.
			if let Err(error) = self.platform.make_agent_lock(&sid) {
				record.deleting = true;
				let _ = self.store.update_if_match(&record.agent, &record.namespace, &record);
				return self.finish_attach_rollback(Some((record, "agent-lock-failed", error)), _guard);
			}

			// The job after the record that names it: a job's name outlives the helper, so a helper
			// that dies between the two leaves a record that recovery undoes, never a job no record
			// names. The other launches of its Chopin make room for it first, so their limits together
			// never pass the pool.
			if let Some(job) = &job {
				if let Err(error) = self.pool_apply_locked(app_id, Some((job, &sid))) {
					record.deleting = true;
					let _ = self.store.update_if_match(&record.agent, &record.namespace, &record);
					return self.finish_attach_rollback(Some((record, "job-failed", error)), _guard);
				}
			}

			let compartment = match self.platform.create_compartment(&record.namespace) {
				Ok(compartment) => compartment,
				Err(error) => {
					record.deleting = true;
					let _ = self.store.update_if_match(&record.agent, &record.namespace, &record);
					rollback_ns = Some((record, "compartment-failed", error));
					// Drop lock before calling delete_compartment below.
					return self.finish_attach_rollback(rollback_ns, _guard);
				}
			};
			record.compartment = Some(compartment);
			if let Err(error) = self.store.update_if_match(&record.agent, &record.namespace, &record) {
				record.deleting = true;
				let _ = self.store.update_if_match(&record.agent, &record.namespace, &record);
				return self.finish_attach_rollback(Some((record, "compartment-failed", error)), _guard);
			}

			let relay = match self.platform.start_relay(compartment, proxy_port, secret, caller) {
				Ok(number) => (compartment, number),
				Err(error) => {
					record.deleting = true;
					let _ = self.store.update_if_match(&record.agent, &record.namespace, &record);
					return self.finish_attach_rollback(Some((record, "compartment-failed", error)), _guard);
				}
			};

			if let Err(error) = self.platform.set_session_compartment(session, compartment) {
				if self.should_reset_session_locked(&record) {
					let _ = self.platform.set_session_compartment(session, 1);
				}
				self.platform.stop_relay(compartment);
				record.deleting = true;
				let _ = self.store.update_if_match(&record.agent, &record.namespace, &record);
				return self.finish_attach_rollback(Some((record, "compartment-failed", error)), _guard);
			}

			// Mark endpoints_undone = false before editing any DACL so even a crash inside
			// `enforce_endpoints` knows partial deny ACEs may need removal on recovery.
			record.endpoints_undone = false;
			if let Err(error) = self.store.update_if_match(&record.agent, &record.namespace, &record) {
				if self.should_reset_session_locked(&record) {
					let _ = self.platform.set_session_compartment(session, 1);
				}
				self.platform.stop_relay(compartment);
				record.deleting = true;
				record.endpoints_undone = true;
				let _ = self.store.update_if_match(&record.agent, &record.namespace, &record);
				return self.finish_attach_rollback(Some((record, "compartment-failed", error)), _guard);
			}

			let records = self.store.records();
			let mut live = self.live_agents_locked(&records);
			live.push(Agent { sid: sid.clone(), session });
			let gone = pending_gone(&records, &live);
			if let Err(error) = self.platform.enforce_endpoints(&live, &gone) {
				// Undo session mapping, relay, and any partial deny ACEs added before the failure.
				if self.should_reset_session_locked(&record) {
					let _ = self.platform.set_session_compartment(session, 1);
				}
				self.platform.stop_relay(compartment);
				record.deleting = true;
				record.attached = false;
				record.endpoints_undone = false;
				let _ = self.store.update_if_match(&record.agent, &record.namespace, &record);
				let records = self.store.records();
				let live = self.live_agents_locked(&records);
				let undo_gone = pending_gone(&records, &live);
				if self.platform.enforce_endpoints(&live, &undo_gone).is_ok() {
					self.settle_gone_locked(&undo_gone);
				}
				return self.finish_attach_rollback(Some((record, "endpoints-failed", error)), _guard);
			}

			record.attached = true;
			if let Err(error) = self.store.update_if_match(&record.agent, &record.namespace, &record) {
				if self.should_reset_session_locked(&record) {
					let _ = self.platform.set_session_compartment(session, 1);
				}
				self.platform.stop_relay(compartment);
				record.deleting = true;
				record.attached = false;
				let _ = self.store.update_if_match(&record.agent, &record.namespace, &record);
				let records = self.store.records();
				let live = self.live_agents_locked(&records);
				let undo_gone = pending_gone(&records, &live);
				if self.platform.enforce_endpoints(&live, &undo_gone).is_ok() {
					self.settle_gone_locked(&undo_gone);
				}
				return self.finish_attach_rollback(Some((record, "compartment-failed", error)), _guard);
			}
			self.settle_gone_locked(&gone);
			let launcher = job.as_ref().and_then(|_| self.platform.launcher());
			// Watched from now on: an owner that exited meanwhile is seen at the watch's next look.
			let end_with_owner = owner.is_some();
			if let Some(owner) = owner {
				self.owners.lock().unwrap_or_else(|e| e.into_inner()).insert(
					agent.to_string(),
					Watched {
						namespace: record.namespace.clone(),
						sid: record.sid.clone(),
						session: record.session,
						relay,
						owner,
					},
				);
			}
			Response::Attached {
				ok: true,
				compartment,
				session_id: record.session,
				job: job.map(|job| job.name),
				launcher,
				end_with_owner,
			}
		}
	}

	/// Closes the helper's handle to the job named `name`, its launch detached: its name stays until
	/// its record goes (`remove_locked`), once nothing of the launch runs.
	fn forget_job(&self, name: &str) {
		self.platform.close_job(name);
		self.applied.lock().unwrap_or_else(|e| e.into_inner()).remove(name);
		self.unsure.lock().unwrap_or_else(|e| e.into_inner()).remove(name);
	}

	/// The live launches of the Chopin of `app_id` that have a job. Caller must hold `self.lock`.
	fn pool_members_locked(&self, app_id: &str) -> Vec<Record> {
		self.store
			.records()
			.into_iter()
			.filter(|r| r.app_id == app_id && r.attached && !r.deleting && r.job.is_some())
			.collect()
	}

	/// Sets each job of the Chopin of `app_id` to the limits its pool gives it now, `joining` (a job
	/// for the account of the given SID, about to be made) among them, using nothing yet: every limit
	/// that falls first, then the new job made, then those that rise, so that together they never
	/// pass the pool on the way: where a limit can't be lowered, no job is made and none rises, and the
	/// next pass tries again. A Chopin the helper was never told the pool of changes no job: each keeps
	/// the limits it has, and one joining is made at its share. The helper keeps every pool it is told,
	/// so one that starts again knows them. Caller must hold `self.lock`.
	fn pool_apply_locked(&self, app_id: &str, joining: Option<(&Job, &str)>) -> Result<(), String> {
		self.pool_pass_locked(app_id, joining, None)
	}

	/// `pool_apply_locked`, for a pool whose launches share one budget heard of too: what Windows said
	/// of the job named in `heard` (`memory_event`). In such a pool the builds that must go for memory
	/// are ended first (`end_for_memory_locked`), before any limit is set.
	fn pool_pass_locked(
		&self,
		app_id: &str,
		joining: Option<(&Job, &str)>,
		heard: Option<(&str, MemoryEvent)>,
	) -> Result<(), String> {
		let host = self.platform.host_processors();
		let Some(pool) = self.pools.lock().unwrap_or_else(|e| e.into_inner()).get(app_id).copied() else {
			if let Some((job, sid)) = joining {
				let limits = Limits::share(job.share, host);
				self.platform.create_job(job, sid, limits)?;
				self.applied.lock().unwrap_or_else(|e| e.into_inner()).insert(job.name.clone(), limits);
			}
			return Ok(());
		};
		let mut members = self.pool_members_locked(app_id);
		// Every limit of this pass comes from one reading of what each job uses, all taken before any
		// limit is set: each limit is min(share, used + its part of the pool's room left), so together
		// they are at most the used plus the room, max(pool, used), for that one reading. Limits worked
		// out from readings taken at different moments could together pass the pool.
		// What each job commits now, where Windows says. In a pool sharing one budget, one it won't say
		// for is taken to commit all its limit lets it, never nothing.
		let raw = |members: &[Record]| -> Vec<Option<u64>> {
			members.iter().map(|r| r.job.as_ref().and_then(|job| self.platform.job_memory(&job.name))).collect()
		};
		let counted = |members: &[Record], raw: &[Option<u64>]| -> Vec<u64> {
			let applied = self.applied.lock().unwrap_or_else(|e| e.into_inner());
			members
				.iter()
				.zip(raw)
				.map(|(r, read)| {
					let limit =
						|| r.job.as_ref().and_then(|job| applied.get(&job.name)).map_or(0, |limits| limits.memory);
					read.unwrap_or_else(|| if pool.shared { limit() } else { 0 })
				})
				.collect()
		};
		let mut read = raw(&members);
		let mut used = counted(&members, &read);
		let cap = u64::from(pool.memory_mib) * MIB;
		// The pool's launches as the shared budget sees them, at one reading, the one joining last.
		let shared_members = |members: &[Record], used: &[u64]| -> Vec<Member> {
			members
				.iter()
				.zip(used)
				.map(|(r, &used)| Member { kind: r.job.as_ref().and_then(|j| j.kind), used, ended: r.ended.is_some() })
				.chain(joining.map(|(job, _)| Member { kind: job.kind, used: 0, ended: false }))
				.collect()
		};
		if pool.shared {
			let whole = |read: &[Option<u64>]| read.iter().all(Option::is_some);
			// One deadline for every wait of this pass: what a pass may hold the helper's lock for.
			let started = Instant::now();
			let wait = if joining.is_some() { JOINING_WAIT } else { ENDED_WAIT };
			// A launch joining is given its share only from a whole reading: it waits for one first, so
			// what decides the builds that go and the room it gets is that reading.
			if joining.is_some() {
				while !whole(&read) && started.elapsed() < wait {
					std::thread::sleep(Duration::from_millis(20));
					read = raw(&members);
				}
				used = counted(&members, &read);
			}
			let member = joining.map(|(job, _)| Member { kind: job.kind, used: 0, ended: false });
			// Builds are ended only from what Windows said each commits, never from what one it wouldn't
			// say for may: that holds back rises and a joining Planner, below, but ends nothing.
			let ended = self.end_for_memory_locked(cap, &mut members, &used, member, heard, whole(&read));
			// A Planner joining is never made with less than its floor while builds ended for memory, in
			// this pass or before, still hold what it needs.
			let planner = joining.is_some_and(|(job, _)| job.kind == Some(Kind::Planner));
			// Short: what the joining Planner would be given is under its floor while builds hold it, live
			// ones (as one whose end couldn't be recorded) or ended ones Windows hasn't confirmed empty.
			let short = |members: &[Record], read: &[Option<u64>], used: &[u64]| {
				let given = shared_limits(cap, &shared_members(members, used)).last().map_or(0, |limit| limit.0);
				let holding = members.iter().zip(read).any(|(r, read)| {
					let build = r.job.as_ref().is_some_and(|job| job.kind == Some(Kind::Build));
					(r.ended.is_some() && *read != Some(0)) || (r.ended.is_none() && build)
				});
				planner && holding && given < planner_floor(cap)
			};
			if !ended.is_empty() || short(&members, &read, &used) {
				// Their memory goes as Windows ends their processes: read again once it has, so this pass
				// gives it to the Planner, not the next. Every limit still comes from one reading, the
				// last, which the Planner's floor is checked against.
				loop {
					read = raw(&members);
					used = counted(&members, &read);
					let gone = ended.iter().all(|&i| read[i] == Some(0));
					if (gone && !short(&members, &read, &used)) || started.elapsed() >= wait {
						break;
					}
					std::thread::sleep(Duration::from_millis(20));
				}
				if short(&members, &read, &used) {
					return Err("This Planner's builds hold the memory it needs, and they haven't gone yet; try again in a moment.".into());
				}
			}
			// Where Windows didn't say what every job commits, no limit moves on a guess: a pass keeps the
			// limits each job has, and a launch joining is refused.
			if !whole(&read) {
				let Some((job, _)) = joining else { return Ok(()) };
				return Err(format!(
					"Windows wouldn't say what this pool's launches use, so {} can't be given its share yet; try again in a moment.",
					job.name
				));
			}
		}
		let jobs: Vec<&Job> = members.iter().filter_map(|r| r.job.as_ref()).collect();
		let new: Vec<Limits> = if pool.shared {
			let mut cpus: Vec<(Option<Kind>, u32)> = jobs.iter().map(|job| (job.kind, job.share.cpus)).collect();
			if let Some((job, _)) = joining {
				cpus.push((job.kind, job.share.cpus));
			}
			shared_limits(cap, &shared_members(&members, &used))
				.into_iter()
				.zip(shared_cpus(host, pool.cpus, &cpus))
				.map(|((memory, notice), cpu)| Limits { memory, cpu, notice })
				.collect()
		} else {
			let mut wanted: Vec<(u64, u64)> =
				jobs.iter().zip(&used).map(|(job, &used)| (u64::from(job.share.memory_mib) * MIB, used)).collect();
			let mut cpus: Vec<u32> = jobs.iter().map(|job| job.share.cpus).collect();
			if let Some((job, _)) = joining {
				wanted.push((u64::from(job.share.memory_mib) * MIB, 0));
				cpus.push(job.share.cpus);
			}
			memory_limits(cap, &wanted)
				.into_iter()
				.zip(cpu_rates(host, pool.cpus, &cpus))
				.map(|(memory, rate)| Limits { memory, cpu: Cpu::Rate(rate), notice: None })
				.collect()
		};
		// From the first limit set until every one is, the jobs are held to no pool the helper can name:
		// a pass cut short may have moved some.
		self.held.lock().unwrap_or_else(|e| e.into_inner()).remove(app_id);
		let mut applied = self.applied.lock().unwrap_or_else(|e| e.into_inner());
		let mut unsure = self.unsure.lock().unwrap_or_else(|e| e.into_inner());
		// A job never set since the helper started was set to its share as it was made or adopted.
		let old: Vec<Limits> =
			jobs.iter().map(|job| applied.get(&job.name).copied().unwrap_or(Limits::share(job.share, host))).collect();
		let mut errors = Vec::new();
		for (step, limits) in [lowered(&old, &new[..jobs.len()]), new[..jobs.len()].to_vec()].iter().enumerate() {
			if step == 1 {
				// A limit still above where it was to fall: the others would pass the pool beside it.
				if !errors.is_empty() {
					return Err(errors.join("; "));
				}
				if let Some((job, sid)) = joining {
					self.platform.create_job(job, sid, new[jobs.len()])?;
					applied.insert(job.name.clone(), new[jobs.len()]);
				}
			}
			for (job, limits) in jobs.iter().zip(limits) {
				if applied.get(&job.name) == Some(limits) && !unsure.contains(&job.name) {
					continue;
				}
				let was = applied.get(&job.name).copied().unwrap_or(Limits::share(job.share, host));
				match self.platform.set_job_limits(&job.name, *limits) {
					Ok(()) => {
						applied.insert(job.name.clone(), *limits);
						unsure.remove(&job.name);
					}
					Err(error) => {
						// Windows may have taken the memory limit and refused the rest: the job may hold
						// either, so the next pass lowers it from the larger before any other rises.
						applied.insert(job.name.clone(), Limits { memory: was.memory.max(limits.memory), ..*limits });
						unsure.insert(job.name.clone());
						errors.push(error);
					}
				}
			}
		}
		if errors.is_empty() {
			self.held.lock().unwrap_or_else(|e| e.into_inner()).insert(app_id.to_string(), pool);
			Ok(())
		} else {
			Err(errors.join("; "))
		}
	}

	/// Ends the builds of a pool sharing one budget of `cap` that must go for memory, from one reading
	/// of what each of `members` uses (`used`): the build `heard` names, where its limit stopped one of
	/// its allocations, or where it passed its notice with no room left in the pool for it to grow; then
	/// those the pool must lose so its Planner has room (`crate::jobs::victims`), largest first. Never
	/// a Planner, nor a launch the connector didn't say was a build. A launch `joining` counts as one of
	/// the pool's, so a Planner that joins a pool whose builds hold its floor has them ended first. Each
	/// is marked ended for memory, in its record, before its job is ended, so its end always says why;
	/// one whose mark can't be written isn't ended here, and the next pass tries again. Unless the
	/// reading was `measured` whole, only a build whose limit stopped an allocation is ended. Answers
	/// which of `members` it ended. Caller must hold `self.lock`.
	fn end_for_memory_locked(
		&self,
		cap: u64,
		members: &mut [Record],
		used: &[u64],
		joining: Option<Member>,
		heard: Option<(&str, MemoryEvent)>,
		measured: bool,
	) -> Vec<usize> {
		let build = |r: &Record| r.ended.is_none() && r.job.as_ref().is_some_and(|j| j.kind == Some(Kind::Build));
		let reading = |members: &[Record]| -> Vec<Member> {
			members
				.iter()
				.zip(used)
				.map(|(r, &used)| Member { kind: r.job.as_ref().and_then(|j| j.kind), used, ended: r.ended.is_some() })
				.chain(joining)
				.collect()
		};
		let mut ending: Vec<usize> = Vec::new();
		if let Some((name, event)) = heard {
			if let Some(i) = members.iter().position(|r| r.job.as_ref().is_some_and(|j| j.name == name)) {
				let full = match event {
					MemoryEvent::Limit => true,
					MemoryEvent::Notice => measured && shared_limits(cap, &reading(members))[i].0 < used[i] + AT_LIMIT,
				};
				if build(&members[i]) && full {
					ending.push(i);
				}
			}
		}
		let mut left = reading(members);
		for &i in &ending {
			left[i].ended = true;
		}
		// The one joining isn't made yet: it uses nothing, so it is never needed to go.
		if measured {
			ending.extend(victims(cap, &left).into_iter().filter(|&i| i < members.len()));
		}
		let mut ended = Vec::new();
		for i in ending {
			let mut record = members[i].clone();
			record.ended = Some(OUT_OF_MEMORY.into());
			record.out_of_memory = true;
			if self.store.update_if_match(&record.agent, &record.namespace, &record) != Ok(true) {
				eprintln!("Couldn't record that {} is ended for memory; it isn't ended yet.", record.agent);
				continue;
			}
			let name = record.job.as_ref().map(|job| job.name.clone()).unwrap_or_default();
			if let Err(error) = self.platform.end_job(&name) {
				// Its record says it ended: the connector ends it too, as for any launch `status` lists.
				eprintln!("Couldn't end {}'s job: {error}", record.agent);
			}
			members[i] = record;
			ended.push(i);
		}
		ended
	}

	/// What Windows said of the memory of the job named `job` (`crate::jobs::MemoryEvent`): where its
	/// launch's pool shares one budget, a pass at once (`pool_pass_locked`), which ends it if it is a
	/// build that must go, and the builds its Planner needs the room of. Of any other job, nothing.
	pub fn memory_event(&self, job: &str, event: MemoryEvent) {
		let _guard = self.lock();
		let Some(app) = self
			.store
			.records()
			.into_iter()
			.find(|r| r.attached && !r.deleting && r.job.as_ref().is_some_and(|j| j.name == job))
			.map(|r| r.app_id)
		else {
			return;
		};
		if !self.pools.lock().unwrap_or_else(|e| e.into_inner()).get(&app).is_some_and(|pool| pool.shared) {
			return;
		}
		if let Err(error) = self.pool_pass_locked(&app, None, Some((job, event))) {
			eprintln!("Couldn't hold {app}'s launches to its limits: {error}");
		}
	}

	fn finish_attach_rollback(
		&self,
		rollback: Option<(Record, &'static str, String)>,
		guard: std::sync::MutexGuard<'_, ()>,
	) -> Response {
		drop(guard);
		let Some((record, code, error)) = rollback else {
			return Response::refused("compartment-failed", "Attach failed.");
		};
		if let Some(job) = &record.job {
			self.forget_job(&job.name);
		}
		let _ = self.delete_and_complete(&record);
		Response::refused(code, error)
	}

	/// Makes the account a member of its Planner's group, which must be one the helper made for this
	/// owner, or not exist yet. Membership enters a token only at sign-in, so it comes before start.
	fn join(&self, caller: &str, agent: &str, app_id: &str, group: &str) -> Response {
		if !planner_group(group, app_id) {
			return Response::refused("not-chopin", "That isn't one of this Chopin's Planner groups.");
		}
		let _guard = self.lock();
		let Some(marker) = self.platform.marker(caller, agent).filter(|m| m.registration_id == app_id) else {
			return Response::refused(
				"not-yours",
				format!("Windows made no account {agent} for this Chopin of yours."),
			);
		};
		let Some(member) = marker.sid.filter(|s| !s.is_empty()) else {
			return Response::refused("not-yours", format!("Windows recorded no SID for {agent}."));
		};
		let known = self.store.groups().into_iter().find(|g| g.name == group);
		let mut recorded = match known {
			Some(found) if found.owner == caller => found,
			Some(_) => return Response::refused("not-yours", format!("{group} is another person's.")),
			None if self.platform.group_sid(group).is_some() => {
				return Response::refused("not-chopin", format!("{group} exists, and the helper didn't make it."));
			}
			None => {
				let fresh =
					Group { name: group.into(), owner: caller.into(), members: Vec::new(), leaving: Vec::new() };
				if let Err(error) = self.store.save_group(&fresh) {
					return Response::refused("group-failed", error);
				}
				if let Err(error) = self.platform.create_group(group) {
					self.store.remove_group(group);
					return Response::refused("group-failed", error);
				}
				fresh
			}
		};
		let Some(sid) = self.platform.group_sid(group) else {
			return Response::refused("group-failed", format!("{group} has no SID."));
		};
		if !recorded.members.iter().any(|(_, sid)| *sid == member) {
			// Windows may give a deleted account's name to a new account: a member of this name with
			// another SID was the deleted one, and comes out.
			let (stale, staying): (Vec<_>, Vec<_>) = recorded.members.into_iter().partition(|(name, _)| name == agent);
			recorded.members = staying;
			for (name, sid) in stale {
				if self.platform.remove_member(group, &sid).is_err() {
					recorded.leaving.push((name, sid));
				}
			}
			// A member again: a removal still pending from before would take it out.
			let pending = recorded.leaving.len();
			recorded.leaving.retain(|(_, sid)| *sid != member);
			let was_leaving = recorded.leaving.len() != pending;
			recorded.members.push((agent.into(), member.clone()));
			if let Err(error) = self.store.save_group(&recorded) {
				return Response::refused("group-failed", error);
			}
			if let Err(error) = self.platform.add_member(group, &member) {
				recorded.members.retain(|(_, sid)| *sid != member);
				if was_leaving {
					recorded.leaving.push((agent.into(), member));
				}
				let _ = self.store.save_group(&recorded);
				return Response::refused("group-failed", error);
			}
		}
		Response::Joined { ok: true, sid }
	}

	/// Takes the members `gone` picks, by name and SID, out of every group the helper made them
	/// members of. One Windows wouldn't take out stays recorded as leaving, for `retry_leaving_locked`.
	fn leave_locked(&self, gone: impl Fn(&str, &str) -> bool) {
		self.retry_leaving_locked();
		for mut group in self.store.groups().into_iter().filter(|g| g.members.iter().any(|(name, sid)| gone(name, sid)))
		{
			let (going, staying): (Vec<_>, Vec<_>) = group.members.into_iter().partition(|(name, sid)| gone(name, sid));
			group.members = staying;
			for (name, sid) in going {
				if self.platform.remove_member(&group.name, &sid).is_err() {
					group.leaving.push((name, sid));
				}
			}
			let _ = self.store.save_group(&group);
		}
	}

	/// Tries again to take out of their groups the members Windows wouldn't take out before.
	fn retry_leaving_locked(&self) {
		for mut group in self.store.groups().into_iter().filter(|g| !g.leaving.is_empty()) {
			let before = group.leaving.len();
			group.leaving.retain(|(_, sid)| self.platform.remove_member(&group.name, sid).is_err());
			if group.leaving.len() != before {
				let _ = self.store.save_group(&group);
			}
		}
	}

	/// Persists `deleting = true, attached = false` first (so a crash never resurrects an unmapped
	/// launch as live), removes the account's SID from any Planner group, resets the session
	/// compartment unless reused by another non-deleting record, stops its relay, removes its
	/// endpoint deny ACEs, and deletes its namespace. Never drops the record until both endpoint undo
	/// and namespace deletion succeeded.
	pub fn detach(&self, record: &Record) -> Result<(), String> {
		let (snap, need_ns, reset_err, endpoint_err) = {
			let _guard = self.lock();
			let Some(mut current) =
				self.store.records().into_iter().find(|r| r.agent == record.agent && r.namespace == record.namespace)
			else {
				return Ok(());
			};
			match &current.sid {
				Some(sid) => self.leave_locked(|_, member| member == sid),
				None => self.leave_locked(|name, _| name == current.agent),
			}
			// Mark deleting & not attached BEFORE touching the session mapping so a crash between
			// resetting the mapping and saving can never let `recover` or `Same` treat it as live.
			if !current.deleting || current.attached {
				current.deleting = true;
				current.attached = false;
				if current.sid.is_none() {
					current.endpoints_undone = true;
				}
				self.store.update_if_match(&current.agent, &current.namespace, &current)?;
			}
			// The session was stopped before it was detached; its job goes once anything left of it does.
			if let Some(job) = &current.job {
				self.forget_job(&job.name);
			}

			let mut reset_err: Option<String> = None;
			if !current.namespace_deleted {
				// The mapping outlives the session, and Windows won't delete the namespace while it
				// stands, so it is undone even for a session that has ended; but only when Windows
				// still maps that session to this launch's own compartment (so a reused session id
				// keeps its new launch's compartment).
				if self.should_reset_session_locked(&current) {
					if let Err(err) = self.platform.set_session_compartment(current.session, 1) {
						if self.platform.sessions_of(&current.agent, current.sid.as_deref()).contains(&current.session)
						{
							reset_err = Some(err);
						}
					}
				}
				if let Some(compartment) = current.compartment {
					self.platform.stop_relay(compartment);
				}
			}

			let mut endpoint_err: Option<String> = None;
			if reset_err.is_none() && !current.endpoints_undone {
				let records = self.store.records();
				let live = self.live_agents_locked(&records);
				let gone = pending_gone(&records, &live);
				match self.platform.enforce_endpoints(&live, &gone) {
					Ok(()) => {
						self.settle_gone_locked(&gone);
						if !live.iter().any(|a| current.sid.as_deref().is_some_and(|s| a.sid.eq_ignore_ascii_case(s))) {
							current.endpoints_undone = true;
						}
					}
					Err(err) => endpoint_err = Some(err),
				}
			}

			if reset_err.is_none() && self.finished_locked(&current, None) {
				self.remove_locked(&current);
				return Ok(());
			}
			let need_ns = reset_err.is_none() && !current.namespace_deleted;
			(current, need_ns, reset_err, endpoint_err)
		};

		let mut ns_err: Option<String> = None;
		if need_ns {
			if let Err(err) = self.delete_and_complete(&snap) {
				ns_err = Some(err);
			}
		}

		if let Some(err) = reset_err.or(endpoint_err).or(ns_err) {
			return Err(err);
		}
		Ok(())
	}

	/// Periodic watcher pass: re-reads state under `self.lock`, enforces all endpoints for live and
	/// pending-undo launches, and settles any completed endpoint undos.
	pub fn watch_tick(&self) {
		let _guard = self.lock();
		let records = self.store.records();
		let live = self.live_agents_locked(&records);
		let gone = pending_gone(&records, &live);
		if live.is_empty() && gone.is_empty() {
			return;
		}
		if self.platform.enforce_endpoints(&live, &gone).is_ok() {
			self.settle_gone_locked(&gone);
		}
	}

	/// Fast UI watcher pass for newly started interactive-session processes, synchronized under
	/// `self.lock`.
	pub fn watch_ui_tick(&self, processes: &[(u32, u32)]) {
		if processes.is_empty() {
			return;
		}
		let _guard = self.lock();
		let records = self.store.records();
		let live = self.live_agents_locked(&records);
		let gone = pending_gone(&records, &live);
		if live.is_empty() && gone.is_empty() {
			return;
		}
		self.platform.enforce_ui(&live, &gone, processes);
	}

	/// Job watcher pass, a quarter second apart: every process of each live launch's account joins its
	/// launch's job, or ends where it can't (`crate::jobs::sweep`); every process of an ending launch's
	/// account ends, and its record, with nothing else left to undo, goes once none is left.
	///
	/// A pass reads the records first, and lists the machine's processes after: an ending launch is
	/// judged only from a list taken once it was ending, so nothing its stop left, nor started since, is
	/// missed. With no launch to look after, it lists nothing. The list is taken, and the sweep works
	/// through it, outside `self.lock`, which holds only the moments the records are read and one is
	/// removed: requests on the pipe, and the watchers that deny the endpoints again, never wait on a
	/// sweep. A pass whose list Windows refuses decides nothing; one whose list holds a process without
	/// its user (it ended as it was listed) forgets no launch; the next pass looks again.
	pub fn job_tick(&self) {
		let targets: Vec<JobTarget> = {
			let _guard = self.lock();
			self.store
				.records()
				.iter()
				.filter(|r| r.attached || r.deleting)
				.filter_map(|r| {
					// One that ended with its owner has no job, maybe, but its account's processes end all the same.
					let job = match &r.job {
						Some(job) => job.name.clone(),
						None if r.end_with_owner && r.deleting => String::new(),
						None => return None,
					};
					Some(JobTarget { job, sid: r.sid.clone()?, session: r.session, ending: r.deleting })
				})
				.collect()
		};
		if targets.is_empty() {
			return;
		}
		let Some(processes) = self.platform.processes() else { return };
		// The ending launches nothing of whose accounts may run, decided before the sweep ends anything:
		// a process listed that ended since, by the sweep or of itself, may have started another first,
		// which only the next pass's list holds.
		let idle: Vec<String> = targets
			.iter()
			.filter(|t| t.ending && processes.whole && !self.platform.agent_runs(&t.sid, &processes.listed))
			.map(|t| t.sid.clone())
			.collect();
		self.platform.sweep_jobs(&targets, &processes.listed);
		let _guard = self.lock();
		for record in self.store.records().iter().filter(|r| r.deleting && (r.job.is_some() || r.end_with_owner)) {
			if self.finished_locked(record, Some(&idle)) {
				self.remove_locked(record);
			}
		}
	}

	/// Pool watcher pass, a second apart: each Chopin's launches' limits again, from what each uses
	/// now (`crate::jobs::memory_limits`), where the helper was told its pool.
	pub fn pool_tick(&self) {
		let _guard = self.lock();
		let pools = self.pools.lock().unwrap_or_else(|e| e.into_inner()).clone();
		let apps: std::collections::BTreeSet<String> = self
			.store
			.records()
			.into_iter()
			.filter(|r| r.attached && !r.deleting && r.job.is_some() && pools.contains_key(&r.app_id))
			.map(|r| r.app_id)
			.collect();
		for app in apps {
			if let Err(error) = self.pool_apply_locked(&app, None) {
				eprintln!("Couldn't hold {app}'s launches to its limits: {error}");
			}
		}
	}

	/// Service-restart watcher pass: re-reads state under `self.lock`, enforces `service`'s ports
	/// for live and pending-undo launches, and returns the enforced port names plus the live launches
	/// to inspect for connections made during the restart window.
	pub fn enforce_service_for_restart(&self, service: &str) -> Result<(Vec<String>, Vec<LiveTarget>), String> {
		let _guard = self.lock();
		let records = self.store.records();
		let live = self.live_agents_locked(&records);
		let gone = pending_gone(&records, &live);
		let targets: Vec<LiveTarget> = records
			.iter()
			.filter(|r| !r.deleting && r.attached && r.compartment.is_some())
			.filter_map(|r| {
				Some(LiveTarget {
					agent: r.agent.clone(),
					namespace: r.namespace.clone(),
					sid: r.sid.clone()?,
					session: r.session,
				})
			})
			.collect();
		if live.is_empty() && gone.is_empty() {
			return Ok((Vec::new(), Vec::new()));
		}
		let ports = self.platform.enforce_service(service, &live, &gone)?;
		Ok((ports, targets))
	}

	/// Ends `record`'s still-live launch over its secret (`reason`), and notes it in `unrecorded` unless
	/// the store shows it ended or no longer live: a record the store doesn't read back is no proof its
	/// session went.
	fn end_over_secret(&self, record: &Record, sid: &str, reason: &str, unrecorded: &mut Vec<String>) {
		if self.mark_ended(&record.agent, &record.namespace, sid, reason) {
			return;
		}
		let _guard = self.lock();
		let shown = self
			.store
			.records()
			.into_iter()
			.find(|r| r.agent == record.agent && r.namespace == record.namespace)
			.is_some_and(|r| r.ended.is_some() || r.deleting || !r.attached);
		if !shown {
			unrecorded.push(record.agent.clone());
		}
	}

	/// Writes `record` again under `self.lock`, as it is in the store now, which moves a secret an
	/// earlier helper kept in the record itself into the volatile key. True once the store says it no
	/// longer holds the secret on disk.
	fn move_secret_off_disk(&self, record: &Record) -> bool {
		let _guard = self.lock();
		let find =
			|| self.store.records().into_iter().find(|r| r.agent == record.agent && r.namespace == record.namespace);
		let Some(now) = find() else { return false };
		matches!(self.store.update_if_match(&now.agent, &now.namespace, &now), Ok(true))
			&& find().is_some_and(|after| !after.secret_on_disk && after.secret == record.secret)
	}

	/// Records `reason` on a still-live launch under `self.lock`, never resurrecting a deleted record
	/// and never overwriting a deleting or newer launch.
	pub fn mark_ended(&self, agent: &str, namespace: &str, sid: &str, reason: &str) -> bool {
		let _guard = self.lock();
		let Some(mut record) = self.store.records().into_iter().find(|r| {
			r.agent == agent && r.namespace == namespace && !r.deleting && r.attached && r.sid.as_deref() == Some(sid)
		}) else {
			return false;
		};
		if record.ended.is_some() {
			return false;
		}
		record.ended = Some(reason.into());
		self.store.update_if_match(&record.agent, &record.namespace, &record).unwrap_or(false)
	}

	/// Detaches every session of `owner`'s that is gone (or pending undo); answers their accounts.
	pub fn sweep(&self, owner: &str) -> Vec<String> {
		let records = {
			let _guard = self.lock();
			self.retry_leaving_locked();
			for group in self.store.groups().into_iter().filter(|g| g.owner == owner) {
				for (agent, sid) in &group.members {
					// Gone, or its name now another account's: Windows may give a deleted account's name
					// to a new one.
					let now = self.platform.marker(owner, agent).and_then(|marker| marker.sid);
					if now.as_ref() != Some(sid) {
						self.leave_locked(|name, member| name == agent && member == sid);
					}
				}
			}
			self.store.records().into_iter().filter(|r| r.owner == owner).collect::<Vec<_>>()
		};
		let mut removed = Vec::new();
		for record in records {
			let marker = self.platform.marker(owner, &record.agent);
			let sessions = self.platform.sessions_of(&record.agent, record.sid.as_deref());
			if !swept(&record, marker.as_ref(), &sessions) {
				continue;
			}
			// One that ends with its owner: no session of its account doesn't show nothing of it runs (a process may run
			// outside it), so it ends as for its owner's exit, its isolation lifted only once its account runs nothing.
			if record.end_with_owner && !record.deleting {
				let fresh = self.ending_of(&record, false);
				self.ending
					.lock()
					.unwrap_or_else(|e| e.into_inner())
					.entry((record.agent.clone(), record.namespace.clone()))
					.or_insert(fresh);
				continue;
			}
			if self.detach(&record).is_ok() {
				removed.push(record.agent);
			}
		}
		removed
	}

	/// Marks the owner watch's thread `which` (0 the waits, 1 the ends) running or not: one bit each, set and cleared
	/// atomically, so neither thread's update can undo the other's.
	pub fn set_owner_thread(&self, which: u8, running: bool) {
		let bit = 1u8 << which;
		if running {
			self.owner_watch.fetch_or(bit, std::sync::atomic::Ordering::SeqCst);
		} else {
			self.owner_watch.fetch_and(!bit, std::sync::atomic::Ordering::SeqCst);
		}
	}

	/// Whether both of the owner watch's threads run.
	fn owner_watching(&self) -> bool {
		self.owner_watch.load(std::sync::atomic::Ordering::SeqCst) == 0b11
	}

	/// What the owner watch waits on: for each launch attached with `endWithOwner`, its agent and attachment.
	pub fn watched_owners(&self) -> Vec<(String, Watched)> {
		self.owners.lock().unwrap_or_else(|e| e.into_inner()).iter().map(|(a, w)| (a.clone(), w.clone())).collect()
	}

	/// The process `owner`, which attached `agent`'s launch with `endWithOwner`, has exited: that launch, and no other
	/// attached under the same name since, is handed from the watch to the end (`end_pending`) in one step. Its relay,
	/// the one it was attached with and no other, stops at once, whatever the store can be read for or the end of
	/// another launch is waiting on, and its account is kept from being attached again at once, where that can be
	/// written (its end's pass tries again where it can't).
	pub fn owner_ended(&self, agent: &str, owner: &Arc<dyn Owner>) {
		let watched = {
			let mut owners = self.owners.lock().unwrap_or_else(|e| e.into_inner());
			let Some(watched) = owners.get(agent).filter(|w| Arc::ptr_eq(&w.owner, owner)).cloned() else { return };
			self.ending.lock().unwrap_or_else(|e| e.into_inner()).insert(
				(agent.to_string(), watched.namespace.clone()),
				Ending {
					sid: watched.sid.clone(),
					session: watched.session,
					relay: Some(watched.relay),
					owner_gone: true,
				},
			);
			owners.remove(agent);
			watched
		};
		let (compartment, number) = watched.relay;
		self.platform.stop_relay_started(compartment, number);
		if let Some(sid) = &watched.sid {
			if let Err(error) = self.store.keep_owner_ended(sid) {
				eprintln!("Couldn't yet keep {agent} from being attached again: {error}");
			}
		}
	}

	/// The end of `record`, as `owner_gone` says, with the relay it was attached with where it's still watched.
	fn ending_of(&self, record: &Record, owner_gone: bool) -> Ending {
		let relay = self
			.owners
			.lock()
			.unwrap_or_else(|e| e.into_inner())
			.get(&record.agent)
			.filter(|w| w.namespace == record.namespace)
			.map(|w| w.relay);
		Ending { sid: record.sid.clone(), session: record.session, relay, owner_gone }
	}

	/// Lets go of the end of `key`, taken as far as `ending` said: only if it still says so. An owner exit that came
	/// meanwhile leaves it, for the next pass to record that the account ended with its owner.
	fn ended(&self, key: &(String, String), ending: &Ending) {
		let mut pending = self.ending.lock().unwrap_or_else(|e| e.into_inner());
		if pending.get(key).is_some_and(|now| now.owner_gone == ending.owner_gone) {
			pending.remove(key);
		}
		drop(pending);
		self.forget_owner_once_ending(&key.0, &key.1);
	}

	/// Drops `agent`'s watch once its record of `namespace` is seen detaching: never on a read that doesn't show it.
	fn forget_owner_once_ending(&self, agent: &str, namespace: &str) {
		let ending = {
			let _guard = self.lock();
			self.store.records().iter().any(|r| r.agent == agent && r.namespace == namespace && r.deleting)
		};
		let mut owners = self.owners.lock().unwrap_or_else(|e| e.into_inner());
		if ending && owners.get(agent).is_some_and(|w| w.namespace == namespace) {
			owners.remove(agent);
		}
	}

	/// One pass over the launches on their way to their end: each that its account no longer runs anything of is
	/// detached and let go of; each other stays isolated for the next pass. One stubborn account holds up the others
	/// for `OWNER_STOP_WAIT` at most.
	pub fn end_pending(&self) {
		let pending: Vec<((String, String), Ending)> =
			self.ending.lock().unwrap_or_else(|e| e.into_inner()).iter().map(|(k, e)| (k.clone(), e.clone())).collect();
		for (key, _) in pending {
			// Each end taken as it is now, under the one lock every end is taken under: one a detach finished, or that
			// an owner exit changed, since the list was read is never acted on as it was.
			let _finishing = self.finishing.lock().unwrap_or_else(|e| e.into_inner());
			let Some(ending) = self.ending.lock().unwrap_or_else(|e| e.into_inner()).get(&key).cloned() else {
				continue;
			};
			if self.finish_ending(&key.0, &key.1, &ending) {
				self.ended(&key, &ending);
			}
		}
	}

	/// Takes the launch of `agent` with `namespace` as far as it goes toward its end, in this order, each step done
	/// before the next: the relay it was attached with stopped, before anything is read; its account kept from being
	/// attached again, where it ends for its owner's exit; every process of its account ended, wherever it runs, its job
	/// or none, until a whole list of the machine's processes holds none, one the helper can't end included; then its
	/// session detached, which lifts its isolation. Answers whether it got there. A record the store doesn't show is
	/// done with only once the store says it isn't there, and its account runs nothing.
	fn finish_ending(&self, agent: &str, namespace: &str, ending: &Ending) -> bool {
		if let Some((compartment, number)) = ending.relay {
			self.platform.stop_relay_started(compartment, number);
		}
		let record = {
			let _guard = self.lock();
			self.store.records().into_iter().find(|r| r.agent == agent && r.namespace == namespace)
		};
		let Some(sid) = record.as_ref().and_then(|r| r.sid.clone()).or_else(|| ending.sid.clone()) else {
			// No account to look at: only a record gone is done with.
			return record.is_none() && self.store.has_record(agent, namespace) == Ok(false);
		};
		let keep_ended = || {
			!ending.owner_gone
				|| self
					.store
					.keep_owner_ended(&sid)
					.map_err(|error| eprintln!("Couldn't keep {agent} from being attached again: {error}"))
					.is_ok()
		};
		match &record {
			// Detaching already: past its isolation the one way that waits for its account (this one).
			Some(record) if record.deleting => return keep_ended(),
			Some(_) => {}
			None if self.store.has_record(agent, namespace) != Ok(false) => return false,
			None => {
				// Its account attached again since, under another record: what runs as it now is that launch's.
				let again = {
					let _guard = self.lock();
					self.store
						.records()
						.iter()
						.any(|r| r.sid.as_deref().is_some_and(|other| other.eq_ignore_ascii_case(&sid)))
				};
				if again {
					return keep_ended();
				}
			}
		}
		if !keep_ended() {
			return false;
		}
		if !self.stop_account(&sid, ending.session) {
			eprintln!("Some of {sid}'s processes still run, so {agent} stays isolated.");
			return false;
		}
		let Some(record) = record else { return true };
		match self.detach(&record) {
			Ok(()) => true,
			Err(error) => {
				eprintln!("Couldn't detach {agent}, its account run down: {error}");
				let _guard = self.lock();
				self.store.records().iter().any(|r| r.agent == agent && r.namespace == namespace && r.deleting)
			}
		}
	}

	/// Ends every process of the account `sid`, until a whole list of the machine's processes holds none of its
	/// processes at all, one the helper can't end included, or `OWNER_STOP_WAIT` has passed; answers whether none is
	/// left.
	fn stop_account(&self, sid: &str, session: u32) -> bool {
		let target = [JobTarget { job: String::new(), sid: sid.into(), session, ending: true }];
		let deadline = Instant::now() + OWNER_STOP_WAIT;
		loop {
			if let Some(processes) = self.platform.processes() {
				if processes.whole && !processes.listed.iter().any(|(_, user)| user.eq_ignore_ascii_case(sid)) {
					return true;
				}
				self.platform.sweep_jobs(&target, &processes.listed);
			}
			if Instant::now() >= deadline {
				return false;
			}
			std::thread::sleep(Duration::from_millis(10));
		}
	}

	/// As the service starts: relays again for every live attached session, and detaches every other
	/// one (including mid-attach crash records and pending deleting records). A live session whose
	/// record has no secret, a value that lasts one boot (the registry keeps it in a volatile key), or
	/// one it can't read, gets no relay and keeps its isolation: it is ended, for its connector to stop
	/// it, and detached once its session is gone, as a detach of a session still running would lift
	/// its isolation. Every such end is written to the store before the helper serves: one it can't
	/// write fails the start, the sessions isolated, for the service manager to start it again.
	pub fn recover(&self) -> Result<(), String> {
		let mut unrecorded = Vec::new();
		let records = {
			let _guard = self.lock();
			self.store.records()
		};
		for record in records {
			// Every launch that was to end with its owner ends now, as for its owner's exit: which process that was, and
			// whether it exited, is no longer known. Until it has, it stays isolated, with no relay; one detaching
			// already goes on detaching, its account kept from being attached again all the same.
			if record.end_with_owner {
				let ending = self.ending_of(&record, true);
				self.ending
					.lock()
					.unwrap_or_else(|e| e.into_inner())
					.insert((record.agent.clone(), record.namespace.clone()), ending);
				if !record.deleting {
					continue;
				}
			}
			let marker = self.platform.marker(&record.owner, &record.agent);
			let sessions = self.platform.sessions_of(&record.agent, record.sid.as_deref());
			let live = !swept(&record, marker.as_ref(), &sessions);
			match record.compartment {
				Some(compartment) if live && record.owner == self.owner && record.sid.is_some() => {
					// Its job outlived the helper with its processes, keeping its limits until the helper
					// is told its pool again, or is made again at its share for the sweep to fill; never
					// a process ended for it. The limits it holds now are what the pool's next change
					// starts from, so no limit rises before the others fall. Held whatever becomes of its
					// relay below, for as long as its session runs.
					let adopted = match (&record.job, &record.sid) {
						(Some(job), Some(sid)) => {
							let limits = Limits::share(job.share, self.platform.host_processors());
							self.platform.adopt_job(job, sid, limits).map(|now| {
								self.applied.lock().unwrap_or_else(|e| e.into_inner()).insert(job.name.clone(), now);
							})
						}
						_ => Ok(()),
					};
					let sid = record.sid.clone().unwrap_or_default();
					// No secret this boot, one it can't read, or a launch already ended over its secret:
					// no relay, its isolation and job kept, ended for its connector to stop it.
					if record.secret.is_empty() || ended_over_secret(&record) {
						self.end_over_secret(&record, &sid, SECRET_GONE, &mut unrecorded);
						continue;
					}
					// An earlier helper's secret, on disk: moved into the volatile key before any relay,
					// or the launch is ended, which its status says.
					if record.secret_on_disk && !self.move_secret_off_disk(&record) {
						self.end_over_secret(&record, &sid, SECRET_ON_DISK, &mut unrecorded);
						continue;
					}
					if adopted.is_err()
						|| self
							.platform
							.start_relay(compartment, record.proxy_port, &record.secret, &record.owner)
							.is_err()
					{
						let _ = self.detach(&record);
					}
				}
				_ => {
					let _ = self.detach(&record);
				}
			}
		}
		// Every launch marked to end with its owner, once over, before the helper serves; the watch's ender goes on.
		self.end_pending();
		let _guard = self.lock();
		self.retry_leaving_locked();
		// A service that restarted while the helper didn't run made its ports again without them.
		let records = self.store.records();
		let live = self.live_agents_locked(&records);
		let gone = pending_gone(&records, &live);
		if (!live.is_empty() || !gone.is_empty()) && self.platform.enforce_endpoints(&live, &gone).is_ok() {
			self.settle_gone_locked(&gone);
		}
		if unrecorded.is_empty() {
			Ok(())
		} else {
			Err(format!(
				"The helper couldn't record that it ended {}, so it stops, those sessions isolated with no relay, and starts again to try again.",
				unrecorded.join(", ")
			))
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::collections::BTreeMap;
	use std::sync::{Arc, Mutex as StdMutex};

	const OWNER: &str = "S-1-5-21-1-2-3-1001";
	const APP: &str = "chopin-0a1b2c3d";
	const SECRET: &str = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO_-";
	const GROUP: &str = "chopin-0a1b2c3d-00112233445566ff";

	/// A job's limits as the fake says them: its memory, in MiB; its CPU rate, or weight; and the
	/// commit, in MiB, the helper hears of, where it asked to.
	fn said(limits: Limits) -> String {
		let cpu = match limits.cpu {
			Cpu::Rate(rate) => rate.to_string(),
			Cpu::Weight(weight) => format!("weight {weight}"),
		};
		let notice = limits.notice.map(|at| format!(" notice {}", at / MIB)).unwrap_or_default();
		format!("{} MiB {cpu}{notice}", limits.memory / MIB)
	}

	#[derive(Default)]
	struct FakeState {
		markers: BTreeMap<String, Marker>,
		sessions: BTreeMap<String, Vec<u32>>,
		port_owner: Option<String>,
		calls: Vec<String>,
		compartments: u32,
		mapped: BTreeMap<u32, u32>,
		/// Each compartment's relay, by the number its start answered; and how many were started.
		relays: BTreeMap<u32, u64>,
		relays_started: u64,
		fail_relay: bool,
		fail_reset_mapping: bool,
		slow_delete: bool,
		fail_delete: bool,
		groups: BTreeMap<String, String>,
		endpoints: Vec<String>,
		fail_endpoints: bool,
		fail_endpoints_once: bool,
		refuse_removal: bool,
		jobs: usize,
		job_memory: BTreeMap<String, u64>,
		fail_job: bool,
		/// The processes that run, by id and account.
		running: Vec<(u32, String)>,
		/// Windows won't list the machine's processes.
		unlisted: bool,
		/// The limits jobs that outlived a helper hold, by name.
		kept: BTreeMap<String, Limits>,
		/// What a sweep waits at, once it has begun, as a long one would.
		gate: Option<Arc<std::sync::Barrier>>,
		/// What letting go of a job meets, once, before it takes the while given, as a slow one would.
		releasing: Option<(Arc<std::sync::Barrier>, Duration)>,
		/// A sweep of an ending launch ends what of its account runs, as Windows' does.
		ends: bool,
		/// Once listed, the process of the first id ends of itself, having started the second.
		forks: Option<(u32, (u32, String))>,
		/// What happens once the list is taken, before anything else of the pass.
		on_list: Option<Box<dyn FnOnce() + Send>>,
		/// What happens while `remove_leftovers` is running outside `Helper::lock`.
		on_remove_leftovers: Option<Box<dyn FnOnce() + Send>>,
		/// The processes the helper can't end.
		protected: Vec<u32>,
		/// The list holds a process without its user.
		torn: bool,
		/// Windows refuses to change a job's limits.
		refuse_hold: bool,
		/// Windows refuses to end a job.
		refuse_end: bool,
		/// Windows takes the memory limit of the job of this name, once, and refuses the rest.
		partly_holds: Option<String>,
		/// Windows won't say what the job of this name commits: for this many reads, where any.
		unread: Option<String>,
		unread_reads: u32,
		/// Windows won't say what a job commits once the helper has ended it.
		unread_once_ended: bool,
		/// What Windows says making a namespace, where it refuses.
		refuse_namespace: Option<String>,
		/// What Windows says deleting a namespace at once, where it refuses.
		refuse_namespace_delete: Option<String>,
		/// What Windows says removing what a launch's account left, where it refuses.
		refuse_leftovers: Option<String>,
		/// Each agent-desktop lock folder made or removed, by SID: "make SID", "remove SID".
		locks: Vec<String>,
		/// What making a lock folder answers, where it can't be made.
		refuse_lock: Option<String>,
		/// What removing a lock folder answers, where it can't be removed.
		refuse_lock_remove: Option<String>,
		/// The live SIDs each lock folder sweep was given.
		lock_sweeps: Vec<Vec<String>>,
	}

	#[derive(Default)]
	struct Fake(StdMutex<FakeState>);

	impl Fake {
		fn lock(&self) -> std::sync::MutexGuard<'_, FakeState> {
			self.0.lock().unwrap()
		}
	}

	impl Platform for &Fake {
		fn marker(&self, owner: &str, agent: &str) -> Option<Marker> {
			if owner == OWNER {
				self.lock().markers.get(agent).cloned()
			} else {
				None
			}
		}
		fn sessions_of(&self, agent: &str, _sid: Option<&str>) -> Vec<u32> {
			self.lock().sessions.get(agent).cloned().unwrap_or_default()
		}
		fn listener_owner(&self, _port: u16) -> Option<String> {
			self.lock().port_owner.clone()
		}
		fn new_namespace_id(&self) -> String {
			format!("ns-{}", self.lock().calls.len())
		}
		fn create_compartment(&self, id: &str) -> Result<u32, String> {
			let mut s = self.lock();
			if let Some(error) = s.refuse_namespace.clone() {
				s.calls.push(format!("create {id} refused"));
				return Err(error);
			}
			s.compartments += 1;
			let c = 1 + s.compartments;
			s.calls.push(format!("create {id} -> {c}"));
			Ok(c)
		}
		fn delete_compartment(&self, record: &Record) -> Result<Deleted, String> {
			let mut s = self.lock();
			s.calls.push(format!("delete {}", record.namespace));
			if s.fail_delete {
				return Err("timed out deleting namespace".into());
			}
			Ok(if s.slow_delete { Deleted::Later } else { Deleted::Now })
		}
		fn make_agent_lock(&self, sid: &str) -> Result<(), String> {
			let mut s = self.lock();
			s.locks.push(format!("make {sid}"));
			s.refuse_lock.clone().map_or(Ok(()), Err)
		}
		fn remove_agent_lock(&self, sid: &str) -> Result<(), String> {
			let mut s = self.lock();
			s.locks.push(format!("remove {sid}"));
			s.refuse_lock_remove.clone().map_or(Ok(()), Err)
		}
		fn sweep_agent_locks(&self, live: &[String]) -> Result<Vec<String>, String> {
			self.lock().lock_sweeps.push(live.to_vec());
			Ok(Vec::new())
		}
		fn remove_leftovers(&self, sid: &str, agent: &str) -> Result<(), String> {
			let (refused, hook) = {
				let mut s = self.lock();
				s.calls.push(format!("leftovers of {sid} ({agent})"));
				(s.refuse_leftovers.clone(), s.on_remove_leftovers.take())
			};
			if let Some(hook) = hook {
				hook();
			}
			match refused {
				Some(error) => Err(error),
				None => Ok(()),
			}
		}
		fn delete_namespace(&self, id: &str) -> Result<(), String> {
			let mut s = self.lock();
			s.calls.push(format!("delete {id} at once"));
			match s.refuse_namespace_delete.clone() {
				Some(error) => Err(error),
				None => Ok(()),
			}
		}
		fn set_session_compartment(&self, session: u32, compartment: u32) -> Result<(), String> {
			let mut s = self.lock();
			s.calls.push(format!("map {session} -> {compartment}"));
			if compartment == 1 && s.fail_reset_mapping {
				return Err("session busy".into());
			}
			s.mapped.insert(session, compartment);
			Ok(())
		}
		fn session_compartment(&self, session: u32) -> Option<u32> {
			self.lock().mapped.get(&session).copied()
		}
		fn start_relay(&self, compartment: u32, port: u16, _secret: &str, owner: &str) -> Result<u64, String> {
			let mut s = self.lock();
			s.calls.push(format!("relay {compartment} :{port} for {owner}"));
			if s.fail_relay {
				Err("port taken".into())
			} else {
				s.relays_started += 1;
				let number = s.relays_started;
				s.relays.insert(compartment, number);
				Ok(number)
			}
		}
		fn stop_relay(&self, compartment: u32) {
			let mut s = self.lock();
			s.relays.remove(&compartment);
			s.calls.push(format!("stop relay {compartment}"));
		}
		fn stop_relay_started(&self, compartment: u32, number: u64) {
			let mut s = self.lock();
			if s.relays.get(&compartment) == Some(&number) {
				s.relays.remove(&compartment);
				s.calls.push(format!("stop relay {compartment}"));
			}
		}
		fn group_sid(&self, name: &str) -> Option<String> {
			self.lock().groups.get(name).cloned()
		}
		fn create_group(&self, name: &str) -> Result<String, String> {
			let mut s = self.lock();
			let sid = format!("S-1-5-21-1-2-3-{}", 2000 + s.groups.len());
			s.groups.insert(name.into(), sid.clone());
			s.calls.push(format!("create group {name}"));
			Ok(sid)
		}
		fn add_member(&self, group: &str, member: &str) -> Result<(), String> {
			self.lock().calls.push(format!("add {member} to {group}"));
			Ok(())
		}
		fn remove_member(&self, group: &str, member: &str) -> Result<(), String> {
			let mut s = self.lock();
			s.calls.push(format!("remove {member} from {group}"));
			if s.refuse_removal {
				return Err("access denied".into());
			}
			Ok(())
		}
		fn delete_group(&self, name: &str) -> Result<(), String> {
			let mut s = self.lock();
			s.groups.remove(name);
			s.calls.push(format!("delete group {name}"));
			Ok(())
		}
		fn enforce_endpoints(&self, agents: &[Agent], gone: &[String]) -> Result<(), String> {
			let mut s = self.lock();
			let agents: Vec<String> = agents.iter().map(|a| format!("{}@{}", a.sid, a.session)).collect();
			s.endpoints.push(format!("deny [{}] gone [{}]", agents.join(" "), gone.join(" ")));
			if s.fail_endpoints_once {
				s.fail_endpoints_once = false;
				return Err("Spooler: transient error".into());
			}
			if s.fail_endpoints {
				Err("Dnscache: access denied".into())
			} else {
				Ok(())
			}
		}
		fn enforce_service(&self, service: &str, agents: &[Agent], gone: &[String]) -> Result<Vec<String>, String> {
			let mut s = self.lock();
			let agents: Vec<String> = agents.iter().map(|a| format!("{}@{}", a.sid, a.session)).collect();
			s.endpoints.push(format!("svc {service} deny [{}] gone [{}]", agents.join(" "), gone.join(" ")));
			Ok(vec![crate::endpoints::DNS_PORT.into()])
		}
		fn new_job_name(&self) -> String {
			let mut s = self.lock();
			s.jobs += 1;
			format!("job{}", s.jobs)
		}
		fn create_job(&self, job: &Job, sid: &str, limits: Limits) -> Result<(), String> {
			let mut s = self.lock();
			s.calls.push(format!("make {} for {sid} at {}", job.name, said(limits)));
			if s.fail_job {
				return Err("no jobs".into());
			}
			Ok(())
		}
		fn adopt_job(&self, job: &Job, sid: &str, limits: Limits) -> Result<Limits, String> {
			let mut s = self.lock();
			s.calls.push(format!("adopt {} for {sid} at {}", job.name, said(limits)));
			if s.fail_job {
				return Err("no jobs".into());
			}
			Ok(s.kept.get(&job.name).copied().unwrap_or(limits))
		}
		fn close_job(&self, name: &str) {
			self.lock().calls.push(format!("close {name}"));
		}
		fn release_job(&self, name: &str) {
			let releasing = {
				let mut s = self.lock();
				s.calls.push(format!("release {name}"));
				s.releasing.take()
			};
			if let Some((meet, slow)) = releasing {
				meet.wait();
				std::thread::sleep(slow);
			}
		}
		fn set_job_limits(&self, name: &str, limits: Limits) -> Result<(), String> {
			let mut s = self.lock();
			if s.refuse_hold {
				return Err(format!("Windows wouldn't set {name}'s limits."));
			}
			s.calls.push(format!("hold {name} to {}", said(limits)));
			if s.partly_holds.as_deref() == Some(name) {
				s.partly_holds = None;
				return Err(format!("Windows took {name}'s memory limit and refused its CPU's."));
			}
			Ok(())
		}
		fn end_job(&self, name: &str) -> Result<(), String> {
			let mut s = self.lock();
			s.calls.push(format!("end {name}"));
			if s.unread_once_ended {
				s.unread = Some(name.into());
			}
			if s.refuse_end {
				return Err(format!("Windows wouldn't end {name}."));
			}
			// Its processes end, and what they committed goes.
			s.job_memory.insert(name.into(), 0);
			Ok(())
		}
		fn job_memory(&self, name: &str) -> Option<u64> {
			let mut s = self.lock();
			// Windows says what any job commits, but one it won't read here.
			if s.unread.as_deref() == Some(name) {
				if s.unread_reads > 0 {
					s.unread_reads -= 1;
					if s.unread_reads == 0 {
						s.unread = None;
					}
				}
				return None;
			}
			Some(s.job_memory.get(name).copied().unwrap_or(0))
		}
		fn processes(&self) -> Option<Processes> {
			let mut s = self.lock();
			if s.unlisted {
				return None;
			}
			let listed = s.running.clone();
			let whole = !s.torn;
			// What ends of itself once it was listed, having started what the list doesn't hold.
			if let Some((ended, started)) = s.forks.take() {
				s.running.retain(|(pid, _)| *pid != ended);
				s.running.push(started);
			}
			let hook = s.on_list.take();
			drop(s);
			if let Some(hook) = hook {
				hook();
			}
			Some(Processes { listed, whole })
		}
		fn sweep_jobs(&self, launches: &[JobTarget], _processes: &[(u32, String)]) {
			let gate = self.lock().gate.clone();
			if let Some(gate) = gate {
				self.lock().calls.push("sweeping".into());
				gate.wait();
			}
			let said: Vec<String> = launches
				.iter()
				.map(|l| format!("{} {}@{}{}", l.job, l.sid, l.session, if l.ending { " ending" } else { "" }))
				.collect();
			{
				let mut s = self.lock();
				if s.ends {
					s.running.retain(|(_, sid)| !launches.iter().any(|l| l.ending && l.sid == *sid));
				}
			}
			self.lock().calls.push(format!("sweep {}", said.join(", ")));
		}
		fn agent_runs(&self, sid: &str, processes: &[(u32, String)]) -> bool {
			// Any listed, but a protected one running still.
			let s = self.lock();
			processes.iter().any(|(pid, p)| {
				p == sid && !(s.protected.contains(pid) && s.running.iter().any(|(running, _)| running == pid))
			})
		}
		fn host_processors(&self) -> u32 {
			16
		}
		fn launcher(&self) -> Option<String> {
			Some("C:\\Program Files\\Chopin\\chopin-session-helper.exe".into())
		}
	}

	impl Platform for Arc<Fake> {
		fn marker(&self, owner: &str, agent: &str) -> Option<Marker> {
			(&**self).marker(owner, agent)
		}
		fn sessions_of(&self, agent: &str, sid: Option<&str>) -> Vec<u32> {
			(&**self).sessions_of(agent, sid)
		}
		fn listener_owner(&self, port: u16) -> Option<String> {
			(&**self).listener_owner(port)
		}
		fn new_namespace_id(&self) -> String {
			(&**self).new_namespace_id()
		}
		fn create_compartment(&self, id: &str) -> Result<u32, String> {
			(&**self).create_compartment(id)
		}
		fn delete_compartment(&self, record: &Record) -> Result<Deleted, String> {
			(&**self).delete_compartment(record)
		}
		fn delete_namespace(&self, id: &str) -> Result<(), String> {
			(&**self).delete_namespace(id)
		}
		fn remove_leftovers(&self, sid: &str, agent: &str) -> Result<(), String> {
			(&**self).remove_leftovers(sid, agent)
		}
		fn make_agent_lock(&self, sid: &str) -> Result<(), String> {
			(&**self).make_agent_lock(sid)
		}
		fn remove_agent_lock(&self, sid: &str) -> Result<(), String> {
			(&**self).remove_agent_lock(sid)
		}
		fn sweep_agent_locks(&self, live: &[String]) -> Result<Vec<String>, String> {
			(&**self).sweep_agent_locks(live)
		}
		fn set_session_compartment(&self, session: u32, compartment: u32) -> Result<(), String> {
			(&**self).set_session_compartment(session, compartment)
		}
		fn session_compartment(&self, session: u32) -> Option<u32> {
			(&**self).session_compartment(session)
		}
		fn start_relay(&self, compartment: u32, port: u16, secret: &str, owner: &str) -> Result<u64, String> {
			(&**self).start_relay(compartment, port, secret, owner)
		}
		fn stop_relay(&self, compartment: u32) {
			(&**self).stop_relay(compartment)
		}
		fn stop_relay_started(&self, compartment: u32, number: u64) {
			(&**self).stop_relay_started(compartment, number)
		}
		fn group_sid(&self, name: &str) -> Option<String> {
			(&**self).group_sid(name)
		}
		fn create_group(&self, name: &str) -> Result<String, String> {
			(&**self).create_group(name)
		}
		fn add_member(&self, group: &str, member: &str) -> Result<(), String> {
			(&**self).add_member(group, member)
		}
		fn remove_member(&self, group: &str, member: &str) -> Result<(), String> {
			(&**self).remove_member(group, member)
		}
		fn delete_group(&self, name: &str) -> Result<(), String> {
			(&**self).delete_group(name)
		}
		fn enforce_endpoints(&self, agents: &[Agent], gone: &[String]) -> Result<(), String> {
			(&**self).enforce_endpoints(agents, gone)
		}
		fn enforce_service(&self, service: &str, agents: &[Agent], gone: &[String]) -> Result<Vec<String>, String> {
			(&**self).enforce_service(service, agents, gone)
		}
		fn new_job_name(&self) -> String {
			(&**self).new_job_name()
		}
		fn create_job(&self, job: &Job, sid: &str, limits: Limits) -> Result<(), String> {
			(&**self).create_job(job, sid, limits)
		}
		fn adopt_job(&self, job: &Job, sid: &str, limits: Limits) -> Result<Limits, String> {
			(&**self).adopt_job(job, sid, limits)
		}
		fn close_job(&self, name: &str) {
			(&**self).close_job(name)
		}
		fn release_job(&self, name: &str) {
			(&**self).release_job(name)
		}
		fn set_job_limits(&self, name: &str, limits: Limits) -> Result<(), String> {
			(&**self).set_job_limits(name, limits)
		}
		fn end_job(&self, name: &str) -> Result<(), String> {
			(&**self).end_job(name)
		}
		fn job_memory(&self, name: &str) -> Option<u64> {
			(&**self).job_memory(name)
		}
		fn processes(&self) -> Option<Processes> {
			(&**self).processes()
		}
		fn sweep_jobs(&self, launches: &[JobTarget], processes: &[(u32, String)]) {
			(&**self).sweep_jobs(launches, processes)
		}
		fn agent_runs(&self, sid: &str, processes: &[(u32, String)]) -> bool {
			(&**self).agent_runs(sid, processes)
		}
		fn host_processors(&self) -> u32 {
			(&**self).host_processors()
		}
		fn launcher(&self) -> Option<String> {
			(&**self).launcher()
		}
	}

	/// The records, the groups, the pools and the leftovers' accounts a store keeps.
	type Kept = (
		BTreeMap<String, Record>,
		BTreeMap<String, Group>,
		BTreeMap<String, Pool>,
		BTreeMap<String, String>,
		BTreeSet<String>,
	);

	/// A store, which refuses every change to a record while its second field is set, and reads no
	/// record, as when their keys can't be read, while its third is.
	#[derive(Default)]
	struct Memory(
		StdMutex<Kept>,
		std::sync::atomic::AtomicBool,
		std::sync::atomic::AtomicBool,
		/// Refuses to read or keep which accounts ended with their owner.
		std::sync::atomic::AtomicBool,
	);

	impl Store for &Memory {
		fn records(&self) -> Vec<Record> {
			if self.2.load(std::sync::atomic::Ordering::SeqCst) {
				return Vec::new();
			}
			self.0.lock().unwrap().0.values().cloned().collect()
		}
		fn create(&self, record: &Record) -> Result<(), String> {
			self.0.lock().unwrap().0.insert(record.agent.clone(), record.clone());
			Ok(())
		}
		fn update_if_match(&self, agent: &str, namespace: &str, record: &Record) -> Result<bool, String> {
			if self.1.load(std::sync::atomic::Ordering::SeqCst) {
				return Err("The store is read-only.".into());
			}
			let mut guard = self.0.lock().unwrap();
			let Some(existing) = guard.0.get(agent) else { return Ok(false) };
			if existing.namespace != namespace {
				return Ok(false);
			}
			// As the registry's store does: a readable secret written is kept in the volatile key.
			let mut kept = record.clone();
			kept.secret_on_disk &= kept.secret_unreadable;
			guard.0.insert(agent.into(), kept);
			Ok(true)
		}
		fn remove(&self, agent: &str) {
			self.0.lock().unwrap().0.remove(agent);
		}
		fn groups(&self) -> Vec<Group> {
			self.0.lock().unwrap().1.values().cloned().collect()
		}
		fn save_group(&self, group: &Group) -> Result<(), String> {
			self.0.lock().unwrap().1.insert(group.name.clone(), group.clone());
			Ok(())
		}
		fn remove_group(&self, name: &str) {
			self.0.lock().unwrap().1.remove(name);
		}
		fn pools(&self) -> Vec<(String, Pool)> {
			self.0.lock().unwrap().2.iter().map(|(app, pool)| (app.clone(), *pool)).collect()
		}
		fn save_pool(&self, app_id: &str, pool: Pool) -> Result<(), String> {
			self.0.lock().unwrap().2.insert(app_id.into(), pool);
			Ok(())
		}
		fn leftovers(&self) -> Vec<(String, String)> {
			self.0.lock().unwrap().3.iter().map(|(sid, agent)| (sid.clone(), agent.clone())).collect()
		}
		fn keep_leftovers(&self, sid: &str, agent: &str) -> Result<(), String> {
			self.0.lock().unwrap().3.insert(sid.into(), agent.into());
			Ok(())
		}
		fn forget_leftovers(&self, sid: &str) {
			self.0.lock().unwrap().3.remove(sid);
		}
		fn owner_ended(&self) -> Result<Vec<String>, String> {
			if self.3.load(std::sync::atomic::Ordering::SeqCst) {
				return Err("The store can't be read.".into());
			}
			Ok(self.0.lock().unwrap().4.iter().cloned().collect())
		}
		fn has_record(&self, agent: &str, namespace: &str) -> Result<bool, String> {
			if self.2.load(std::sync::atomic::Ordering::SeqCst) {
				return Err("The store can't be read.".into());
			}
			Ok(self.0.lock().unwrap().0.get(agent).is_some_and(|r| r.namespace == namespace))
		}
		fn keep_owner_ended(&self, sid: &str) -> Result<(), String> {
			if self.3.load(std::sync::atomic::Ordering::SeqCst) {
				return Err("The store is read-only.".into());
			}
			self.0.lock().unwrap().4.insert(sid.into());
			Ok(())
		}
	}

	impl Store for Arc<Memory> {
		fn records(&self) -> Vec<Record> {
			(&**self).records()
		}
		fn create(&self, record: &Record) -> Result<(), String> {
			(&**self).create(record)
		}
		fn update_if_match(&self, agent: &str, namespace: &str, record: &Record) -> Result<bool, String> {
			(&**self).update_if_match(agent, namespace, record)
		}
		fn remove(&self, agent: &str) {
			(&**self).remove(agent)
		}
		fn groups(&self) -> Vec<Group> {
			(&**self).groups()
		}
		fn save_group(&self, group: &Group) -> Result<(), String> {
			(&**self).save_group(group)
		}
		fn remove_group(&self, name: &str) {
			(&**self).remove_group(name)
		}
		fn pools(&self) -> Vec<(String, Pool)> {
			(&**self).pools()
		}
		fn save_pool(&self, app_id: &str, pool: Pool) -> Result<(), String> {
			(&**self).save_pool(app_id, pool)
		}
		fn leftovers(&self) -> Vec<(String, String)> {
			(&**self).leftovers()
		}
		fn keep_leftovers(&self, sid: &str, agent: &str) -> Result<(), String> {
			(&**self).keep_leftovers(sid, agent)
		}
		fn forget_leftovers(&self, sid: &str) {
			(&**self).forget_leftovers(sid)
		}
		fn owner_ended(&self) -> Result<Vec<String>, String> {
			(&**self).owner_ended()
		}
		fn keep_owner_ended(&self, sid: &str) -> Result<(), String> {
			(&**self).keep_owner_ended(sid)
		}
		fn has_record(&self, agent: &str, namespace: &str) -> Result<bool, String> {
			(&**self).has_record(agent, namespace)
		}
	}

	fn fake() -> Fake {
		let fake = Fake::default();
		{
			let mut s = fake.lock();
			s.port_owner = Some(OWNER.into());
			s.markers.insert(
				"E3-M6".into(),
				Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1006".into()) },
			);
			s.markers.insert("Q1-Q1".into(), Marker { registration_id: "other-app".into(), sid: None });
			s.sessions.insert("E3-M6".into(), vec![4]);
			s.sessions.insert("Q1-Q1".into(), vec![5]);
		}
		fake
	}

	fn attach(agent: &str) -> Request {
		Request::Attach {
			agent: agent.into(),
			app_id: APP.into(),
			proxy_port: 53129,
			secret: SECRET.into(),
			share: None,
			kind: None,
			end_with_owner: false,
		}
	}

	#[test]
	fn an_attach_records_first_then_relays_then_maps_the_session_and_again_answers_the_same() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		assert_eq!(
			helper.handle(OWNER, attach("E3-M6")),
			Response::Attached {
				ok: true,
				compartment: 2,
				session_id: 4,
				job: None,
				launcher: None,
				end_with_owner: false
			}
		);
		assert_eq!(
			fake.lock().calls,
			["create ns-0 -> 2", format!("relay 2 :53129 for {OWNER}").as_str(), "map 4 -> 2"]
		);
		assert_eq!(
			helper.handle(OWNER, attach("E3-M6")),
			Response::Attached {
				ok: true,
				compartment: 2,
				session_id: 4,
				job: None,
				launcher: None,
				end_with_owner: false
			}
		);
		assert_eq!(fake.lock().calls.len(), 3);
		let other = Request::Attach {
			agent: "E3-M6".into(),
			app_id: APP.into(),
			proxy_port: 53130,
			secret: SECRET.into(),
			share: None,
			kind: None,
			end_with_owner: false,
		};
		assert!(matches!(helper.handle(OWNER, other), Response::Refused { code: "attached", .. }));
	}

	#[test]
	fn a_probe_makes_a_network_and_deletes_it_again_saying_which_step_windows_refused() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		assert_eq!(helper.handle(OWNER, Request::Probe), Response::Done { ok: true });
		assert_eq!(fake.lock().calls, ["create ns-0 -> 2", "delete ns-0 at once"]);
		fake.lock().refuse_namespace_delete = Some("It is in use.".into());
		assert_eq!(
			helper.handle(OWNER, Request::Probe),
			Response::refused(
				"network-unavailable",
				"Windows made a network for a launch but couldn't delete it again: It is in use."
			)
		);
		fake.lock().refuse_namespace = Some("The Host Networking Service isn't running.".into());
		assert_eq!(
			helper.handle(OWNER, Request::Probe),
			Response::refused(
				"network-unavailable",
				"Windows couldn't make a network of its own for a launch: The Host Networking Service isn't running."
			)
		);
		// Nothing of a probe is kept, and only the owner may ask for one.
		assert!((&memory).records().is_empty());
		assert!(matches!(
			helper.handle("S-1-5-21-1-2-3-1002", Request::Probe),
			Response::Refused { code: "not-owner", .. }
		));
	}

	#[test]
	fn what_a_launchs_account_left_is_removed_once_its_record_is_gone_and_kept_until_then() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		let sid = "S-1-5-21-1-2-3-1006";
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Attached { .. }));
		// Kept before its record, so a helper that dies after still sweeps it.
		assert_eq!((&memory).leftovers(), [(sid.to_string(), "E3-M6".to_string())]);
		let swept = |fake: &Fake| fake.lock().calls.iter().filter(|c| c.starts_with("leftovers of")).count();
		// While its launch is recorded, nothing of its account is touched.
		helper.leftovers_tick();
		assert_eq!(swept(&fake), 0);
		assert_eq!(helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }), Response::Done { ok: true });
		assert!((&memory).records().is_empty());
		// A sweep Windows refused is tried again later.
		fake.lock().refuse_leftovers = Some("Task Scheduler isn't running.".into());
		helper.leftovers_tick();
		assert_eq!((&memory).leftovers(), [(sid.to_string(), "E3-M6".to_string())]);
		fake.lock().refuse_leftovers = None;
		helper.leftovers_tick();
		assert!((&memory).leftovers().is_empty());
		assert_eq!(swept(&fake), 2);
		assert!(fake.lock().calls.contains(&format!("leftovers of {sid} (E3-M6)")));
	}

	#[test]
	fn an_attach_makes_the_accounts_own_agent_desktop_lock_folder_by_the_sid_windows_recorded_never_the_requests() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Attached { ok: true, .. }));
		// The SID Windows recorded for the account the owner asked for: no request names one.
		assert_eq!(fake.lock().locks, ["make S-1-5-21-1-2-3-1006"]);
		// The same launch attached again makes nothing again.
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Attached { ok: true, .. }));
		assert_eq!(fake.lock().locks, ["make S-1-5-21-1-2-3-1006"]);
		// Nobody else's account gets one.
		assert!(matches!(helper.handle(OWNER, attach("Q1-Q1")), Response::Refused { .. }));
		assert_eq!(fake.lock().locks, ["make S-1-5-21-1-2-3-1006"]);
	}

	#[test]
	fn an_attach_whose_lock_folder_cant_be_made_is_refused_undone_and_its_folder_removed_once_it_has_ended() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		let sid = "S-1-5-21-1-2-3-1006";
		fake.lock().refuse_lock =
			Some("C:\\ProgramData\\agent-desktop is a link. Have an administrator fix it.".into());
		assert_eq!(
			helper.handle(OWNER, attach("E3-M6")),
			Response::refused(
				"agent-lock-failed",
				"C:\\ProgramData\\agent-desktop is a link. Have an administrator fix it."
			)
		);
		// Nothing of the launch was given a network or a session mapping, and its record is gone.
		assert!(!fake.lock().calls.iter().any(|c| c.starts_with("relay") || c.starts_with("map")));
		assert!((&memory).records().is_empty());
		// Its SID was kept before anything was made, so whatever was made of its folder goes.
		assert_eq!((&memory).leftovers(), [(sid.to_string(), "E3-M6".to_string())]);
		helper.leftovers_tick();
		assert_eq!(fake.lock().locks, [format!("make {sid}"), format!("remove {sid}")]);
		assert!((&memory).leftovers().is_empty());
	}

	#[test]
	fn an_ended_launchs_lock_folder_goes_before_its_sid_is_forgotten_and_a_refused_removal_is_tried_again() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		let sid = "S-1-5-21-1-2-3-1006";
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Attached { .. }));
		let removals = |fake: &Fake| fake.lock().locks.iter().filter(|c| c.starts_with("remove")).count();
		// While its launch is recorded, its folder stays, and the sweep is told it is live.
		helper.leftovers_tick();
		assert_eq!(removals(&fake), 0);
		assert_eq!(fake.lock().lock_sweeps.last().unwrap(), &[sid.to_string()]);
		assert_eq!(helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }), Response::Done { ok: true });
		// A removal Windows refused keeps the SID, and is tried again; the account's other leftovers wait for it.
		fake.lock().refuse_lock_remove = Some("It is in use.".into());
		assert_eq!(helper.leftovers_tick(), ["It is in use."]);
		assert_eq!((&memory).leftovers(), [(sid.to_string(), "E3-M6".to_string())]);
		assert!(!fake.lock().calls.iter().any(|c| c.starts_with("leftovers of")));
		fake.lock().refuse_lock_remove = None;
		helper.leftovers_tick();
		assert_eq!(removals(&fake), 2);
		assert!((&memory).leftovers().is_empty());
		// With no launch left, no SID is live to the sweep.
		assert_eq!(fake.lock().lock_sweeps.last().unwrap(), &Vec::<String>::new());
	}

	#[test]
	fn a_detached_launch_waiting_on_namespace_deletion_clears_its_lock_folder_and_leftovers_once_idle() {
		let fake = fake();
		fake.lock().slow_delete = true;
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		let sid = "S-1-5-21-1-2-3-1006";
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Attached { .. }));
		assert_eq!(helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }), Response::Done { ok: true });
		// The record stays in the store for namespace recovery while HcnDeleteNamespace waits on TIME_WAIT.
		let kept = (&memory).records();
		assert_eq!(kept.len(), 1);
		assert!(kept[0].deleting && kept[0].endpoints_undone && !kept[0].namespace_deleted);

		// While any process of the account still runs, or the process list is incomplete/unavailable,
		// leftovers_tick keeps both the lock folder and leftovers entry intact.
		fake.lock().running = vec![(4200, sid.into())];
		assert!(helper.leftovers_tick().is_empty());
		assert_eq!(fake.lock().locks, [format!("make {sid}")]);
		assert_eq!((&memory).leftovers(), [(sid.to_string(), "E3-M6".to_string())]);
		assert_eq!(fake.lock().lock_sweeps.last().unwrap(), &[sid.to_string()]);

		fake.lock().running.clear();
		fake.lock().torn = true;
		assert!(helper.leftovers_tick().is_empty());
		assert_eq!(fake.lock().locks, [format!("make {sid}")]);
		assert_eq!(fake.lock().lock_sweeps.last().unwrap(), &[sid.to_string()]);

		fake.lock().torn = false;
		fake.lock().unlisted = true;
		assert!(helper.leftovers_tick().is_empty());
		assert_eq!(fake.lock().locks, [format!("make {sid}")]);
		assert_eq!(fake.lock().lock_sweeps.last().unwrap(), &[sid.to_string()]);

		// Once a whole process list confirms nothing of the account runs, its lock folder and leftovers
		// go right away without waiting for TIME_WAIT, while its record stays until namespace deletion finishes.
		fake.lock().unlisted = false;
		assert!(helper.leftovers_tick().is_empty());
		assert_eq!(fake.lock().locks, [format!("make {sid}"), format!("remove {sid}")]);
		assert!(fake.lock().calls.contains(&format!("leftovers of {sid} (E3-M6)")));
		assert!((&memory).leftovers().is_empty());
		assert_eq!(fake.lock().lock_sweeps.last().unwrap(), &Vec::<String>::new());
		assert_eq!((&memory).records().len(), 1);

		// Background HcnDeleteNamespace completion still removes the record afterward.
		helper.complete_namespace_delete("E3-M6", "ns-0");
		assert!((&memory).records().is_empty());
	}

	#[test]
	fn a_deleting_launch_with_pending_endpoints_or_concurrent_reattach_keeps_its_lock_folder() {
		// Case 1: endpoints failed during detach (deleting=true, endpoints_undone=false) -> must stay live.
		let fake1 = fake();
		fake1.lock().slow_delete = true;
		let memory = Memory::default();
		let helper = Helper::new(&fake1, &memory, OWNER.into());
		let sid = "S-1-5-21-1-2-3-1006";
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Attached { .. }));
		fake1.lock().fail_endpoints = true;
		assert!(matches!(
			helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }),
			Response::Refused { code: "detach-failed", .. }
		));
		assert!(helper.leftovers_tick().is_empty());
		assert_eq!(fake1.lock().locks, [format!("make {sid}")]);
		assert_eq!((&memory).leftovers(), [(sid.to_string(), "E3-M6".to_string())]);
		assert_eq!(fake1.lock().lock_sweeps.last().unwrap(), &[sid.to_string()]);

		// Case 2: if a fresh launch attaches for the same SID between the process snapshot and the
		// locked removal step, the re-check sees the new namespace and leaves its lock folder alone.
		let fake2 = Arc::new(fake());
		fake2.lock().slow_delete = true;
		let memory2 = Arc::new(Memory::default());
		let helper2 = Arc::new(Helper::new(fake2.clone(), memory2.clone(), OWNER.into()));
		assert!(matches!(helper2.handle(OWNER, attach("E3-M6")), Response::Attached { .. }));
		assert_eq!(helper2.handle(OWNER, Request::Detach { agent: "E3-M6".into() }), Response::Done { ok: true });
		let h_reattach = helper2.clone();
		let f_reattach = fake2.clone();
		fake2.lock().on_list = Some(Box::new(move || {
			// Finish old namespace delete and attach a fresh generation before leftovers_tick takes the lock again.
			h_reattach.complete_namespace_delete("E3-M6", "ns-0");
			f_reattach.lock().slow_delete = false;
			assert!(matches!(h_reattach.handle(OWNER, attach("E3-M6")), Response::Attached { .. }));
		}));
		assert!(helper2.leftovers_tick().is_empty());
		assert_eq!(fake2.lock().locks, [format!("make {sid}"), format!("make {sid}")]);
		assert_eq!((&*memory2).leftovers(), [(sid.to_string(), "E3-M6".to_string())]);
		assert_eq!(fake2.lock().lock_sweeps.last().unwrap(), &[sid.to_string()]);

		// Case 3: a deleting record still tracked in `ending` (finish_ending still in progress) must stay live.
		let fake3 = fake();
		fake3.lock().slow_delete = true;
		let memory3 = Memory::default();
		let helper3 = Helper::new(&fake3, &memory3, OWNER.into());
		assert!(matches!(helper3.handle(OWNER, attach("E3-M6")), Response::Attached { .. }));
		assert_eq!(helper3.handle(OWNER, Request::Detach { agent: "E3-M6".into() }), Response::Done { ok: true });
		helper3.ending.lock().unwrap().insert(
			("E3-M6".into(), "ns-0".into()),
			Ending { sid: Some(sid.into()), session: 4, relay: None, owner_gone: true },
		);
		assert!(helper3.leftovers_tick().is_empty());
		assert_eq!(fake3.lock().locks, [format!("make {sid}")]);
		assert_eq!((&memory3).leftovers(), [(sid.to_string(), "E3-M6".to_string())]);
		assert_eq!(fake3.lock().lock_sweeps.last().unwrap(), &[sid.to_string()]);
		helper3.ending.lock().unwrap().remove(&("E3-M6".into(), "ns-0".into()));
		assert!(helper3.leftovers_tick().is_empty());
		assert_eq!(fake3.lock().locks, [format!("make {sid}"), format!("remove {sid}")]);
		assert!((&memory3).leftovers().is_empty());
		assert_eq!(fake3.lock().lock_sweeps.last().unwrap(), &Vec::<String>::new());

		// Case 4: while `remove_leftovers` is in flight outside `self.lock`, even if HCN namespace
		// deletion completes and removes the old record, re-attaching the same SID (or the same agent
		// name under a new SID) is refused until cleanup returns, and succeeds afterward.
		let fake4 = Arc::new(fake());
		fake4.lock().slow_delete = true;
		let memory4 = Arc::new(Memory::default());
		let helper4 = Arc::new(Helper::new(fake4.clone(), memory4.clone(), OWNER.into()));
		assert!(matches!(helper4.handle(OWNER, attach("E3-M6")), Response::Attached { .. }));
		assert_eq!(helper4.handle(OWNER, Request::Detach { agent: "E3-M6".into() }), Response::Done { ok: true });
		let h_during = helper4.clone();
		let f_during = fake4.clone();
		fake4.lock().on_remove_leftovers = Some(Box::new(move || {
			h_during.complete_namespace_delete("E3-M6", "ns-0");
			f_during.lock().slow_delete = false;
			// Same SID + same agent name is refused while cleanup is in flight.
			assert!(matches!(h_during.handle(OWNER, attach("E3-M6")), Response::Refused { code: "attached", .. }));
			// Reused agent name under a fresh SID is also refused while cleanup is in flight.
			f_during.lock().markers.insert(
				"E3-M6".into(),
				Marker { sid: Some("S-1-5-21-1-2-3-1099".into()), registration_id: APP.into() },
			);
			assert!(matches!(h_during.handle(OWNER, attach("E3-M6")), Response::Refused { code: "attached", .. }));
			// Restore original marker SID for post-cleanup attach check.
			f_during
				.lock()
				.markers
				.insert("E3-M6".into(), Marker { sid: Some(sid.into()), registration_id: APP.into() });
		}));
		assert!(helper4.leftovers_tick().is_empty());
		assert!((&*memory4).leftovers().is_empty());
		assert!((&*memory4).records().is_empty());
		// Once `leftovers_tick` returns, the reservation is released and attach succeeds.
		assert!(matches!(helper4.handle(OWNER, attach("E3-M6")), Response::Attached { ok: true, .. }));
	}

	#[test]
	fn only_the_owner_and_only_its_chopin_sessions_get_a_network() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		let refused = |caller: &str, request: Request| match helper.handle(caller, request) {
			Response::Refused { code, .. } => code,
			other => panic!("{other:?}"),
		};
		assert_eq!(refused("S-1-5-21-1-2-3-1002", attach("E3-M6")), "not-owner");
		assert_eq!(refused(OWNER, attach("Q1-Q1")), "not-chopin");
		assert_eq!(refused(OWNER, attach("Z9-Z9")), "not-yours");
		fake.lock().sessions.insert("E3-M6".into(), vec![]);
		assert_eq!(refused(OWNER, attach("E3-M6")), "no-session");
		fake.lock().sessions.insert("E3-M6".into(), vec![4, 6]);
		assert_eq!(refused(OWNER, attach("E3-M6")), "no-session");
		assert!(fake.lock().calls.is_empty());
		assert!((&memory).records().is_empty());
	}

	#[test]
	fn attach_fails_closed_when_marker_sid_is_missing() {
		let fake = fake();
		fake.lock().markers.insert("E3-M6".into(), Marker { registration_id: APP.into(), sid: None });
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Refused { code: "not-yours", .. }));
		assert!(fake.lock().calls.is_empty());
		assert!((&memory).records().is_empty());
	}

	#[test]
	fn admit_attach_never_treats_a_deleting_record_as_live() {
		let fake = fake();
		fake.lock().slow_delete = true;
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		assert_eq!(
			helper.handle(OWNER, attach("E3-M6")),
			Response::Attached {
				ok: true,
				compartment: 2,
				session_id: 4,
				job: None,
				launcher: None,
				end_with_owner: false
			}
		);
		assert_eq!(helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }), Response::Done { ok: true });
		// Record is still present with deleting=true while HNS namespace deletes in TIME_WAIT.
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Refused { code: "attached", .. }));
	}

	#[test]
	fn the_relay_leads_only_to_a_port_the_owner_listens_on() {
		let fake = fake();
		fake.lock().port_owner = Some("S-1-5-21-1-2-3-1007".into());
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Refused { code: "not-your-port", .. }));
	}

	#[test]
	fn a_failed_attach_leaves_nothing() {
		let fake = fake();
		fake.lock().fail_relay = true;
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Refused { code: "compartment-failed", .. }));
		assert!((&memory).records().is_empty());
		assert_eq!(fake.lock().calls.last().map(String::as_str), Some("delete ns-0"));
		assert!(fake.lock().mapped.is_empty());
	}

	#[test]
	fn a_detach_maps_the_session_back_before_it_closes_the_relay_and_deletes_the_namespace() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, attach("E3-M6"));
		fake.lock().calls.clear();
		assert_eq!(helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }), Response::Done { ok: true });
		assert_eq!(fake.lock().calls, ["map 4 -> 1", "stop relay 2", "delete ns-0"]);
		assert!((&memory).records().is_empty());
		// Detaching what isn't there is done already.
		assert_eq!(helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }), Response::Done { ok: true });
	}

	#[test]
	fn the_sweep_detaches_only_sessions_that_are_gone() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, attach("E3-M6"));
		assert_eq!(helper.handle(OWNER, Request::Sweep), Response::Swept { ok: true, removed: vec![] });
		fake.lock().sessions.insert("E3-M6".into(), vec![]);
		assert_eq!(helper.handle(OWNER, Request::Sweep), Response::Swept { ok: true, removed: vec!["E3-M6".into()] });
		assert!(fake.lock().calls.ends_with(&[
			"map 4 -> 1".to_string(),
			"stop relay 2".to_string(),
			"delete ns-0".to_string()
		]));
	}

	#[test]
	fn on_start_the_helper_relays_again_for_live_sessions_and_detaches_the_rest() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, attach("E3-M6"));
		// A mid-attach crash record (attached = false) must be detached, never resumed as live.
		(&memory)
			.create(&Record {
				agent: "K7-A8".into(),
				owner: OWNER.into(),
				app_id: APP.into(),
				proxy_port: 53129,
				secret: SECRET.into(),
				secret_unreadable: false,
				secret_on_disk: false,
				namespace: "ns-crashed".into(),
				session: 9,
				sid: None,
				compartment: None,
				ended: None,
				out_of_memory: false,
				attached: false,
				deleting: false,
				endpoints_undone: true,
				namespace_deleted: false,
				job: None,
				end_with_owner: false,
			})
			.unwrap();
		fake.lock().calls.clear();
		helper.recover().unwrap();
		assert_eq!(fake.lock().calls, ["relay 2 :53129 for S-1-5-21-1-2-3-1001", "map 9 -> 1", "delete ns-crashed"]);
		assert_eq!((&memory).records().len(), 1);
	}

	#[test]
	fn on_start_a_live_session_whose_record_lost_its_secret_is_ended_never_relayed_and_detached_once_gone() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, attach("E3-M6"));
		// The secret is a per-boot value (Windows keeps it in a volatile key): a record read without
		// one, as after a reboot, is never relayed for again, even if its session seems live.
		let mut record = (&memory).records().remove(0);
		record.secret = String::new();
		assert!((&memory).update_if_match("E3-M6", &record.namespace.clone(), &record).unwrap());
		fake.lock().calls.clear();
		helper.recover().unwrap();
		// No relay, and no detach while its session runs, which would lift its isolation: ended, for
		// its connector to stop it.
		assert_eq!(fake.lock().calls, Vec::<String>::new());
		let now = (&memory).records();
		assert_eq!(now.len(), 1);
		assert!(now[0].attached && !now[0].deleting);
		assert_eq!(now[0].ended.as_deref(), Some(SECRET_GONE));
		// Its secret readable again while its session runs: still no relay, and no attach again, for a
		// launch ended over its secret.
		let mut readable = now[0].clone();
		readable.secret = SECRET.into();
		assert!((&memory).update_if_match("E3-M6", &readable.namespace.clone(), &readable).unwrap());
		helper.recover().unwrap();
		assert!(!fake.lock().calls.iter().any(|call| call.starts_with("relay ")), "{:?}", fake.lock().calls);
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Refused { code: "attached", .. }));
		assert!(!fake.lock().calls.iter().any(|call| call.starts_with("relay ")), "{:?}", fake.lock().calls);
		// Its session gone, as after a reboot, it is detached.
		fake.lock().sessions.clear();
		helper.recover().unwrap();
		let calls = fake.lock().calls.clone();
		assert!(!calls.iter().any(|call| call.starts_with("relay ")), "{calls:?}");
		assert!(calls.contains(&"delete ns-0".to_string()), "{calls:?}");
	}

	#[test]
	fn on_start_an_end_the_store_wont_keep_fails_the_start() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, attach("E3-M6"));
		let mut record = (&memory).records().remove(0);
		record.secret = String::new();
		assert!((&memory).update_if_match("E3-M6", &record.namespace.clone(), &record).unwrap());
		memory.1.store(true, std::sync::atomic::Ordering::SeqCst);
		fake.lock().calls.clear();
		let failed = helper.recover().unwrap_err();
		assert!(failed.contains("E3-M6"), "{failed}");
		assert!(!fake.lock().calls.iter().any(|call| call.starts_with("relay ")), "{:?}", fake.lock().calls);
	}

	#[test]
	fn on_start_an_end_over_the_secret_the_store_doesnt_read_back_fails_the_start() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, attach("E3-M6"));
		let mut record = (&memory).records().remove(0);
		record.secret = String::new();
		assert!((&memory).update_if_match("E3-M6", &record.namespace.clone(), &record).unwrap());
		// Read once, for recovery; then neither written nor read back, as when its keys can't be read.
		let records = (&memory).records();
		assert_eq!(records.len(), 1);
		memory.1.store(true, std::sync::atomic::Ordering::SeqCst);
		memory.2.store(true, std::sync::atomic::Ordering::SeqCst);
		let mut unrecorded = Vec::new();
		helper.end_over_secret(&records[0], records[0].sid.as_deref().unwrap(), SECRET_GONE, &mut unrecorded);
		assert_eq!(unrecorded, vec!["E3-M6".to_string()], "no record read back is no proof its session went");
	}

	#[test]
	fn on_start_a_secretless_live_session_keeps_its_job_held() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, attach("E3-M6"));
		let mut record = (&memory).records().remove(0);
		record.secret = String::new();
		record.job = Some(Job { name: "job9".into(), share: Share { memory_mib: 4096, cpus: 2 }, kind: None });
		assert!((&memory).update_if_match("E3-M6", &record.namespace.clone(), &record).unwrap());
		fake.lock().calls.clear();
		helper.recover().unwrap();
		let calls = fake.lock().calls.clone();
		assert!(calls.iter().any(|call| call.starts_with("adopt job9 for ")), "its job held: {calls:?}");
		assert!(!calls.iter().any(|call| call.starts_with("relay ")), "{calls:?}");
	}

	#[test]
	fn on_start_an_earlier_helpers_secret_on_disk_is_moved_before_any_relay_or_the_launch_gets_none() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, attach("E3-M6"));
		let mut record = (&memory).records().remove(0);
		record.secret_on_disk = true;
		(&memory).create(&record).unwrap();
		// The store can't be written: the secret stays on disk, so no relay starts, and as the end can't
		// be kept either, the start fails, for the service to stop rather than serve an attach of it.
		memory.1.store(true, std::sync::atomic::Ordering::SeqCst);
		fake.lock().calls.clear();
		assert!(helper.recover().is_err());
		assert!(!fake.lock().calls.iter().any(|call| call.starts_with("relay ")), "{:?}", fake.lock().calls);
		// Written, the secret moves into the volatile key, and the relay starts.
		memory.1.store(false, std::sync::atomic::Ordering::SeqCst);
		fake.lock().calls.clear();
		helper.recover().unwrap();
		assert!(fake.lock().calls.iter().any(|call| call.starts_with("relay ")), "{:?}", fake.lock().calls);
		assert!(!(&memory).records()[0].secret_on_disk);
	}

	#[test]
	fn on_start_a_live_session_whose_secret_cant_be_read_stays_in_force_without_a_relay_and_is_ended() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, attach("E3-M6"));
		let mut record = (&memory).records().remove(0);
		record.secret = String::new();
		record.secret_unreadable = true;
		assert!((&memory).update_if_match("E3-M6", &record.namespace.clone(), &record).unwrap());
		fake.lock().calls.clear();
		fake.lock().endpoints.clear();
		helper.recover().unwrap();
		let sid = record.sid.clone().unwrap();
		assert!(
			fake.lock().endpoints.iter().any(|line| line.starts_with(&format!("deny [{sid}@"))),
			"its account stays denied"
		);
		// Its endpoints stay denied (re-applied with its account among the live), no relay starts, and
		// it isn't detached while its session runs: ended, for its connector to stop it.
		let calls = fake.lock().calls.clone();
		assert!(!calls.iter().any(|call| call.starts_with("relay ") || call.starts_with("map ")), "{calls:?}");
		let now = (&memory).records();
		assert_eq!(now.len(), 1);
		assert!(now[0].attached && !now[0].deleting && now[0].secret_unreadable);
		assert_eq!(now[0].ended.as_deref(), Some(SECRET_GONE));
		// It still holds its session against another attach.
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Refused { code: "attached", .. }));
	}

	#[test]
	fn a_namespace_windows_still_holds_is_deleted_in_the_background_and_its_record_kept_until_then() {
		let fake = fake();
		fake.lock().slow_delete = true;
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, attach("E3-M6"));
		assert_eq!(helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }), Response::Done { ok: true });
		let kept = (&memory).records();
		assert_eq!(kept.len(), 1);
		assert!(kept[0].deleting);
		assert!(kept[0].endpoints_undone);
		assert!(!kept[0].namespace_deleted);
		// Swept again, as after a restart, its deletion is asked for again (without redundantly
		// remapping session 4 since Windows already reports it in compartment 1).
		fake.lock().calls.clear();
		helper.recover().unwrap();
		assert_eq!(fake.lock().calls, ["stop relay 2", "delete ns-0"]);
		// Once background HcnDeleteNamespace finishes, complete_namespace_delete removes the record.
		helper.complete_namespace_delete("E3-M6", "ns-0");
		assert!((&memory).records().is_empty());
	}

	#[test]
	fn forget_keeps_record_until_both_endpoint_undo_and_namespace_delete_succeed() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, attach("E3-M6"));

		// Endpoints fail during detach while namespace deletes immediately: record must stay pending.
		fake.lock().fail_endpoints = true;
		assert!(matches!(
			helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }),
			Response::Refused { code: "detach-failed", .. }
		));
		let kept = (&memory).records();
		assert_eq!(kept.len(), 1);
		assert!(kept[0].deleting);
		assert!(!kept[0].endpoints_undone);
		assert!(kept[0].namespace_deleted);

		// Once endpoints recover, sweep retries endpoint undo and removes the record without
		// re-deleting the already-deleted namespace.
		fake.lock().fail_endpoints = false;
		fake.lock().calls.clear();
		fake.lock().endpoints.clear();
		assert_eq!(helper.handle(OWNER, Request::Sweep), Response::Swept { ok: true, removed: vec!["E3-M6".into()] });
		assert!((&memory).records().is_empty());
		assert_eq!(fake.lock().endpoints, ["deny [] gone [S-1-5-21-1-2-3-1006]"]);
		assert!(fake.lock().calls.is_empty());
	}

	#[test]
	fn async_namespace_completion_keeps_record_when_endpoints_are_still_pending_and_watch_tick_finishes_it() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, attach("E3-M6"));

		fake.lock().slow_delete = true;
		fake.lock().fail_endpoints = true;
		assert!(matches!(
			helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }),
			Response::Refused { code: "detach-failed", .. }
		));
		// Background deletion finishes first while endpoint undo still hasn't succeeded.
		helper.complete_namespace_delete("E3-M6", "ns-0");
		let kept = (&memory).records();
		assert_eq!(kept.len(), 1);
		assert!(kept[0].namespace_deleted && !kept[0].endpoints_undone);

		// Periodic watcher tick succeeds on endpoints and removes the now-fully-undone record.
		fake.lock().fail_endpoints = false;
		helper.watch_tick();
		assert!((&memory).records().is_empty());
	}

	#[test]
	fn a_session_id_windows_reused_for_a_later_launch_keeps_that_launchs_network() {
		let fake = fake();
		fake.lock()
			.markers
			.insert("K7-A8".into(), Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1008".into()) });
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, attach("E3-M6"));
		// E3-M6's session ended without a detach; Windows gave its id, 4, to K7-A8, attached since.
		fake.lock().sessions.insert("E3-M6".into(), vec![]);
		fake.lock().sessions.insert("K7-A8".into(), vec![4]);
		let mut later = (&memory).records()[0].clone();
		later.agent = "K7-A8".into();
		later.namespace = "ns-later".into();
		later.sid = Some("S-1-5-21-1-2-3-1008".into());
		later.compartment = Some(9);
		(&memory).create(&later).unwrap();
		fake.lock().mapped.insert(4, 9);
		fake.lock().calls.clear();
		assert_eq!(helper.handle(OWNER, Request::Sweep), Response::Swept { ok: true, removed: vec!["E3-M6".into()] });
		assert_eq!(fake.lock().calls, ["stop relay 2", "delete ns-0"]);
	}

	#[test]
	fn session_id_reuse_ignores_deleting_records() {
		let fake = fake();
		fake.lock()
			.markers
			.insert("K7-A8".into(), Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1008".into()) });
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		// Launch 1 on session 4 detaches into TIME_WAIT (deleting = true).
		fake.lock().slow_delete = true;
		helper.handle(OWNER, attach("E3-M6"));
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		assert!((&memory).records()[0].deleting);

		// Launch 2 starts on reused session 4, attaches, and detaches synchronously.
		fake.lock().slow_delete = false;
		fake.lock().sessions.insert("E3-M6".into(), vec![]);
		fake.lock().sessions.insert("K7-A8".into(), vec![4]);
		assert_eq!(
			helper.handle(OWNER, attach("K7-A8")),
			Response::Attached {
				ok: true,
				compartment: 3,
				session_id: 4,
				job: None,
				launcher: None,
				end_with_owner: false
			}
		);
		fake.lock().calls.clear();
		assert_eq!(helper.handle(OWNER, Request::Detach { agent: "K7-A8".into() }), Response::Done { ok: true });
		// Launch 1's deleting record must NOT suppress resetting session 4 back to compartment 1.
		assert_eq!(fake.lock().calls, ["map 4 -> 1", "stop relay 3", "delete ns-6"]);
	}

	#[test]
	fn detach_persists_deleting_before_resetting_session_compartment_and_keeps_denies_while_mapped() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, attach("E3-M6"));
		fake.lock().endpoints.clear();
		fake.lock().fail_reset_mapping = true;
		assert!(matches!(
			helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }),
			Response::Refused { code: "detach-failed", .. }
		));
		let kept = (&memory).records();
		assert_eq!(kept.len(), 1);
		assert!(kept[0].deleting && !kept[0].attached && !kept[0].endpoints_undone && !kept[0].namespace_deleted);
		// Failed reset must NOT have stripped endpoint denies during detach.
		assert!(fake.lock().endpoints.is_empty());

		// Subsequent watcher ticks and recovery MUST keep E3-M6 denied while its session is still
		// signed in and still mapped to compartment 2 (`InCompartmentDenied`).
		helper.watch_tick();
		assert_eq!(fake.lock().endpoints.last().map(String::as_str), Some("deny [S-1-5-21-1-2-3-1006@4] gone []"));

		// Re-attaching must be refused, and once reset succeeds, sweep resets mapping, strips
		// denies, deletes namespace, and removes the record.
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Refused { code: "attached", .. }));
		fake.lock().fail_reset_mapping = false;
		assert_eq!(helper.handle(OWNER, Request::Sweep), Response::Swept { ok: true, removed: vec!["E3-M6".into()] });
		assert_eq!(fake.lock().endpoints.last().map(String::as_str), Some("deny [] gone [S-1-5-21-1-2-3-1006]"));
		assert!((&memory).records().is_empty());
	}

	#[test]
	fn exact_session_compartment_check_resets_live_launch_even_with_stale_signed_out_record_on_same_session() {
		let fake = fake();
		fake.lock()
			.markers
			.insert("K7-A8".into(), Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1008".into()) });
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		// E3-M6 attaches on session 4 (comp 2), then signs out without detaching (stale !deleting record).
		helper.handle(OWNER, attach("E3-M6"));
		fake.lock().sessions.insert("E3-M6".into(), vec![]);
		// K7-A8 reuses session 4 and attaches (comp 3).
		fake.lock().sessions.insert("K7-A8".into(), vec![4]);
		assert_eq!(
			helper.handle(OWNER, attach("K7-A8")),
			Response::Attached {
				ok: true,
				compartment: 3,
				session_id: 4,
				job: None,
				launcher: None,
				end_with_owner: false
			}
		);
		// Detaching K7-A8 sees GetSessionCompartmentId(4) == 3 == K7-A8's compartment, so it resets
		// session 4 -> 1 cleanly despite E3-M6's stale !deleting record.
		fake.lock().calls.clear();
		assert_eq!(helper.handle(OWNER, Request::Detach { agent: "K7-A8".into() }), Response::Done { ok: true });
		assert_eq!(fake.lock().calls, ["map 4 -> 1", "stop relay 3", "delete ns-3"]);
		assert_eq!(fake.lock().mapped.get(&4), Some(&1));
	}

	#[test]
	fn end_connected_never_resurrects_a_detached_record() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, attach("E3-M6"));
		let (_, targets) = helper.enforce_service_for_restart(crate::endpoints::DNS_SERVICE).unwrap();
		assert_eq!(targets.len(), 1);
		// Launch detaches while connected_to was inspecting handles outside the lock.
		assert_eq!(helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }), Response::Done { ok: true });
		assert!((&memory).records().is_empty());
		// Late mark_ended must return false and never recreate the deleted record.
		assert!(!helper.mark_ended(&targets[0].agent, &targets[0].namespace, &targets[0].sid, "DNS restarted"));
		assert!((&memory).records().is_empty());
	}

	#[test]
	fn a_planners_launch_joins_its_group_before_sign_in_and_leaves_it_at_detach() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		let join = |agent: &str| Request::Join { agent: agent.into(), app_id: APP.into(), group: GROUP.into() };
		assert_eq!(
			helper.handle(OWNER, join("E3-M6")),
			Response::Joined { ok: true, sid: "S-1-5-21-1-2-3-2000".into() }
		);
		assert_eq!(fake.lock().calls, [format!("create group {GROUP}"), format!("add S-1-5-21-1-2-3-1006 to {GROUP}")]);
		// The same join again changes nothing.
		helper.handle(OWNER, join("E3-M6"));
		assert_eq!(fake.lock().calls.len(), 2);
		helper.handle(OWNER, attach("E3-M6"));
		fake.lock().calls.clear();
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		assert_eq!(fake.lock().calls[0], format!("remove S-1-5-21-1-2-3-1006 from {GROUP}"));
		assert!((&memory).groups()[0].members.is_empty());
		assert_eq!(helper.handle(OWNER, Request::Drop { group: GROUP.into() }), Response::Done { ok: true });
		assert!(fake.lock().calls.ends_with(&[format!("delete group {GROUP}")]));
	}

	#[test]
	fn detaching_stale_record_matches_group_member_by_sid_not_reused_name() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		let join = |agent: &str| Request::Join { agent: agent.into(), app_id: APP.into(), group: GROUP.into() };
		// Launch 1 (E3-M6, SID 1006) joins and attaches, then dies without detaching.
		helper.handle(OWNER, join("E3-M6"));
		helper.handle(OWNER, attach("E3-M6"));
		// Windows reuses E3-M6 for Launch 2 (SID 1009), which joins the Planner group.
		fake.lock()
			.markers
			.insert("E3-M6".into(), Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1009".into()) });
		fake.lock().sessions.insert("E3-M6".into(), vec![]);
		helper.handle(OWNER, join("E3-M6"));
		// Sweeping Launch 1's stale record detaches SID 1006 without stripping Launch 2 (SID 1009).
		fake.lock().calls.clear();
		assert_eq!(helper.handle(OWNER, Request::Sweep), Response::Swept { ok: true, removed: vec!["E3-M6".into()] });
		assert!(!fake.lock().calls.iter().any(|c| c.contains("remove S-1-5-21-1-2-3-1009")));
		assert_eq!((&memory).groups()[0].members, [("E3-M6".to_string(), "S-1-5-21-1-2-3-1009".to_string())]);
	}

	#[test]
	fn only_groups_the_helper_made_for_the_owner_are_joined_or_dropped() {
		let fake = fake();
		fake.lock().groups.insert(GROUP.into(), "S-1-5-21-9-9-9-500".into());
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		let join = Request::Join { agent: "E3-M6".into(), app_id: APP.into(), group: GROUP.into() };
		assert!(matches!(helper.handle(OWNER, join), Response::Refused { code: "not-chopin", .. }));
		assert_eq!(helper.handle(OWNER, Request::Drop { group: GROUP.into() }), Response::Done { ok: true });
		assert!(fake.lock().calls.is_empty());
		let stranger = Request::Join {
			agent: "Z9-Z9".into(),
			app_id: APP.into(),
			group: "chopin-0a1b2c3d-aaaaaaaaaaaaaaaa".into(),
		};
		assert!(matches!(helper.handle(OWNER, stranger), Response::Refused { code: "not-yours", .. }));
	}

	#[test]
	fn the_machines_endpoints_deny_an_attached_account_until_it_is_detached() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, attach("E3-M6"));
		assert_eq!(fake.lock().endpoints, ["deny [S-1-5-21-1-2-3-1006@4] gone []"]);
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		assert_eq!(fake.lock().endpoints[1], "deny [] gone [S-1-5-21-1-2-3-1006]");
	}

	#[test]
	fn an_attach_whose_endpoints_cant_be_closed_is_refused_and_undone() {
		// Transient failure on attach; undo succeeds and removes the record cleanly.
		let fake1 = fake();
		fake1.lock().fail_endpoints_once = true;
		let memory = Memory::default();
		let helper = Helper::new(&fake1, &memory, OWNER.into());
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Refused { code: "endpoints-failed", .. }));
		assert_eq!(
			fake1.lock().calls,
			[
				"create ns-0 -> 2",
				format!("relay 2 :53129 for {OWNER}").as_str(),
				"map 4 -> 2",
				"map 4 -> 1",
				"stop relay 2",
				"delete ns-0"
			]
		);
		assert!((&memory).records().is_empty());

		// Persistent failure on both attach and undo keeps the record pending until sweep retries.
		let fake2 = fake();
		fake2.lock().fail_endpoints = true;
		let memory2 = Memory::default();
		let helper2 = Helper::new(&fake2, &memory2, OWNER.into());
		assert!(matches!(helper2.handle(OWNER, attach("E3-M6")), Response::Refused { code: "endpoints-failed", .. }));
		let kept = (&memory2).records();
		assert_eq!(kept.len(), 1);
		assert!(kept[0].deleting && !kept[0].endpoints_undone && kept[0].namespace_deleted);
		fake2.lock().fail_endpoints = false;
		assert_eq!(helper2.handle(OWNER, Request::Sweep), Response::Swept { ok: true, removed: vec!["E3-M6".into()] });
		assert!((&memory2).records().is_empty());
	}

	#[test]
	fn status_lists_the_launches_the_helper_found_must_end_and_why() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, attach("E3-M6"));
		let record = (&memory).records().pop().unwrap();
		assert!(helper.mark_ended(
			&record.agent,
			&record.namespace,
			record.sid.as_deref().unwrap(),
			"The DNS service restarted."
		));
		assert_eq!(
			helper.handle(OWNER, Request::Status),
			Response::Status {
				ok: true,
				version: env!("CARGO_PKG_VERSION"),
				records: 1,
				leaving: vec![],
				ended: vec![Ended { agent: "E3-M6".into(), reason: "The DNS service restarted.".into(), code: None }],
				end_with_owner: false,
			}
		);
	}

	#[test]
	fn a_member_windows_wouldnt_take_out_is_kept_tried_again_and_listed_until_it_is() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, Request::Join { agent: "E3-M6".into(), app_id: APP.into(), group: GROUP.into() });
		fake.lock().refuse_removal = true;
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		let leaving = vec![Leaving { group: GROUP.into(), agent: "E3-M6".into() }];
		let Response::Status { leaving: listed, .. } = helper.handle(OWNER, Request::Status) else { panic!() };
		assert_eq!(listed, leaving);
		// The next sweep tries again; once Windows takes it out, it is no longer listed.
		helper.handle(OWNER, Request::Sweep);
		let Response::Status { leaving: listed, .. } = helper.handle(OWNER, Request::Status) else { panic!() };
		assert_eq!(listed, leaving);
		fake.lock().refuse_removal = false;
		helper.handle(OWNER, Request::Sweep);
		let Response::Status { leaving: listed, .. } = helper.handle(OWNER, Request::Status) else { panic!() };
		assert!(listed.is_empty());
		let removals = fake.lock().calls.iter().filter(|c| c.starts_with("remove S-1-5-21-1-2-3-1006")).count();
		assert_eq!(removals, 3);
	}

	#[test]
	fn a_member_joining_again_isnt_taken_out_by_its_earlier_refused_removal() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		let join =
			|| helper.handle(OWNER, Request::Join { agent: "E3-M6".into(), app_id: APP.into(), group: GROUP.into() });
		join();
		fake.lock().refuse_removal = true;
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		fake.lock().refuse_removal = false;
		join();
		helper.handle(OWNER, Request::Sweep);
		let Response::Status { leaving, .. } = helper.handle(OWNER, Request::Status) else { panic!() };
		assert!(leaving.is_empty());
		let removals = fake.lock().calls.iter().filter(|c| c.starts_with("remove S-1-5-21-1-2-3-1006")).count();
		assert_eq!(removals, 1);
	}

	#[test]
	fn a_new_account_given_a_deleted_ones_name_joins_and_the_old_one_is_taken_out() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		let join =
			|| helper.handle(OWNER, Request::Join { agent: "E3-M6".into(), app_id: APP.into(), group: GROUP.into() });
		join();
		// Its account is deleted with no detach, and Windows gives the name to a new account.
		fake.lock()
			.markers
			.insert("E3-M6".into(), Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1009".into()) });
		join();
		let calls = fake.lock().calls.clone();
		assert!(calls.iter().any(|c| c == &format!("add S-1-5-21-1-2-3-1009 to {GROUP}")), "{calls:?}");
		assert!(calls.iter().any(|c| c == &format!("remove S-1-5-21-1-2-3-1006 from {GROUP}")), "{calls:?}");
		// The new account stays a member through a sweep, since Windows records its SID for the name.
		helper.handle(OWNER, Request::Sweep);
		assert!(!fake.lock().calls.iter().any(|c| c.starts_with("remove S-1-5-21-1-2-3-1009")));
		let found = (&memory).groups().into_iter().find(|g| g.name == GROUP).unwrap();
		assert_eq!(found.members, [("E3-M6".to_string(), "S-1-5-21-1-2-3-1009".to_string())]);
	}

	#[test]
	fn a_sweep_takes_out_a_member_whose_name_windows_now_records_for_another_account() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, Request::Join { agent: "E3-M6".into(), app_id: APP.into(), group: GROUP.into() });
		fake.lock()
			.markers
			.insert("E3-M6".into(), Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1009".into()) });
		helper.handle(OWNER, Request::Sweep);
		assert!(fake.lock().calls.iter().any(|c| c == &format!("remove S-1-5-21-1-2-3-1006 from {GROUP}")));
		let found = (&memory).groups().into_iter().find(|g| g.name == GROUP).unwrap();
		assert!(found.members.is_empty() && found.leaving.is_empty());
	}

	#[test]
	fn concurrent_watcher_and_detach_never_readd_detached_deny_or_resurrect_record() {
		let fake = Arc::new(fake());
		let memory = Arc::new(Memory::default());
		let helper = Arc::new(Helper::new(fake.clone(), memory.clone(), OWNER.into()));

		for round in 0..40 {
			assert_eq!(
				helper.handle(OWNER, attach("E3-M6")),
				Response::Attached {
					ok: true,
					compartment: 2 + round,
					session_id: 4,
					job: None,
					launcher: None,
					end_with_owner: false
				}
			);
			let h_watch = helper.clone();
			let h_detach = helper.clone();
			let t1 = std::thread::spawn(move || {
				for _ in 0..10 {
					h_watch.watch_tick();
				}
			});
			let t2 = std::thread::spawn(move || {
				assert_eq!(
					h_detach.handle(OWNER, Request::Detach { agent: "E3-M6".into() }),
					Response::Done { ok: true }
				);
			});
			t1.join().unwrap();
			t2.join().unwrap();
			// After detach, no record may exist and the final enforce call for this round cannot
			// have re-added E3-M6 after its removal.
			assert!(memory.records().is_empty());
			let endpoints = fake.lock().endpoints.clone();
			let last_gone = endpoints.iter().rposition(|e| e.contains("gone [S-1-5-21-1-2-3-1006]")).unwrap();
			assert!(
				endpoints[last_gone + 1..].iter().all(|e| !e.contains("deny [S-1-5-21-1-2-3-1006")),
				"stale watcher re-added deny ACE after detach: {endpoints:?}"
			);
			fake.lock().endpoints.clear();
		}
	}

	fn launch(agent: &str, memory_mib: u32, cpus: u32) -> Request {
		Request::Attach {
			agent: agent.into(),
			app_id: APP.into(),
			proxy_port: 53129,
			secret: SECRET.into(),
			share: Some(Share { memory_mib, cpus }),
			kind: None,
			end_with_owner: false,
		}
	}

	const LAUNCHER: &str = "C:\\Program Files\\Chopin\\chopin-session-helper.exe";

	/// A second account of the owner's Chopin, signed in to session 6.
	fn another(fake: &Fake) {
		let mut s = fake.lock();
		s.markers
			.insert("K7-A8".into(), Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1007".into()) });
		s.sessions.insert("K7-A8".into(), vec![6]);
	}

	#[test]
	fn a_launch_given_a_share_has_a_job_its_record_names_and_what_its_session_runs_joins_it() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		let attached = Response::Attached {
			ok: true,
			compartment: 2,
			session_id: 4,
			job: Some("job1".into()),
			launcher: Some(LAUNCHER.into()),
			end_with_owner: false,
		};
		assert_eq!(helper.handle(OWNER, launch("E3-M6", 4096, 2)), attached);
		{
			let calls = &fake.lock().calls;
			assert_eq!(calls[0], "make job1 for S-1-5-21-1-2-3-1006 at 4096 MiB 1250");
			assert_eq!(calls[1], "create ns-0 -> 2");
		}
		assert_eq!(
			(&memory).records()[0].job,
			Some(Job { name: "job1".into(), share: Share { memory_mib: 4096, cpus: 2 }, kind: None })
		);
		// The same request again answers the same job, and makes none.
		assert_eq!(helper.handle(OWNER, launch("E3-M6", 4096, 2)), attached);
		assert_eq!(fake.lock().calls.iter().filter(|c| c.starts_with("make")).count(), 1);
		// The sweep keeps its session in it, until it is detached, which lets go of it.
		helper.job_tick();
		assert_eq!(fake.lock().calls.last().unwrap(), "sweep job1 S-1-5-21-1-2-3-1006@4");
		assert_eq!(helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }), Response::Done { ok: true });
		assert!(fake.lock().calls.contains(&"close job1".to_string()));
		// The sweep's next look finds nothing of it running: its record goes, its job's name with it.
		helper.job_tick();
		assert!((&memory).records().is_empty());
		assert!(fake.lock().calls.contains(&"release job1".to_string()));
		let swept = fake.lock().calls.len();
		helper.job_tick();
		assert_eq!(fake.lock().calls.len(), swept, "a detached launch is swept no more");
	}

	#[test]
	fn a_launch_whose_job_cant_be_made_or_whose_attach_fails_has_none_left() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		fake.lock().fail_job = true;
		assert!(matches!(helper.handle(OWNER, launch("E3-M6", 4096, 2)), Response::Refused { code: "job-failed", .. }));
		helper.job_tick();
		assert!((&memory).records().is_empty(), "no record is left of a job that wasn't made");
		fake.lock().fail_job = false;
		fake.lock().fail_relay = true;
		assert!(matches!(helper.handle(OWNER, launch("E3-M6", 4096, 2)), Response::Refused { .. }));
		assert!(fake.lock().calls.contains(&"close job2".to_string()));
	}

	#[test]
	fn a_chopins_launches_are_held_to_its_pool_together_and_make_room_before_another_joins() {
		let fake = fake();
		another(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		let pool = Request::Pool { app_id: APP.into(), pool: Pool { memory_mib: 6144, cpus: Some(4), shared: false } };
		assert_eq!(
			helper.handle(OWNER, pool.clone()),
			Response::Pooled { ok: true, memory_used: 0, launches: 0, shared_budget: false }
		);
		helper.handle(OWNER, launch("E3-M6", 4096, 2));
		fake.lock().job_memory.insert("job1".into(), 1024 * MIB);
		fake.lock().calls.clear();
		helper.handle(OWNER, launch("K7-A8", 4096, 2));
		// Of the pool's 6 GiB, 1 is used: the 5 left go 2.5 to each, so the first launch is lowered to
		// 3.5 GiB before the second's job is made at 2.5.
		{
			let calls = &fake.lock().calls;
			assert_eq!(calls[0], "hold job1 to 3584 MiB 1250");
			assert_eq!(calls[1], "make job2 for S-1-5-21-1-2-3-1007 at 2560 MiB 1250");
		}
		assert_eq!(
			helper.handle(OWNER, pool),
			Response::Pooled { ok: true, memory_used: 1024 * MIB, launches: 2, shared_budget: false }
		);
		// One leaving gives its room back to the other, at the next pool pass.
		helper.handle(OWNER, Request::Detach { agent: "K7-A8".into() });
		fake.lock().calls.clear();
		helper.pool_tick();
		assert_eq!(fake.lock().calls, ["hold job1 to 4096 MiB 1250"]);
		// A pool of fewer processors than the launches' shares scales them down alike.
		helper.handle(
			OWNER,
			Request::Pool { app_id: APP.into(), pool: Pool { memory_mib: 6144, cpus: Some(1), shared: false } },
		);
		assert_eq!(fake.lock().calls.last().unwrap(), "hold job1 to 4096 MiB 625");
	}

	/// A pool runner of 28 GiB, whose launches share it as one budget.
	fn shared_pool() -> Request {
		Request::Pool { app_id: APP.into(), pool: Pool { memory_mib: 28 * 1024, cpus: None, shared: true } }
	}

	/// A launch of a pool runner: its share the whole pool, and what it is.
	fn shared_launch(agent: &str, kind: Option<Kind>) -> Request {
		match launch(agent, 28 * 1024, 16) {
			Request::Attach { agent, app_id, proxy_port, secret, share, .. } => {
				Request::Attach { agent, app_id, proxy_port, secret, share, kind, end_with_owner: false }
			}
			_ => unreachable!(),
		}
	}

	/// A third account of the owner's Chopin, signed in to session 7.
	fn third(fake: &Fake) {
		let mut s = fake.lock();
		s.markers
			.insert("M2-N4".into(), Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1008".into()) });
		s.sessions.insert("M2-N4".into(), vec![7]);
	}

	fn ended_calls(fake: &Fake) -> Vec<String> {
		fake.lock().calls.iter().filter(|c| c.starts_with("end ")).cloned().collect()
	}

	#[test]
	fn a_pool_runners_planner_and_build_share_its_whole_budget_and_both_run_while_they_fit() {
		let fake = fake();
		another(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		assert_eq!(
			helper.handle(OWNER, shared_pool()),
			Response::Pooled { ok: true, memory_used: 0, launches: 0, shared_budget: true }
		);
		// The Planner alone may take the whole pool.
		helper.handle(OWNER, shared_launch("E3-M6", Some(Kind::Planner)));
		assert_eq!(fake.lock().calls[0], "make job1 for S-1-5-21-1-2-3-1006 at 28672 MiB weight 9");
		// A build joins beside it, using 2 GiB: the build may grow to all but the Planner's floor of
		// 4 GiB, and the Planner to the 4 GiB that leaves, the helper hearing of it 256 MiB before.
		fake.lock().job_memory.insert("job1".into(), 2048 * MIB);
		fake.lock().calls.clear();
		helper.handle(OWNER, shared_launch("K7-A8", Some(Kind::Build)));
		{
			let calls = &fake.lock().calls;
			assert_eq!(calls[0], "hold job1 to 4096 MiB weight 9 notice 3840");
			assert_eq!(calls[1], "make job2 for S-1-5-21-1-2-3-1007 at 24576 MiB weight 5 notice 24575");
		}
		// Planner 6 GiB and build 10: together 16 of 28, so both run. The build keeps clear of the
		// Planner's use and 512 MiB above it, which the Planner may grow into: the build's limit falls
		// before the Planner's rises.
		fake.lock().job_memory.insert("job1".into(), 6 * 1024 * MIB);
		fake.lock().job_memory.insert("job2".into(), 10 * 1024 * MIB);
		fake.lock().calls.clear();
		helper.pool_tick();
		helper.memory_event("job1", MemoryEvent::Notice);
		assert_eq!(
			fake.lock().calls,
			["hold job2 to 22016 MiB weight 5 notice 22015", "hold job1 to 6656 MiB weight 9 notice 6400"]
		);
		assert_eq!(
			helper.handle(OWNER, shared_pool()),
			Response::Pooled { ok: true, memory_used: 16 * 1024 * MIB, launches: 2, shared_budget: true }
		);
		// A build that passes its notice with room left to grow is given it, and isn't ended.
		fake.lock().job_memory.insert("job1".into(), 2048 * MIB);
		fake.lock().calls.clear();
		helper.memory_event("job2", MemoryEvent::Notice);
		assert_eq!(fake.lock().calls[1], "hold job2 to 24576 MiB weight 5 notice 24575");
		assert!(ended_calls(&fake).is_empty());
		assert!((&memory).records().iter().all(|r| r.ended.is_none()));
	}

	#[test]
	fn a_build_that_outgrows_the_room_its_planner_leaves_is_ended_whole_saying_why_and_never_the_planner() {
		let fake = fake();
		another(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, shared_pool());
		helper.handle(OWNER, shared_launch("E3-M6", Some(Kind::Planner)));
		helper.handle(OWNER, shared_launch("K7-A8", Some(Kind::Build)));
		// The Planner idle at 6 GiB, the build within 1 MiB of the 21.5 GiB it may have.
		fake.lock().job_memory.insert("job1".into(), 6 * 1024 * MIB);
		fake.lock().job_memory.insert("job2".into(), 22016 * MIB - MIB / 2);
		fake.lock().calls.clear();
		// The Planner passing its notice ends nothing while the pool fits.
		helper.memory_event("job1", MemoryEvent::Notice);
		assert!(ended_calls(&fake).is_empty());
		// The build passing its own, with no room left, is ended: its record says why first.
		helper.memory_event("job2", MemoryEvent::Notice);
		assert_eq!(ended_calls(&fake), ["end job2"]);
		let build = (&memory).records().into_iter().find(|r| r.agent == "K7-A8").unwrap();
		assert_eq!((build.ended.as_deref(), build.out_of_memory), (Some(OUT_OF_MEMORY), true));
		let Response::Status { ended, .. } = helper.handle(OWNER, Request::Status) else { panic!() };
		assert_eq!(
			ended,
			[Ended { agent: "K7-A8".into(), reason: OUT_OF_MEMORY.into(), code: Some(OUT_OF_MEMORY_CODE) }]
		);
		// Ended, it is held to what it uses, and never heard of or ended again.
		fake.lock().calls.clear();
		helper.pool_tick();
		helper.memory_event("job2", MemoryEvent::Limit);
		assert!(ended_calls(&fake).is_empty());
		assert!(fake.lock().calls.iter().all(|c| !c.starts_with("hold job2") || c.ends_with("22015 MiB weight 5")));
	}

	#[test]
	fn a_build_whose_limit_stopped_an_allocation_is_ended_and_a_launch_of_no_kind_never_is() {
		let fake = fake();
		another(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, shared_pool());
		helper.handle(OWNER, shared_launch("E3-M6", None));
		helper.handle(OWNER, shared_launch("K7-A8", Some(Kind::Build)));
		// While one launch is of no kind, the pool isn't said to share its budget.
		assert!(matches!(helper.handle(OWNER, shared_pool()), Response::Pooled { shared_budget: false, .. }));
		fake.lock().job_memory.insert("job2".into(), 4096 * MIB);
		// Its allocation failed: it ends, room left or not.
		helper.memory_event("job2", MemoryEvent::Limit);
		assert_eq!(ended_calls(&fake), ["end job2"]);
		// One the connector didn't say is a build may be the Planner: never ended, and the helper
		// needn't hear of it.
		fake.lock().calls.clear();
		helper.memory_event("job1", MemoryEvent::Limit);
		helper.memory_event("job1", MemoryEvent::Notice);
		assert!(ended_calls(&fake).is_empty());
		assert!(fake.lock().calls.iter().all(|c| !c.contains("notice")), "{:?}", fake.lock().calls);
	}

	#[test]
	fn a_planner_pressing_into_its_builds_room_ends_the_largest_build_at_once() {
		let fake = fake();
		another(&fake);
		third(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, shared_pool());
		helper.handle(OWNER, shared_launch("E3-M6", Some(Kind::Planner)));
		helper.handle(OWNER, shared_launch("K7-A8", Some(Kind::Build)));
		helper.handle(OWNER, shared_launch("M2-N4", Some(Kind::Build)));
		// Planner 12 GiB, builds 8 and 7.6: 27.6 of 28, inside the Planner's last 512 MiB.
		fake.lock().job_memory.insert("job1".into(), 12 * 1024 * MIB);
		fake.lock().job_memory.insert("job2".into(), 8 * 1024 * MIB);
		fake.lock().job_memory.insert("job3".into(), 7 * 1024 * MIB + 600 * MIB);
		// Where the build's end can't be recorded, it isn't ended: every end says why.
		memory.1.store(true, std::sync::atomic::Ordering::SeqCst);
		helper.memory_event("job1", MemoryEvent::Notice);
		assert!(ended_calls(&fake).is_empty());
		memory.1.store(false, std::sync::atomic::Ordering::SeqCst);
		// The larger build goes, and only it: the pool fits again.
		helper.memory_event("job1", MemoryEvent::Notice);
		assert_eq!(ended_calls(&fake), ["end job2"]);
		let ended: Vec<String> = (&memory).records().into_iter().filter(|r| r.out_of_memory).map(|r| r.agent).collect();
		assert_eq!(ended, ["K7-A8"]);
		// A job Windows wouldn't end still ends: its record says so, and the connector ends it.
		fake.lock().job_memory.insert("job1".into(), 20 * 1024 * MIB);
		fake.lock().refuse_end = true;
		fake.lock().calls.clear();
		helper.pool_tick();
		assert_eq!(ended_calls(&fake), ["end job3"]);
		let Response::Status { ended, .. } = helper.handle(OWNER, Request::Status) else { panic!() };
		assert_eq!(ended.len(), 2);
	}

	#[test]
	fn a_smaller_budget_that_leaves_a_build_holding_its_planners_floor_ends_the_build() {
		let fake = fake();
		another(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, shared_pool());
		helper.handle(OWNER, shared_launch("E3-M6", Some(Kind::Planner)));
		helper.handle(OWNER, shared_launch("K7-A8", Some(Kind::Build)));
		// In 28 GiB, a build of 20 GiB beside a Planner of 1 GiB leaves the Planner its 4 GiB floor.
		fake.lock().job_memory.insert("job1".into(), 1024 * MIB);
		fake.lock().job_memory.insert("job2".into(), 20 * 1024 * MIB);
		helper.pool_tick();
		assert!(ended_calls(&fake).is_empty());
		// Told 22 GiB, the build holds 2 GiB of the Planner's floor (a quarter of it, 4 GiB): it goes.
		let smaller = Pool { memory_mib: 22 * 1024, cpus: None, shared: true };
		fake.lock().calls.clear();
		helper.handle(OWNER, Request::Pool { app_id: APP.into(), pool: smaller });
		// In the same pass, once Windows has taken its memory back, the Planner may grow into the whole
		// pool, but the 1 MiB the ended build is held to.
		let calls = [
			"end job2",
			"hold job1 to 4096 MiB weight 9",
			"hold job2 to 1 MiB weight 5",
			"hold job1 to 22527 MiB weight 9",
		];
		assert_eq!(fake.lock().calls, calls);
	}

	#[test]
	fn a_planner_joining_a_pool_whose_builds_hold_its_floor_has_them_ended_before_its_job_is_made() {
		let fake = fake();
		another(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, shared_pool());
		helper.handle(OWNER, shared_launch("E3-M6", Some(Kind::Build)));
		// The build holds 26 of the pool's 28 GiB, as one can where the pool was larger before.
		fake.lock().job_memory.insert("job1".into(), 26 * 1024 * MIB);
		fake.lock().calls.clear();
		helper.handle(OWNER, shared_launch("K7-A8", Some(Kind::Planner)));
		let calls = fake.lock().calls.clone();
		let at = |call: &str| calls.iter().position(|c| c.starts_with(call)).unwrap_or_else(|| panic!("{calls:?}"));
		assert!(at("end job1") < at("make job2"), "{calls:?}");
		// It is made once Windows has taken the build's memory back, with all of the pool but the 1 MiB
		// the ended build is held to; never with what the build held.
		assert_eq!(calls[at("make job2")], "make job2 for S-1-5-21-1-2-3-1007 at 28671 MiB weight 9");
	}

	#[test]
	fn a_planner_isnt_made_while_the_builds_ended_to_make_room_for_it_still_hold_their_memory() {
		let fake = fake();
		another(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		// A build grew to 26 GiB in a pool of 32, which is then told 28: it holds 26 still, its limit too.
		let larger = Pool { memory_mib: 32 * 1024, cpus: None, shared: true };
		helper.handle(OWNER, Request::Pool { app_id: APP.into(), pool: larger });
		helper.handle(OWNER, shared_launch("E3-M6", Some(Kind::Build)));
		fake.lock().job_memory.insert("job1".into(), 26 * 1024 * MIB);
		helper.handle(OWNER, shared_pool());
		assert_eq!(fake.lock().calls.last().map(String::as_str), Some("hold job1 to 26624 MiB weight 5 notice 26623"));
		// Windows doesn't end the build's job: its memory stays.
		fake.lock().refuse_end = true;
		let refused = helper.handle(OWNER, shared_launch("K7-A8", Some(Kind::Planner)));
		assert!(
			matches!(&refused, Response::Refused { code: "job-failed", message, .. } if message.contains("try again")),
			"{refused:?}"
		);
		assert!(!fake.lock().calls.iter().any(|c| c.starts_with("make job2")));
		// Asked again while the build, ended already, still holds its memory: refused again, never made
		// with the 2 GiB the build leaves.
		third(&fake);
		let again = helper.handle(OWNER, shared_launch("M2-N4", Some(Kind::Planner)));
		assert!(matches!(&again, Response::Refused { code: "job-failed", .. }), "{again:?}");
		assert!(!fake.lock().calls.iter().any(|c| c.starts_with("make job3")));
		// Nor while Windows won't say what the ended build commits: that is no sign its memory went, and
		// it may commit all its limit lets it.
		fake.lock().job_memory.insert("job1".into(), 0);
		fake.lock().unread = Some("job1".into());
		fake.lock()
			.markers
			.insert("R7-S8".into(), Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1010".into()) });
		fake.lock().sessions.insert("R7-S8".into(), vec![10]);
		let unread = helper.handle(OWNER, shared_launch("R7-S8", Some(Kind::Planner)));
		assert!(matches!(&unread, Response::Refused { code: "job-failed", .. }), "{unread:?}");
		// Once Windows has taken it back, the Planner is made with the pool.
		fake.lock().unread = None;
		fake.lock().sessions.insert("M2-N4".into(), vec![8]);
		fake.lock()
			.markers
			.insert("P5-Q6".into(), Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1009".into()) });
		fake.lock().sessions.insert("P5-Q6".into(), vec![9]);
		helper.handle(OWNER, shared_launch("P5-Q6", Some(Kind::Planner)));
		let made = fake.lock().calls.iter().find(|c| c.starts_with("make job5")).cloned();
		assert_eq!(made.as_deref(), Some("make job5 for S-1-5-21-1-2-3-1009 at 28671 MiB weight 9"));
	}

	#[test]
	fn a_planner_isnt_made_below_its_floor_while_a_build_whose_end_couldnt_be_recorded_runs() {
		let fake = fake();
		another(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, shared_pool());
		helper.handle(OWNER, shared_launch("E3-M6", Some(Kind::Build)));
		fake.lock().job_memory.insert("job1".into(), 26 * 1024 * MIB);
		// Its end can't be recorded, so it isn't ended, and holds the Planner's floor still.
		memory.1.store(true, std::sync::atomic::Ordering::SeqCst);
		let refused = helper.handle(OWNER, shared_launch("K7-A8", Some(Kind::Planner)));
		assert!(matches!(&refused, Response::Refused { code: "job-failed", .. }), "{refused:?}");
		assert!(ended_calls(&fake).is_empty());
		assert!(!fake.lock().calls.iter().any(|c| c.starts_with("make job2")));
	}

	#[test]
	fn a_pool_isnt_said_to_share_its_budget_while_a_launch_no_job_holds_runs() {
		let fake = fake();
		another(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, shared_launch("E3-M6", Some(Kind::Planner)));
		helper.handle(OWNER, attach("K7-A8"));
		assert!(matches!(helper.handle(OWNER, shared_pool()), Response::Pooled { shared_budget: false, .. }));
		helper.handle(OWNER, Request::Detach { agent: "K7-A8".into() });
		assert!(matches!(helper.handle(OWNER, shared_pool()), Response::Pooled { shared_budget: true, .. }));
	}

	#[test]
	fn a_limit_windows_took_only_some_of_is_lowered_from_where_it_may_be_before_another_rises() {
		let fake = fake();
		another(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, shared_pool());
		helper.handle(OWNER, shared_launch("E3-M6", Some(Kind::Planner)));
		helper.handle(OWNER, shared_launch("K7-A8", Some(Kind::Build)));
		// A Planner of 3.5 GiB: 4 GiB for it, 24 for the build.
		fake.lock().job_memory.insert("job1".into(), 3584 * MIB);
		helper.pool_tick();
		// It grows to 4 GiB: the build falls to 23.5, and the Planner's rise to 4.5 is taken only partly.
		fake.lock().job_memory.insert("job1".into(), 4096 * MIB);
		fake.lock().partly_holds = Some("job1".into());
		fake.lock().calls.clear();
		helper.pool_tick();
		assert_eq!(
			fake.lock().calls,
			["hold job2 to 24064 MiB weight 5 notice 24063", "hold job1 to 4608 MiB weight 9 notice 4352"]
		);
		// Back to 3.5 GiB: the Planner may hold 4.5 GiB still, so it is lowered to 4 before the build
		// rises to 24, and together they never pass the pool's 28.
		fake.lock().job_memory.insert("job1".into(), 3584 * MIB);
		fake.lock().calls.clear();
		helper.pool_tick();
		assert_eq!(
			fake.lock().calls,
			["hold job1 to 4096 MiB weight 9 notice 3840", "hold job2 to 24576 MiB weight 5 notice 24575"]
		);
	}

	#[test]
	fn a_build_that_fits_is_never_ended_because_windows_wouldnt_say_what_its_planner_commits() {
		let fake = fake();
		another(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, shared_pool());
		helper.handle(OWNER, shared_launch("E3-M6", Some(Kind::Planner)));
		helper.handle(OWNER, shared_launch("K7-A8", Some(Kind::Build)));
		// A Planner of 1 GiB, its limit 4, and a build of 23.75 GiB, inside the 24 it may have.
		fake.lock().job_memory.insert("job1".into(), 1024 * MIB);
		fake.lock().job_memory.insert("job2".into(), 24_320 * MIB);
		helper.pool_tick();
		// Windows won't say what the Planner commits: taken at its 4 GiB limit, the build would be over
		// the room it leaves, but that is no measure, so nothing is ended, and no limit rises.
		fake.lock().unread = Some("job1".into());
		fake.lock().calls.clear();
		helper.pool_tick();
		helper.memory_event("job2", MemoryEvent::Notice);
		assert!(ended_calls(&fake).is_empty());
		assert!((&memory).records().iter().all(|r| r.ended.is_none()));
		// Nor is any limit moved on that guess: each job keeps the limit it has.
		assert!(fake.lock().calls.is_empty(), "{:?}", fake.lock().calls);
	}

	#[test]
	fn a_launch_joining_waits_once_for_whatever_windows_is_slow_to_say_never_twice() {
		let fake = fake();
		another(&fake);
		third(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, shared_pool());
		helper.handle(OWNER, shared_launch("E3-M6", Some(Kind::Planner)));
		helper.handle(OWNER, shared_launch("K7-A8", Some(Kind::Build)));
		// The Planner grew to 10 GiB while the build holds 17.6: the build must go as another joins, and
		// Windows neither ends it nor says what it commits once ended.
		fake.lock().job_memory.insert("job1".into(), 10 * 1024 * MIB);
		fake.lock().job_memory.insert("job2".into(), 17 * 1024 * MIB + 600 * MIB);
		fake.lock().refuse_end = true;
		fake.lock().unread_once_ended = true;
		fake.lock().calls.clear();
		let started = std::time::Instant::now();
		let refused = helper.handle(OWNER, shared_launch("M2-N4", Some(Kind::Build)));
		assert!(matches!(&refused, Response::Refused { code: "job-failed", .. }), "{refused:?}");
		assert!(started.elapsed() < JOINING_WAIT + std::time::Duration::from_secs(2), "{:?}", started.elapsed());
	}

	#[test]
	fn a_pool_is_said_to_share_its_budget_only_once_a_pass_has_held_its_jobs_to_it() {
		let fake = fake();
		another(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		let apart = Pool { memory_mib: 28 * 1024, cpus: None, shared: false };
		helper.handle(OWNER, Request::Pool { app_id: APP.into(), pool: apart });
		helper.handle(OWNER, shared_launch("E3-M6", Some(Kind::Planner)));
		helper.handle(OWNER, shared_launch("K7-A8", Some(Kind::Build)));
		// Told to share it while Windows won't say what the build commits: no limit moves, so the
		// launches aren't held to one budget yet, and the answer doesn't say they are.
		fake.lock().unread = Some("job2".into());
		fake.lock().calls.clear();
		assert!(matches!(helper.handle(OWNER, shared_pool()), Response::Pooled { shared_budget: false, .. }));
		assert!(fake.lock().calls.is_empty(), "{:?}", fake.lock().calls);
		// Told again once it says: they are.
		fake.lock().unread = None;
		assert!(matches!(helper.handle(OWNER, shared_pool()), Response::Pooled { shared_budget: true, .. }));
		// And a smaller pool, not yet held for the same reason, isn't said to be shared either.
		fake.lock().unread = Some("job2".into());
		let smaller = Pool { memory_mib: 20 * 1024, cpus: None, shared: true };
		let answer = helper.handle(OWNER, Request::Pool { app_id: APP.into(), pool: smaller });
		assert!(matches!(answer, Response::Pooled { shared_budget: false, .. }), "{answer:?}");
	}

	#[test]
	fn a_pool_a_pass_left_half_set_isnt_said_to_be_shared_until_one_sets_it_whole() {
		let fake = fake();
		another(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, shared_pool());
		helper.handle(OWNER, shared_launch("E3-M6", Some(Kind::Planner)));
		helper.handle(OWNER, shared_launch("K7-A8", Some(Kind::Build)));
		assert!(matches!(helper.handle(OWNER, shared_pool()), Response::Pooled { shared_budget: true, .. }));
		// Told 32 GiB, Windows takes the build's larger limit and refuses the rest of it.
		fake.lock().partly_holds = Some("job2".into());
		let larger = Pool { memory_mib: 32 * 1024, cpus: None, shared: true };
		let refused = helper.handle(OWNER, Request::Pool { app_id: APP.into(), pool: larger });
		assert!(matches!(refused, Response::Refused { code: "pool-failed", .. }), "{refused:?}");
		// Told 28 again while a read fails: no limit moves, and the jobs may be held to neither pool.
		fake.lock().unread = Some("job1".into());
		assert!(matches!(helper.handle(OWNER, shared_pool()), Response::Pooled { shared_budget: false, .. }));
		// Once a pass sets them whole, they are.
		fake.lock().unread = None;
		assert!(matches!(helper.handle(OWNER, shared_pool()), Response::Pooled { shared_budget: true, .. }));
	}

	#[test]
	fn a_joining_planner_is_given_its_share_from_the_whole_reading_it_waited_for() {
		let fake = fake();
		another(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, shared_pool());
		helper.handle(OWNER, shared_launch("E3-M6", Some(Kind::Build)));
		fake.lock().job_memory.insert("job1".into(), 10 * 1024 * MIB);
		helper.pool_tick();
		// While Windows doesn't say, the build grows to 25 GiB, past the 24 the Planner's floor leaves.
		fake.lock().job_memory.insert("job1".into(), 25 * 1024 * MIB);
		fake.lock().unread = Some("job1".into());
		fake.lock().unread_reads = 3;
		fake.lock().calls.clear();
		helper.handle(OWNER, shared_launch("K7-A8", Some(Kind::Planner)));
		// The whole reading it waited for ends the build, and the Planner is made with the pool.
		let calls = fake.lock().calls.clone();
		let at = |call: &str| calls.iter().position(|c| c.starts_with(call)).unwrap_or_else(|| panic!("{calls:?}"));
		assert!(at("end job1") < at("make job2"), "{calls:?}");
		assert_eq!(calls[at("make job2")], "make job2 for S-1-5-21-1-2-3-1007 at 28671 MiB weight 9");
	}

	#[test]
	fn what_windows_says_of_a_jobs_memory_changes_nothing_in_a_pool_that_doesnt_share_its_budget() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		let pool = Request::Pool { app_id: APP.into(), pool: Pool { memory_mib: 6144, cpus: None, shared: false } };
		assert_eq!(
			helper.handle(OWNER, pool),
			Response::Pooled { ok: true, memory_used: 0, launches: 0, shared_budget: false }
		);
		helper.handle(OWNER, shared_launch("E3-M6", Some(Kind::Build)));
		fake.lock().job_memory.insert("job1".into(), 6144 * MIB);
		fake.lock().calls.clear();
		helper.memory_event("job1", MemoryEvent::Limit);
		helper.memory_event("job9", MemoryEvent::Limit);
		assert!(fake.lock().calls.is_empty());
	}

	#[test]
	fn a_helper_that_started_again_holds_live_launches_jobs_again_and_ends_none() {
		let fake = fake();
		let memory = Memory::default();
		Helper::new(&fake, &memory, OWNER.into()).handle(OWNER, launch("E3-M6", 4096, 2));
		fake.lock().calls.clear();
		let again = Helper::new(&fake, &memory, OWNER.into());
		again.recover().unwrap();
		{
			let calls = &fake.lock().calls;
			assert_eq!(calls[0], "adopt job1 for S-1-5-21-1-2-3-1006 at 4096 MiB 1250");
			assert!(!calls.iter().any(|c| c.starts_with("close")), "{calls:?}");
		}
		// Its job keeps the limits its pool gave it until the helper is told the pool again.
		fake.lock().calls.clear();
		again.pool_tick();
		assert!(fake.lock().calls.is_empty());
		again.handle(
			OWNER,
			Request::Pool { app_id: APP.into(), pool: Pool { memory_mib: 3072, cpus: None, shared: false } },
		);
		assert_eq!(fake.lock().calls, ["hold job1 to 3072 MiB 1250"]);
		// One whose job can't be held again is detached, as one whose relay can't start is.
		fake.lock().fail_job = true;
		fake.lock().calls.clear();
		Helper::new(&fake, &memory, OWNER.into()).recover().unwrap();
		assert!(fake.lock().calls.contains(&"close job1".to_string()));
	}

	#[test]
	fn an_ended_launchs_record_stays_and_its_processes_are_ended_until_none_runs() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, launch("E3-M6", 4096, 2));
		// Its session's stop left a process of its account.
		fake.lock().running.push((7, "S-1-5-21-1-2-3-1006".into()));
		assert_eq!(helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }), Response::Done { ok: true });
		assert!((&memory).records()[0].deleting, "its record goes only once nothing of it runs");
		// Every sweep ends what of its account runs, wherever it runs, its job let go of.
		fake.lock().calls.clear();
		helper.job_tick();
		assert_eq!(fake.lock().calls, ["sweep job1 S-1-5-21-1-2-3-1006@4 ending"], "its job's name is kept");
		// A helper that started again keeps it, and goes on ending what runs.
		Helper::new(&fake, &memory, OWNER.into()).recover().unwrap();
		assert_eq!((&memory).records().len(), 1);
		// Once nothing of it runs, the next sweep removes it, and lets go of its job's name.
		fake.lock().running.clear();
		helper.job_tick();
		assert!((&memory).records().is_empty());
		assert!(fake.lock().calls.contains(&"release job1".to_string()));
		fake.lock().calls.clear();
		helper.job_tick();
		assert!(fake.lock().calls.is_empty());
	}

	#[test]
	fn a_helper_that_died_between_a_launchs_record_and_its_job_leaves_no_job_unnamed() {
		let fake = fake();
		let memory = Memory::default();
		// Recorded with its job's name, the job perhaps made, the attach never finished.
		(&memory)
			.create(&Record {
				agent: "E3-M6".into(),
				owner: OWNER.into(),
				app_id: APP.into(),
				proxy_port: 53129,
				secret: SECRET.into(),
				secret_unreadable: false,
				secret_on_disk: false,
				namespace: "ns-9".into(),
				session: 4,
				sid: Some("S-1-5-21-1-2-3-1006".into()),
				compartment: None,
				ended: None,
				out_of_memory: false,
				attached: false,
				deleting: false,
				endpoints_undone: true,
				namespace_deleted: false,
				job: Some(Job { name: "job9".into(), share: Share { memory_mib: 4096, cpus: 2 }, kind: None }),
				end_with_owner: false,
			})
			.unwrap();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.recover().unwrap();
		helper.job_tick();
		assert!((&memory).records().is_empty());
		assert!(fake.lock().calls.contains(&"release job9".to_string()), "{:?}", fake.lock().calls);
	}

	#[test]
	fn a_look_at_the_machines_processes_that_fails_lets_nothing_go() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, launch("E3-M6", 4096, 2));
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		// Windows won't list them: nothing is swept, and the record and its job's name are kept.
		fake.lock().unlisted = true;
		fake.lock().calls.clear();
		helper.job_tick();
		assert!(fake.lock().calls.is_empty());
		assert_eq!((&memory).records().len(), 1);
		fake.lock().unlisted = false;
		helper.job_tick();
		assert!((&memory).records().is_empty());
	}

	#[test]
	fn a_helper_that_started_again_changes_its_pool_from_the_limits_its_jobs_hold() {
		let fake = fake();
		another(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, launch("E3-M6", 4096, 2));
		helper.handle(OWNER, launch("K7-A8", 4096, 2));
		// Its jobs outlived it, held by the pool it knew to 2.5 and 3.5 GiB, using 2 and 1.
		{
			let mut s = fake.lock();
			s.kept.insert("job1".into(), Limits { memory: 2560 * MIB, cpu: Cpu::Rate(1250), notice: None });
			s.kept.insert("job2".into(), Limits { memory: 3584 * MIB, cpu: Cpu::Rate(1250), notice: None });
			s.job_memory.insert("job1".into(), 2048 * MIB);
			s.job_memory.insert("job2".into(), 1024 * MIB);
		}
		let again = Helper::new(&fake, &memory, OWNER.into());
		again.recover().unwrap();
		fake.lock().calls.clear();
		// Told the pool of 6 GiB again: the first is to rise to 3.5, the second to fall to 2.5. The
		// second falls first, so they never pass the pool together.
		again.handle(
			OWNER,
			Request::Pool { app_id: APP.into(), pool: Pool { memory_mib: 6144, cpus: None, shared: false } },
		);
		assert_eq!(fake.lock().calls, ["hold job2 to 2560 MiB 1250", "hold job1 to 3584 MiB 1250"]);
	}

	#[test]
	fn the_pipe_is_answered_while_a_sweep_works_through_the_machines_processes() {
		let fake = Arc::new(fake());
		let memory = Arc::new(Memory::default());
		let helper = Arc::new(Helper::new(fake.clone(), memory.clone(), OWNER.into()));
		helper.handle(OWNER, launch("E3-M6", 4096, 2));
		let gate = Arc::new(std::sync::Barrier::new(2));
		fake.lock().gate = Some(gate.clone());
		let sweeping = {
			let helper = helper.clone();
			std::thread::spawn(move || helper.job_tick())
		};
		while !fake.lock().calls.iter().any(|c| c == "sweeping") {
			std::thread::sleep(std::time::Duration::from_millis(1));
		}
		// The sweep is under way, and requests on the pipe are answered meanwhile.
		let (said, heard) = std::sync::mpsc::channel();
		{
			let helper = helper.clone();
			std::thread::spawn(move || {
				let _ = said.send(helper.handle(OWNER, Request::Status));
				let _ = said.send(helper.handle(
					OWNER,
					Request::Pool { app_id: APP.into(), pool: Pool { memory_mib: 8192, cpus: None, shared: false } },
				));
			});
		}
		let wait = std::time::Duration::from_secs(5);
		assert!(matches!(heard.recv_timeout(wait), Ok(Response::Status { .. })), "the pipe waited on the sweep");
		assert!(matches!(heard.recv_timeout(wait), Ok(Response::Pooled { .. })), "the pipe waited on the sweep");
		gate.wait();
		sweeping.join().unwrap();
	}

	#[test]
	fn an_ending_launch_whose_processes_a_pass_ends_is_forgotten_only_once_a_later_look_finds_none() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, launch("E3-M6", 4096, 2));
		fake.lock().running.push((7, "S-1-5-21-1-2-3-1006".into()));
		fake.lock().ends = true;
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		// This pass ends what ran, which may have started more since the list was taken: kept.
		helper.job_tick();
		assert!(fake.lock().running.is_empty());
		assert_eq!((&memory).records().len(), 1);
		assert!(!fake.lock().calls.contains(&"release job1".to_string()));
		// The next pass's list holds nothing of it: forgotten, and its job's name let go of.
		helper.job_tick();
		assert!((&memory).records().is_empty());
		assert!(fake.lock().calls.contains(&"release job1".to_string()));
	}

	const AGENT: &str = "S-1-5-21-1-2-3-1006";

	/// The process that attached a launch with `endWithOwner`, as the pipe hands it over: exited or not, and its id.
	#[derive(Default)]
	struct Process(std::sync::atomic::AtomicBool, u32);
	impl Owner for Process {
		fn exited(&self) -> bool {
			self.0.load(std::sync::atomic::Ordering::SeqCst)
		}
		fn id(&self) -> u32 {
			self.1
		}
		fn handle(&self) -> usize {
			0
		}
	}

	fn owned(agent: &str) -> Request {
		match attach(agent) {
			Request::Attach { agent, app_id, proxy_port, secret, share, kind, .. } => {
				Request::Attach { agent, app_id, proxy_port, secret, share, kind, end_with_owner: true }
			}
			_ => unreachable!(),
		}
	}

	/// Where in `calls` the first call that starts with `start` is.
	fn at(calls: &[String], start: &str) -> usize {
		calls.iter().position(|call| call.starts_with(start)).unwrap_or_else(|| panic!("no {start} in {calls:?}"))
	}

	/// A helper whose owner watch runs, as the service's does once its threads are up.
	fn watching<'a>(fake: &'a Fake, memory: &'a Memory) -> Helper<&'a Fake, &'a Memory> {
		let helper = Helper::new(fake, memory, OWNER.into());
		helper.set_owner_thread(0, true);
		helper.set_owner_thread(1, true);
		helper
	}

	/// What the watch does when `owner` has exited: hands its launch over, then the ender's pass.
	fn exits(helper: &Helper<&Fake, &Memory>, agent: &str, owner: &Arc<dyn Owner>) {
		helper.owner_ended(agent, owner);
		helper.end_pending();
	}

	#[test]
	fn a_launch_attached_with_end_with_owner_ends_every_process_of_its_account_then_detaches_when_its_owner_exits() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		let process: Arc<dyn Owner> = Arc::new(Process::default());
		assert!(matches!(
			helper.handle_from(OWNER, Some(process.clone()), owned("E3-M6")),
			Response::Attached { ok: true, end_with_owner: true, job: None, .. }
		));
		assert!((&memory).records()[0].end_with_owner);
		assert_eq!(helper.watched_owners().len(), 1);
		// What the launch runs, in no job, and something else's, which is left alone.
		fake.lock().running.extend([(7, AGENT.into()), (8, AGENT.into()), (9, OWNER.into())]);
		fake.lock().ends = true;
		fake.lock().calls.clear();
		exits(&helper, "E3-M6", &process);
		let calls = fake.lock().calls.clone();
		// Its relay first, then every process of the account, and only then the session's mapping.
		assert!(at(&calls, "stop relay 2") < at(&calls, &format!("sweep  {AGENT}@4 ending")), "{calls:?}");
		assert!(at(&calls, &format!("sweep  {AGENT}@4 ending")) < at(&calls, "map 4 -> 1"), "{calls:?}");
		assert!(at(&calls, "map 4 -> 1") < at(&calls, "delete ns-0"), "{calls:?}");
		assert_eq!(fake.lock().running, vec![(9, OWNER.to_string())]);
		assert!(helper.watched_owners().is_empty());
		assert_eq!((&memory).owner_ended().unwrap(), vec![AGENT.to_string()]);
		// It's never attached again this boot, with or without its owner.
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Refused { code: "owner-ended", .. }));
	}

	#[test]
	fn an_attach_answers_the_session_it_recorded_and_refuses_an_account_in_no_session_or_two() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		let Response::Attached { session_id, .. } = helper.handle(OWNER, attach("E3-M6")) else {
			panic!("not attached")
		};
		let record = (&memory).records().remove(0);
		assert_eq!(session_id, record.session);
		assert_eq!(session_id, 4);
		assert!(fake.lock().calls.contains(&"map 4 -> 2".to_string()), "the session mapped to its compartment");
		// Asked again, it answers what it recorded, never a session looked up again.
		fake.lock().sessions.insert("E3-M6".into(), vec![9]);
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Attached { session_id: 4, .. }));
		for sessions in [vec![], vec![6, 7]] {
			fake.lock().markers.insert(
				"F4-N7".into(),
				Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1007".into()) },
			);
			fake.lock().sessions.insert("F4-N7".into(), sessions.clone());
			assert!(
				matches!(helper.handle(OWNER, attach("F4-N7")), Response::Refused { .. }),
				"an account in sessions {sessions:?}"
			);
		}
	}

	#[test]
	fn a_launch_whose_account_still_runs_stays_isolated_and_is_tried_again_until_it_stops() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		let process: Arc<dyn Owner> = Arc::new(Process::default());
		helper.handle_from(OWNER, Some(process.clone()), owned("E3-M6"));
		// A process Windows won't end yet.
		fake.lock().running.push((7, AGENT.into()));
		fake.lock().calls.clear();
		exits(&helper, "E3-M6", &process);
		let calls = fake.lock().calls.clone();
		// The relay stops, the session keeps its compartment and its endpoints' denies, and the launch stays.
		assert!(calls.contains(&"stop relay 2".to_string()), "{calls:?}");
		assert!(!calls.iter().any(|call| call.starts_with("map 4 ") || call.starts_with("delete ")), "{calls:?}");
		let record = (&memory).records().remove(0);
		assert!(record.attached && !record.deleting);
		assert_eq!((&memory).owner_ended().unwrap(), vec![AGENT.to_string()]);
		// Once it stops, the next pass detaches it.
		fake.lock().ends = true;
		helper.end_pending();
		assert!(fake.lock().calls.contains(&"map 4 -> 1".to_string()));
		assert!((&memory).records().iter().all(|r| r.deleting));
	}

	#[test]
	fn a_launch_whose_end_couldnt_be_kept_stays_isolated_and_is_tried_again() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		let process: Arc<dyn Owner> = Arc::new(Process::default());
		let said = helper.handle_from(OWNER, Some(process.clone()), owned("E3-M6"));
		assert!(matches!(said, Response::Attached { ok: true, .. }), "{said:?}");
		fake.lock().running.push((7, AGENT.into()));
		fake.lock().ends = true;
		// The store won't keep the account's end: nothing is ended or detached, as a new attach could take it after.
		memory.3.store(true, std::sync::atomic::Ordering::SeqCst);
		fake.lock().calls.clear();
		exits(&helper, "E3-M6", &process);
		assert!(!fake.lock().calls.iter().any(|call| call.starts_with("map 4 ")), "{:?}", fake.lock().calls);
		assert!(!(&memory).records()[0].deleting);
		// Nor is any account attached while the helper can't read which ones ended.
		fake.lock()
			.markers
			.insert("F4-N7".into(), Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1007".into()) });
		fake.lock().sessions.insert("F4-N7".into(), vec![6]);
		assert!(matches!(
			helper.handle_from(OWNER, Some(Arc::new(Process::default())), owned("F4-N7")),
			Response::Refused { code: "state-unreadable", .. }
		));
		memory.3.store(false, std::sync::atomic::Ordering::SeqCst);
		helper.end_pending();
		assert!(fake.lock().calls.contains(&"map 4 -> 1".to_string()));
		assert_eq!((&memory).owner_ended().unwrap(), vec![AGENT.to_string()]);
	}

	#[test]
	fn an_owner_that_exits_ends_only_the_launch_it_attached_never_one_attached_under_its_name_since() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		let first: Arc<dyn Owner> = Arc::new(Process::default());
		helper.handle_from(OWNER, Some(first.clone()), owned("E3-M6"));
		// Its launcher detaches it, it's forgotten, and the name is attached again by another launcher.
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		helper.job_tick();
		assert!((&memory).records().is_empty());
		let second: Arc<dyn Owner> = Arc::new(Process::default());
		assert!(matches!(
			helper.handle_from(OWNER, Some(second.clone()), owned("E3-M6")),
			Response::Attached { ok: true, end_with_owner: true, .. }
		));
		fake.lock().running.push((7, AGENT.into()));
		fake.lock().ends = true;
		fake.lock().calls.clear();
		// The first launcher's exit, seen late: the second's launch runs on, still watched.
		exits(&helper, "E3-M6", &first);
		assert!(fake.lock().calls.is_empty(), "{:?}", fake.lock().calls);
		assert!(helper.watched_owners().iter().any(|(_, w)| Arc::ptr_eq(&w.owner, &second)));
		assert!((&memory).owner_ended().unwrap().is_empty());
	}

	#[test]
	fn a_detach_that_fails_keeps_the_launch_watched() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		helper.handle_from(OWNER, Some(Arc::new(Process::default())), owned("E3-M6"));
		memory.1.store(true, std::sync::atomic::Ordering::SeqCst);
		assert!(matches!(
			helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }),
			Response::Refused { code: "detach-pending", .. }
		));
		assert_eq!(helper.watched_owners().len(), 1);
		memory.1.store(false, std::sync::atomic::Ordering::SeqCst);
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		assert!(helper.watched_owners().is_empty());
	}

	#[test]
	fn a_launcher_or_a_sweep_detaching_a_launch_that_ends_with_its_owner_waits_for_its_account_to_run_nothing() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		helper.handle_from(OWNER, Some(Arc::new(Process::default())), owned("E3-M6"));
		// A process of its account outside its session, which Windows won't end yet.
		fake.lock().running.push((7, AGENT.into()));
		fake.lock().calls.clear();
		assert!(matches!(
			helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }),
			Response::Refused { code: "detach-pending", .. }
		));
		assert!(!fake.lock().calls.iter().any(|call| call.starts_with("map 4 ")), "{:?}", fake.lock().calls);
		assert!(!(&memory).records()[0].deleting);
		// Its session gone, a sweep doesn't detach it either: it's left for the end.
		fake.lock().sessions.insert("E3-M6".into(), vec![]);
		assert!(
			!matches!(helper.handle(OWNER, Request::Sweep), Response::Swept { ref removed, .. } if !removed.is_empty())
		);
		assert!(!fake.lock().calls.iter().any(|call| call.starts_with("map 4 ")), "{:?}", fake.lock().calls);
		// Once its account runs nothing, the next pass detaches it; a launcher's own detach records no end.
		fake.lock().ends = true;
		helper.end_pending();
		assert!(fake.lock().calls.contains(&"map 4 -> 1".to_string()));
		assert!((&memory).owner_ended().unwrap().is_empty());
	}

	#[test]
	fn an_owner_exit_is_seen_through_and_its_relay_stops_at_once_while_another_ends() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		let first: Arc<dyn Owner> = Arc::new(Process::default());
		helper.handle_from(OWNER, Some(first.clone()), owned("E3-M6"));
		fake.lock()
			.markers
			.insert("F4-N7".into(), Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1007".into()) });
		fake.lock().sessions.insert("F4-N7".into(), vec![6]);
		let second: Arc<dyn Owner> = Arc::new(Process(Default::default(), 2));
		helper.handle_from(OWNER, Some(second.clone()), owned("F4-N7"));
		// The first launch's account won't end; both owners exit.
		fake.lock().running.push((7, AGENT.into()));
		fake.lock().calls.clear();
		helper.owner_ended("E3-M6", &first);
		helper.owner_ended("F4-N7", &second);
		// Both relays stop as the exits are handed over, before any end is tried.
		let calls = fake.lock().calls.clone();
		assert_eq!(calls, vec!["stop relay 2".to_string(), "stop relay 3".to_string()]);
		// A repeated attach of a launch on its way to its end is refused, even by the process that attached it.
		assert!(matches!(
			helper.handle_from(OWNER, Some(first), owned("E3-M6")),
			Response::Refused { code: "attached", .. }
		));
	}

	#[test]
	fn a_record_the_store_doesnt_show_keeps_its_end_pending_until_the_store_says_it_isnt_there() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		let process: Arc<dyn Owner> = Arc::new(Process::default());
		helper.handle_from(OWNER, Some(process.clone()), owned("E3-M6"));
		fake.lock().ends = true;
		fake.lock().calls.clear();
		// The records can't be read when the end comes: nothing is done with, and nothing let go of, but its relay stops.
		memory.2.store(true, std::sync::atomic::Ordering::SeqCst);
		exits(&helper, "E3-M6", &process);
		assert!(fake.lock().calls.iter().any(|call| call.starts_with("stop relay ")), "{:?}", fake.lock().calls);
		memory.2.store(false, std::sync::atomic::Ordering::SeqCst);
		assert!(!fake.lock().calls.iter().any(|call| call.starts_with("map 4 ")), "{:?}", fake.lock().calls);
		// Readable again: the next pass ends it.
		helper.end_pending();
		assert!(fake.lock().calls.contains(&"map 4 -> 1".to_string()));
		assert_eq!((&memory).owner_ended().unwrap(), vec![AGENT.to_string()]);
	}

	#[test]
	fn a_repeated_attach_of_a_launch_that_ends_with_its_owner_is_the_same_only_from_that_process() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		helper.handle_from(OWNER, Some(Arc::new(Process(Default::default(), 41))), owned("E3-M6"));
		assert!(matches!(
			helper.handle_from(OWNER, Some(Arc::new(Process(Default::default(), 41))), owned("E3-M6")),
			Response::Attached { ok: true, end_with_owner: true, .. }
		));
		assert!(matches!(
			helper.handle_from(OWNER, Some(Arc::new(Process(Default::default(), 42))), owned("E3-M6")),
			Response::Refused { code: "attached", .. }
		));
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Refused { code: "attached", .. }));
	}

	#[test]
	fn an_owner_exit_that_comes_while_a_detach_ends_the_launch_is_recorded_all_the_same() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		let process: Arc<dyn Owner> = Arc::new(Process::default());
		helper.handle_from(OWNER, Some(process.clone()), owned("E3-M6"));
		fake.lock().running.push((7, AGENT.into()));
		// The launcher's detach waits for the account; meanwhile its owner exits.
		assert!(matches!(
			helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }),
			Response::Refused { code: "detach-pending", .. }
		));
		let key = ("E3-M6".to_string(), (&memory).records()[0].namespace.clone());
		let detaching = helper.ending.lock().unwrap().get(&key).cloned().unwrap();
		assert!(!detaching.owner_gone);
		helper.owner_ended("E3-M6", &process);
		// The detach's end, finished as it began, lets go of nothing the exit changed.
		helper.ended(&key, &detaching);
		assert!(helper.ending.lock().unwrap().get(&key).is_some_and(|e| e.owner_gone));
		fake.lock().ends = true;
		helper.end_pending();
		assert_eq!((&memory).owner_ended().unwrap(), vec![AGENT.to_string()]);
		assert!(helper.ending.lock().unwrap().is_empty());
	}

	#[test]
	fn a_session_on_its_way_to_its_end_isnt_attached_again_even_where_the_store_omits_its_record() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		let process: Arc<dyn Owner> = Arc::new(Process::default());
		helper.handle_from(OWNER, Some(process.clone()), owned("E3-M6"));
		fake.lock().running.push((7, AGENT.into()));
		exits(&helper, "E3-M6", &process);
		memory.2.store(true, std::sync::atomic::Ordering::SeqCst);
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Refused { code: "attached", .. }));
	}

	#[test]
	fn an_end_taken_from_an_old_list_never_stops_the_account_attached_again_since() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		helper.handle_from(OWNER, Some(Arc::new(Process::default())), owned("E3-M6"));
		let old = (&memory).records()[0].clone();
		let stale = helper.ending_of(&old, false);
		// Its launcher detaches it, it's forgotten, and the account is attached again by its launcher.
		fake.lock().ends = true;
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		helper.job_tick();
		helper.job_tick();
		assert!((&memory).records().is_empty());
		fake.lock().ends = false;
		helper.handle(OWNER, attach("E3-M6"));
		fake.lock().running.push((8, AGENT.into()));
		fake.lock().calls.clear();
		// The old end, as a list read before all that would have it: let go of, nothing stopped.
		assert!(helper.finish_ending("E3-M6", &old.namespace, &stale));
		assert!(
			!fake.lock().calls.iter().any(|call| call.starts_with("sweep") || call.starts_with("stop relay")),
			"{:?}",
			fake.lock().calls
		);
		assert_eq!(fake.lock().running, vec![(8, AGENT.to_string())]);
	}

	#[test]
	fn an_owner_exit_stops_only_the_relay_its_launch_was_attached_with() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		let process: Arc<dyn Owner> = Arc::new(Process::default());
		helper.handle_from(OWNER, Some(process.clone()), owned("E3-M6"));
		let compartment = (&memory).records()[0].compartment.unwrap();
		// Another launch's relay in the same compartment, its id given again meanwhile.
		(&fake).start_relay(compartment, 8443, SECRET, OWNER).unwrap();
		fake.lock().calls.clear();
		helper.owner_ended("E3-M6", &process);
		assert!(!fake.lock().calls.iter().any(|call| call.starts_with("stop relay")), "{:?}", fake.lock().calls);
		assert!(fake.lock().relays.contains_key(&compartment));
	}

	#[test]
	fn an_owner_exit_seen_as_its_launch_detaches_is_kept_until_written_even_across_a_restart() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		let process: Arc<dyn Owner> = Arc::new(Process::default());
		helper.handle_from(OWNER, Some(process.clone()), owned("E3-M6"));
		fake.lock().running.push((7, AGENT.into()));
		// Its launcher's detach waits on the account; its owner exits as that detach goes on, and the store can't
		// keep the account's end.
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		let key = ("E3-M6".to_string(), (&memory).records()[0].namespace.clone());
		let detaching = helper.ending.lock().unwrap().get(&key).cloned().unwrap();
		memory.3.store(true, std::sync::atomic::Ordering::SeqCst);
		helper.owner_ended("E3-M6", &process);
		// The detach, as it began, detaches it; its record stays, however often the jobs' pass looks.
		fake.lock().ends = true;
		assert!(helper.finish_ending(&key.0, &key.1, &detaching));
		helper.ended(&key, &detaching);
		assert!((&memory).records()[0].deleting);
		helper.job_tick();
		helper.job_tick();
		assert_eq!((&memory).records().len(), 1);
		// The helper starts again before any pass could write it: its start keeps the account from attaching again.
		drop(helper);
		memory.3.store(false, std::sync::atomic::Ordering::SeqCst);
		let helper = watching(&fake, &memory);
		helper.recover().unwrap();
		assert_eq!((&memory).owner_ended().unwrap(), vec![AGENT.to_string()]);
		helper.job_tick();
		helper.job_tick();
		assert!((&memory).records().is_empty());
	}

	#[test]
	fn an_owner_exit_keeps_its_account_from_attaching_again_at_once() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		let process: Arc<dyn Owner> = Arc::new(Process::default());
		helper.handle_from(OWNER, Some(process.clone()), owned("E3-M6"));
		helper.owner_ended("E3-M6", &process);
		assert_eq!((&memory).owner_ended().unwrap(), vec![AGENT.to_string()]);
	}

	#[test]
	fn a_watched_session_whose_record_the_store_doesnt_show_isnt_attached_again() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		helper.handle_from(OWNER, Some(Arc::new(Process::default())), owned("E3-M6"));
		memory.2.store(true, std::sync::atomic::Ordering::SeqCst);
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Refused { code: "attached", .. }));
		assert!(matches!(
			helper.handle_from(OWNER, Some(Arc::new(Process::default())), owned("E3-M6")),
			Response::Refused { code: "attached", .. }
		));
		memory.2.store(false, std::sync::atomic::Ordering::SeqCst);
		assert_eq!((&memory).records().len(), 1);
		assert_eq!(fake.lock().compartments, 1);
	}

	#[test]
	fn an_owner_exit_seen_while_its_record_is_removed_waits_for_the_removal_and_then_finds_no_watch() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		let process: Arc<dyn Owner> = Arc::new(Process::default());
		let request = match launch("E3-M6", 1024, 1) {
			Request::Attach { agent, app_id, proxy_port, secret, share, kind, .. } => {
				Request::Attach { agent, app_id, proxy_port, secret, share, kind, end_with_owner: true }
			}
			_ => unreachable!(),
		};
		assert!(matches!(helper.handle_from(OWNER, Some(process.clone()), request), Response::Attached { .. }));
		// Its launcher's detach has detached it, its watch not yet let go of; the store can't keep an end.
		fake.lock().ends = true;
		let record = (&memory).records()[0].clone();
		let detaching = helper.ending_of(&record, false);
		assert!(helper.finish_ending(&record.agent, &record.namespace, &detaching));
		memory.3.store(true, std::sync::atomic::Ordering::SeqCst);
		// The owner exits just as the jobs' pass removes the record, after it looked for an owner exit.
		let meet = Arc::new(std::sync::Barrier::new(2));
		fake.lock().releasing = Some((meet.clone(), Duration::from_millis(200)));
		std::thread::scope(|scope| {
			let exit = scope.spawn(|| {
				meet.wait();
				helper.owner_ended("E3-M6", &process);
			});
			for _ in 0..3 {
				helper.job_tick();
			}
			exit.join().unwrap();
		});
		// Removed, with its watch: the exit found nothing, so no end waits that only this helper knows of.
		assert!((&memory).records().is_empty());
		assert!(helper.ending.lock().unwrap().is_empty());
		assert!(helper.watched_owners().is_empty());
	}

	#[test]
	fn the_owner_watch_is_offered_only_while_both_its_threads_run_whatever_order_they_say_so() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		let offered = |helper: &Helper<&Fake, &Memory>| {
			matches!(helper.handle(OWNER, Request::Status), Response::Status { end_with_owner: true, .. })
		};
		helper.set_owner_thread(1, true);
		assert!(!offered(&helper));
		helper.set_owner_thread(0, true);
		assert!(offered(&helper));
		helper.set_owner_thread(0, false);
		assert!(!offered(&helper));
		helper.set_owner_thread(0, true);
		assert!(offered(&helper));
	}

	#[test]
	fn without_its_owner_watch_the_helper_offers_no_end_with_owner() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		assert!(matches!(helper.handle(OWNER, Request::Status), Response::Status { end_with_owner: false, .. }));
		assert!(matches!(
			helper.handle_from(OWNER, Some(Arc::new(Process::default())), owned("E3-M6")),
			Response::Refused { code: "owner-watch-down", .. }
		));
		assert!((&memory).records().is_empty());
		helper.set_owner_thread(0, true);
		helper.set_owner_thread(1, true);
		assert!(matches!(helper.handle(OWNER, Request::Status), Response::Status { end_with_owner: true, .. }));
		// A launch attached without the flag needs no watch.
		helper.set_owner_thread(1, false);
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Attached { ok: true, .. }));
	}

	#[test]
	fn a_launch_attached_with_end_with_owner_is_watched_only_with_its_owner_and_one_still_running() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		// The pipe couldn't tell which process asked.
		assert!(matches!(
			helper.handle_from(OWNER, None, owned("E3-M6")),
			Response::Refused { code: "owner-unknown", .. }
		));
		// The process that asked has exited already.
		let gone = Arc::new(Process::default());
		gone.0.store(true, std::sync::atomic::Ordering::SeqCst);
		assert!(matches!(
			helper.handle_from(OWNER, Some(gone), owned("E3-M6")),
			Response::Refused { code: "owner-gone", .. }
		));
		assert!((&memory).records().is_empty());
		// Without the flag, the process isn't kept, and its exit ends nothing.
		let process: Arc<dyn Owner> = Arc::new(Process::default());
		assert!(matches!(
			helper.handle_from(OWNER, Some(process.clone()), attach("E3-M6")),
			Response::Attached { ok: true, end_with_owner: false, .. }
		));
		assert!(helper.watched_owners().is_empty());
		fake.lock().calls.clear();
		exits(&helper, "E3-M6", &process);
		assert!(fake.lock().calls.is_empty());
	}

	#[test]
	fn a_launch_its_owner_detached_is_no_longer_watched() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		helper.handle_from(OWNER, Some(Arc::new(Process::default())), owned("E3-M6"));
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		assert!(helper.watched_owners().is_empty());
		assert!((&memory).owner_ended().unwrap().is_empty());
	}

	#[test]
	fn a_helper_that_starts_again_ends_every_launch_attached_with_end_with_owner_and_relays_again_for_the_others() {
		let fake = fake();
		let memory = Memory::default();
		{
			let helper = watching(&fake, &memory);
			helper.handle_from(OWNER, Some(Arc::new(Process::default())), owned("E3-M6"));
			fake.lock().markers.insert(
				"F4-N7".into(),
				Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1007".into()) },
			);
			fake.lock().sessions.insert("F4-N7".into(), vec![6]);
			helper.handle(OWNER, attach("F4-N7"));
		}
		// The helper ended with both live; its owner, the launcher, may live on too: no process is checked.
		fake.lock().running.extend([(7, AGENT.into()), (8, "S-1-5-21-1-2-3-1007".into())]);
		fake.lock().ends = true;
		fake.lock().calls.clear();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.recover().unwrap();
		let calls = fake.lock().calls.clone();
		assert!(at(&calls, &format!("sweep  {AGENT}@4 ending")) < at(&calls, "delete ns-0"), "{calls:?}");
		assert_eq!(fake.lock().running, vec![(8, "S-1-5-21-1-2-3-1007".to_string())], "the flagless launch runs on");
		assert!(calls.iter().any(|call| call.starts_with("relay ") && call.contains("53129")), "{calls:?}");
		assert!(!calls.contains(&"delete ns-1".to_string()), "{calls:?}");
		assert_eq!((&memory).owner_ended().unwrap(), vec![AGENT.to_string()]);
		let records = (&memory).records();
		let flagless = records.iter().find(|r| r.agent == "F4-N7").unwrap();
		assert!(flagless.attached && !flagless.deleting);
	}

	#[test]
	fn a_launch_that_ended_with_its_owner_is_swept_until_its_account_runs_nothing_and_only_then_forgotten() {
		let fake = fake();
		let memory = Memory::default();
		let helper = watching(&fake, &memory);
		helper.handle_from(OWNER, Some(Arc::new(Process::default())), owned("E3-M6"));
		// Its account's processes outlast the stop (Windows wouldn't end them yet).
		fake.lock().running.push((7, AGENT.into()));
		let mut record = (&memory).records().remove(0);
		record.deleting = true;
		record.attached = false;
		record.endpoints_undone = true;
		record.namespace_deleted = true;
		assert!((&memory).update_if_match("E3-M6", &record.namespace.clone(), &record).unwrap());
		// Kept while anything of the account runs, its job none, its processes ended by the sweep.
		fake.lock().ends = true;
		helper.job_tick();
		assert!(fake.lock().calls.iter().any(|call| call == &format!("sweep  {AGENT}@4 ending")));
		assert_eq!((&memory).records().len(), 1);
		helper.job_tick();
		assert!((&memory).records().is_empty());
	}

	#[test]
	fn a_launchs_process_that_ends_of_itself_after_the_list_having_started_another_keeps_it() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, launch("E3-M6", 4096, 2));
		fake.lock().running.push((7, AGENT.into()));
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		// Listed, it starts another, and ends before the pass looks again: the double fork.
		fake.lock().forks = Some((7, (8, AGENT.into())));
		helper.job_tick();
		assert_eq!((&memory).records().len(), 1, "what it started may run, and only a later list holds it");
		// The next list holds that one: the sweep ends it, and the pass after forgets the launch.
		fake.lock().ends = true;
		helper.job_tick();
		assert_eq!((&memory).records().len(), 1);
		helper.job_tick();
		assert!((&memory).records().is_empty());
	}

	#[test]
	fn a_launch_detached_after_a_pass_listed_the_processes_is_judged_by_a_later_list() {
		let fake = Arc::new(fake());
		let memory = Arc::new(Memory::default());
		let helper = Helper::new(fake.clone(), memory.clone(), OWNER.into());
		helper.handle(OWNER, launch("E3-M6", 4096, 2));
		// Once the pass has read its records: the account starts a process, and the launch is detached,
		// its stop leaving that process.
		let (on_fake, on_memory) = (fake.clone(), memory.clone());
		fake.lock().on_list = Some(Box::new(move || {
			on_fake.lock().running.push((9, AGENT.into()));
			let mut record = on_memory.records().remove(0);
			record.deleting = true;
			record.attached = false;
			on_memory.update_if_match(&record.agent, &record.namespace, &record).unwrap();
		}));
		helper.job_tick();
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		assert_eq!(memory.records().len(), 1, "a list taken before it was ending doesn't judge it");
		helper.job_tick();
		assert_eq!(memory.records().len(), 1, "the list after holds what its stop left");
	}

	#[test]
	fn a_list_that_holds_a_process_without_its_user_forgets_no_launch() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, launch("E3-M6", 4096, 2));
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		// A process ended as Windows listed it, without its user, which may have been the launch's.
		fake.lock().torn = true;
		helper.job_tick();
		assert_eq!((&memory).records().len(), 1);
		fake.lock().torn = false;
		helper.job_tick();
		assert!((&memory).records().is_empty());
	}

	#[test]
	fn a_protected_process_windows_runs_for_the_account_doesnt_keep_its_launch() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(OWNER, launch("E3-M6", 4096, 2));
		fake.lock().running.push((3, AGENT.into()));
		fake.lock().protected.push(3);
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		helper.job_tick();
		assert!((&memory).records().is_empty());
	}

	#[test]
	fn a_helper_that_started_again_holds_a_launch_attached_before_it_is_told_the_pool_to_it() {
		let fake = fake();
		another(&fake);
		let memory = Memory::default();
		let first = Helper::new(&fake, &memory, OWNER.into());
		first.handle(
			OWNER,
			Request::Pool { app_id: APP.into(), pool: Pool { memory_mib: 6144, cpus: None, shared: false } },
		);
		first.handle(OWNER, launch("E3-M6", 4096, 2));
		fake.lock().job_memory.insert("job1".into(), 1024 * MIB);
		// Started again, and a launch attaches before the connector says the pool again.
		let again = Helper::new(&fake, &memory, OWNER.into());
		again.recover().unwrap();
		fake.lock().calls.clear();
		again.handle(OWNER, launch("K7-A8", 4096, 2));
		// Of 6 GiB, 1 used: 5 left, 2.5 to each. The first falls before the second is made.
		let calls = fake.lock().calls.clone();
		assert_eq!(calls[0], "hold job1 to 3584 MiB 1250", "{calls:?}");
		assert_eq!(calls[1], "make job2 for S-1-5-21-1-2-3-1007 at 2560 MiB 1250", "{calls:?}");
	}

	#[test]
	fn a_limit_that_cant_be_lowered_makes_no_job_and_raises_none() {
		let fake = fake();
		another(&fake);
		let memory = Memory::default();
		let helper = Helper::new(&fake, &memory, OWNER.into());
		helper.handle(
			OWNER,
			Request::Pool { app_id: APP.into(), pool: Pool { memory_mib: 6144, cpus: None, shared: false } },
		);
		helper.handle(OWNER, launch("E3-M6", 4096, 2));
		fake.lock().job_memory.insert("job1".into(), 1024 * MIB);
		fake.lock().refuse_hold = true;
		fake.lock().calls.clear();
		assert!(matches!(helper.handle(OWNER, launch("K7-A8", 4096, 2)), Response::Refused { code: "job-failed", .. }));
		let calls = fake.lock().calls.clone();
		assert!(!calls.iter().any(|c| c.starts_with("make")), "{calls:?}");
		assert!(!calls.iter().any(|c| c.starts_with("hold job1 to 4096")), "{calls:?}");
	}
}
