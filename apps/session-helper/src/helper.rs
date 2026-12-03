//! What the helper does for each request, over what Windows offers (`Platform`) and what it
//! recorded (`Store`). The decisions are small pure functions (`admit_attach`, `swept`); everything
//! that touches Windows is behind the two traits, so the order of each operation is tested here.

use crate::endpoints::Agent;
use crate::request::{chopin_app_id, planner_group, Ended, Leaving, Request, Response};

/// At most this many sessions of one owner hold a compartment at once.
pub const RECORDS_PER_OWNER: usize = 64;

/// What Windows recorded, when it made an agent account, under the account of the caller that
/// asked for it: the app it was made for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Marker {
	pub registration_id: String,
	pub sid: Option<String>,
}

/// A session the helper gave a compartment, kept until it is detached. Written before the
/// namespace is made, with its id chosen first, so a crash between the two leaves a record whose
/// namespace may exist, which a detach deletes by id either way.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Record {
	pub agent: String,
	pub owner: String,
	pub app_id: String,
	pub proxy_port: u16,
	pub secret: String,
	pub namespace: String,
	pub session: u32,
	/// The agent account's SID, which the machine's endpoints deny (see `crate::endpoints`).
	pub sid: Option<String>,
	pub compartment: Option<u32>,
	/// Why the launch must end, once the helper found it must (see `Ended`).
	pub ended: Option<String>,
	/// Detached, its namespace being deleted: Windows deletes one only once every connection made in
	/// it has left TIME_WAIT, which can take minutes, so the record stays until the deletion is done.
	pub deleting: bool,
}

/// How a namespace's deletion went: done, or under way, its record to be forgotten by the platform
/// once it is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Deleted {
	Now,
	Later,
}

/// What the helper needs of Windows.
pub trait Platform {
	/// What Windows recorded for `agent` under `owner`'s SID, if anything.
	fn marker(&self, owner: &str, agent: &str) -> Option<Marker>;
	/// The ids of the Windows sessions `agent` is signed in to.
	fn sessions_of(&self, agent: &str) -> Vec<u32>;
	/// The SID of the user whose process listens on 127.0.0.1:`port` in the host's own compartment.
	fn listener_owner(&self, port: u16) -> Option<String>;
	fn new_namespace_id(&self) -> String;
	/// Makes the network namespace `id`, with no adapter, and answers its compartment.
	fn create_compartment(&self, id: &str) -> Result<u32, String>;
	/// Deletes `record`'s namespace: at once, or, while Windows holds it, in the background,
	/// forgetting `record` once it is gone. A deletion already under way is not started again.
	fn delete_compartment(&self, record: &Record) -> Result<Deleted, String>;
	fn set_session_compartment(&self, session: u32, compartment: u32) -> Result<(), String>;
	/// Listens on 127.0.0.1:`port` in `compartment`; each connection is carried to the owner's proxy
	/// on 127.0.0.1:`port` in the host's own compartment, opened with the launch's line.
	fn start_relay(&self, compartment: u32, port: u16, secret: &str, owner: &str) -> Result<(), String>;
	/// Closes the relay of `compartment` and every connection it carries.
	fn stop_relay(&self, compartment: u32);
	/// The SID of local group `name`, if there is one.
	fn group_sid(&self, name: &str) -> Option<String>;
	/// Makes local group `name`; answers its SID.
	fn create_group(&self, name: &str) -> Result<String, String>;
	fn add_member(&self, group: &str, member: &str) -> Result<(), String>;
	/// Takes `member` out of local group `group`; done already if it isn't a member, or the group is gone.
	fn remove_member(&self, group: &str, member: &str) -> Result<(), String>;
	fn delete_group(&self, name: &str) -> Result<(), String>;
	/// Makes the machine's endpoints deny `agents` as `crate::endpoints` says, and no longer deny the
	/// accounts `gone`; fails if a service's port couldn't be made to.
	fn enforce_endpoints(&self, agents: &[Agent], gone: &[String]) -> Result<(), String>;
}

/// The launches of `records` attached now (their network set, not being detached), whose accounts
/// the machine's endpoints deny.
pub fn agents_of(records: Vec<Record>) -> Vec<Agent> {
	records
		.into_iter()
		.filter(|r| !r.deleting && r.compartment.is_some())
		.filter_map(|r| Some(Agent { sid: r.sid?, session: r.session }))
		.collect()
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
	fn save(&self, record: &Record);
	fn remove(&self, agent: &str);
	fn groups(&self) -> Vec<Group>;
	fn save_group(&self, group: &Group);
	fn remove_group(&self, name: &str);
}

/// How an attach may go on: a new compartment for `session`, or the one already given, the same
/// request having been made again.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Admitted {
	New { session: u32 },
	Same { compartment: u32 },
}

/// Whether the owner's attach of `agent` may go on, from what was looked up for it. The caller is
/// the owner recorded at install; the account is one Windows made for this owner, for a Chopin app,
/// signed in to exactly one session; the proxy port is the owner's; the session isn't another
/// request's already; and the owner holds fewer than `RECORDS_PER_OWNER`.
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
	match marker {
		Some(marker) if marker.registration_id == app_id => {}
		Some(_) => return Err(Response::refused("not-chopin", format!("{agent} wasn't made for this Chopin."))),
		None => return Err(Response::refused("not-yours", format!("Windows made no account {agent} for you."))),
	}
	if let Some(record) = existing {
		if record.owner == caller
			&& record.app_id == app_id
			&& record.proxy_port == proxy_port
			&& record.secret == secret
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
	Ok(Admitted::New { session: *session })
}

/// Whether a record's session is gone: its account no longer recorded by Windows for its owner and
/// app, or no longer signed in to the session it was given.
pub fn swept(record: &Record, marker: Option<&Marker>, sessions: &[u32]) -> bool {
	record.deleting || marker.is_none_or(|m| m.registration_id != record.app_id) || !sessions.contains(&record.session)
}

pub struct Helper<P: Platform, S: Store> {
	pub platform: P,
	pub store: S,
	/// The SID of the person the helper was installed for.
	pub owner: String,
}

impl<P: Platform, S: Store> Helper<P, S> {
	/// Answers one checked request from `caller`, a SID read from its pipe client's token.
	pub fn handle(&self, caller: &str, request: Request) -> Response {
		if caller != self.owner {
			return Response::refused("not-owner", "Only the person this helper was installed for may ask it.");
		}
		match request {
			Request::Attach { agent, app_id, proxy_port, secret } => {
				self.attach(caller, &agent, &app_id, proxy_port, &secret)
			}
			Request::Detach { agent } => {
				self.leave(|name, _| name == agent);
				if let Some(record) = self.store.records().into_iter().find(|r| r.agent == agent && r.owner == caller) {
					if let Err(error) = self.detach(&record) {
						return Response::refused("detach-failed", error);
					}
				}
				Response::Done { ok: true }
			}
			Request::Join { agent, app_id, group } => self.join(caller, &agent, &app_id, &group),
			Request::Drop { group } => {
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
			Request::Status => {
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
					version: env!("CARGO_PKG_VERSION"),
					records: records.len(),
					leaving,
					ended: records
						.into_iter()
						.filter(|r| !r.deleting)
						.filter_map(|r| Some(Ended { agent: r.agent, reason: r.ended? }))
						.collect(),
				}
			}
		}
	}

	fn attach(&self, caller: &str, agent: &str, app_id: &str, proxy_port: u16, secret: &str) -> Response {
		let records = self.store.records();
		let existing = records.iter().find(|r| r.agent == agent);
		let marker = self.platform.marker(caller, agent);
		let sessions = self.platform.sessions_of(agent);
		let port_owner = self.platform.listener_owner(proxy_port);
		let session = match admit_attach(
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
			Ok(Admitted::Same { compartment }) => return Response::Attached { ok: true, compartment },
			Ok(Admitted::New { session }) => session,
			Err(refused) => return refused,
		};
		let mut record = Record {
			agent: agent.into(),
			owner: caller.into(),
			app_id: app_id.into(),
			proxy_port,
			secret: secret.into(),
			namespace: self.platform.new_namespace_id(),
			session,
			sid: marker.as_ref().and_then(|m| m.sid.clone()),
			compartment: None,
			ended: None,
			deleting: false,
		};
		self.store.save(&record);
		let compartment = match self.platform.create_compartment(&record.namespace) {
			Ok(compartment) => compartment,
			Err(error) => {
				let _ = self.forget(&record);
				return Response::refused("compartment-failed", error);
			}
		};
		record.compartment = Some(compartment);
		self.store.save(&record);
		// Undone in the order a detach takes, without mapping back a session never mapped.
		let undo = |code: &'static str, error: String, mapped: bool| {
			if mapped {
				let _ = self.platform.set_session_compartment(session, 1);
			}
			self.platform.stop_relay(compartment);
			let _ = self.forget(&record);
			Response::refused(code, error)
		};
		if let Err(error) = self.platform.start_relay(compartment, proxy_port, secret, caller) {
			return undo("compartment-failed", error, false);
		}
		if let Err(error) = self.platform.set_session_compartment(session, compartment) {
			return undo("compartment-failed", error, true);
		}
		// The services that would act for it beyond its compartment, and every other session's UI,
		// deny its account before anything of the launch runs.
		if let Err(error) = self.platform.enforce_endpoints(&self.agents(), &[]) {
			return undo("endpoints-failed", error, true);
		}
		Response::Attached { ok: true, compartment }
	}

	/// Makes the account a member of its Planner's group, which must be one the helper made for this
	/// owner, or not exist yet. Membership enters a token only at sign-in, so it comes before start.
	fn join(&self, caller: &str, agent: &str, app_id: &str, group: &str) -> Response {
		if !planner_group(group, app_id) {
			return Response::refused("not-chopin", "That isn't one of this Chopin's Planner groups.");
		}
		let Some(marker) = self.platform.marker(caller, agent).filter(|m| m.registration_id == app_id) else {
			return Response::refused(
				"not-yours",
				format!("Windows made no account {agent} for this Chopin of yours."),
			);
		};
		let Some(member) = marker.sid else {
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
				self.store.save_group(&fresh);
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
			self.store.save_group(&recorded);
			if let Err(error) = self.platform.add_member(group, &member) {
				recorded.members.retain(|(_, sid)| *sid != member);
				if was_leaving {
					recorded.leaving.push((agent.into(), member));
				}
				self.store.save_group(&recorded);
				return Response::refused("group-failed", error);
			}
		}
		Response::Joined { ok: true, sid }
	}

	/// Takes the members `gone` picks, by name and SID, out of every group the helper made them
	/// members of. One Windows wouldn't take out stays recorded as leaving, for `retry_leaving`.
	fn leave(&self, gone: impl Fn(&str, &str) -> bool) {
		self.retry_leaving();
		for mut group in self.store.groups().into_iter().filter(|g| g.members.iter().any(|(name, sid)| gone(name, sid)))
		{
			let (going, staying): (Vec<_>, Vec<_>) = group.members.into_iter().partition(|(name, sid)| gone(name, sid));
			group.members = staying;
			for (name, sid) in going {
				if self.platform.remove_member(&group.name, &sid).is_err() {
					group.leaving.push((name, sid));
				}
			}
			self.store.save_group(&group);
		}
	}

	/// Tries again to take out of their groups the members Windows wouldn't take out before.
	fn retry_leaving(&self) {
		for mut group in self.store.groups().into_iter().filter(|g| !g.leaving.is_empty()) {
			let before = group.leaving.len();
			group.leaving.retain(|(_, sid)| self.platform.remove_member(&group.name, sid).is_err());
			if group.leaving.len() != before {
				self.store.save_group(&group);
			}
		}
	}

	/// Takes the session back to the host's compartment if it is still signed in, closes its relay,
	/// and deletes its namespace, forgetting it once that is done. The order is the one Windows needs:
	/// a namespace can't be deleted while a session maps to it or a socket is open in it.
	pub fn detach(&self, record: &Record) -> Result<(), String> {
		self.leave(|name, _| name == record.agent);
		// The mapping outlives the session, and Windows won't delete the namespace while it stands, so
		// it is undone even for a session that has ended; but never under another session the helper
		// gave a network since, which a reused session id would be.
		let reused =
			self.store.records().iter().any(|other| other.agent != record.agent && other.session == record.session);
		if !reused {
			let undone = self.platform.set_session_compartment(record.session, 1);
			if undone.is_err() && self.platform.sessions_of(&record.agent).contains(&record.session) {
				return undone;
			}
		}
		if let Some(compartment) = record.compartment {
			self.platform.stop_relay(compartment);
		}
		self.forget(record)
	}

	/// Deletes `record`'s namespace and forgets the record, now or once the deletion is done; the
	/// machine's endpoints no longer deny its account.
	fn forget(&self, record: &Record) -> Result<(), String> {
		let deleting = Record { deleting: true, ..record.clone() };
		self.store.save(&deleting);
		if let Some(sid) = &record.sid {
			let _ = self.platform.enforce_endpoints(&self.agents(), std::slice::from_ref(sid));
		}
		match self.platform.delete_compartment(&deleting)? {
			Deleted::Now => self.store.remove(&record.agent),
			Deleted::Later => {}
		}
		Ok(())
	}

	/// Detaches every session of `owner`'s that is gone; answers their accounts.
	/// The launches attached now, whose accounts the machine's endpoints deny.
	pub fn agents(&self) -> Vec<Agent> {
		agents_of(self.store.records())
	}

	pub fn sweep(&self, owner: &str) -> Vec<String> {
		let mut removed = Vec::new();
		self.retry_leaving();
		for group in self.store.groups().into_iter().filter(|g| g.owner == owner) {
			for (agent, sid) in &group.members {
				// Gone, or its name now another account's: Windows may give a deleted account's name to a
				// new one.
				let now = self.platform.marker(owner, agent).and_then(|marker| marker.sid);
				if now.as_ref() != Some(sid) {
					self.leave(|name, member| name == agent && member == sid);
				}
			}
		}
		for record in self.store.records().into_iter().filter(|r| r.owner == owner) {
			let marker = self.platform.marker(owner, &record.agent);
			if swept(&record, marker.as_ref(), &self.platform.sessions_of(&record.agent))
				&& self.detach(&record).is_ok()
			{
				removed.push(record.agent);
			}
		}
		removed
	}

	/// As the service starts: relays again for every session still running, and every other one
	/// detached. A session whose compartment was never set is detached too.
	pub fn recover(&self) {
		for record in self.store.records() {
			let marker = self.platform.marker(&record.owner, &record.agent);
			let live = !swept(&record, marker.as_ref(), &self.platform.sessions_of(&record.agent));
			match record.compartment {
				Some(compartment) if live && record.owner == self.owner => {
					if self.platform.start_relay(compartment, record.proxy_port, &record.secret, &record.owner).is_err()
					{
						let _ = self.detach(&record);
					}
				}
				_ => {
					let _ = self.detach(&record);
				}
			}
		}
		self.retry_leaving();
		// A service that restarted while the helper didn't run made its ports again without them.
		let _ = self.platform.enforce_endpoints(&self.agents(), &[]);
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::cell::RefCell;
	use std::collections::BTreeMap;

	const OWNER: &str = "S-1-5-21-1-2-3-1001";
	const APP: &str = "chopin-0a1b2c3d";
	const SECRET: &str = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO_-";

	#[derive(Default)]
	struct Fake {
		markers: RefCell<BTreeMap<String, Marker>>,
		sessions: RefCell<BTreeMap<String, Vec<u32>>>,
		port_owner: Option<String>,
		calls: RefCell<Vec<String>>,
		compartments: RefCell<u32>,
		mapped: RefCell<BTreeMap<u32, u32>>,
		fail_relay: bool,
		slow_delete: bool,
		groups: RefCell<BTreeMap<String, String>>,
		endpoints: RefCell<Vec<String>>,
		fail_endpoints: bool,
		refuse_removal: RefCell<bool>,
	}

	impl Platform for &Fake {
		fn marker(&self, owner: &str, agent: &str) -> Option<Marker> {
			if owner == OWNER {
				self.markers.borrow().get(agent).cloned()
			} else {
				None
			}
		}
		fn sessions_of(&self, agent: &str) -> Vec<u32> {
			self.sessions.borrow().get(agent).cloned().unwrap_or_default()
		}
		fn listener_owner(&self, _port: u16) -> Option<String> {
			self.port_owner.clone()
		}
		fn new_namespace_id(&self) -> String {
			format!("ns-{}", self.calls.borrow().len())
		}
		fn create_compartment(&self, id: &str) -> Result<u32, String> {
			*self.compartments.borrow_mut() += 1;
			let c = 1 + *self.compartments.borrow();
			self.calls.borrow_mut().push(format!("create {id} -> {c}"));
			Ok(c)
		}
		fn delete_compartment(&self, record: &Record) -> Result<Deleted, String> {
			self.calls.borrow_mut().push(format!("delete {}", record.namespace));
			Ok(if self.slow_delete { Deleted::Later } else { Deleted::Now })
		}
		fn set_session_compartment(&self, session: u32, compartment: u32) -> Result<(), String> {
			self.calls.borrow_mut().push(format!("map {session} -> {compartment}"));
			self.mapped.borrow_mut().insert(session, compartment);
			Ok(())
		}
		fn start_relay(&self, compartment: u32, port: u16, _secret: &str, owner: &str) -> Result<(), String> {
			self.calls.borrow_mut().push(format!("relay {compartment} :{port} for {owner}"));
			if self.fail_relay {
				Err("port taken".into())
			} else {
				Ok(())
			}
		}
		fn stop_relay(&self, compartment: u32) {
			self.calls.borrow_mut().push(format!("stop relay {compartment}"));
		}
		fn group_sid(&self, name: &str) -> Option<String> {
			self.groups.borrow().get(name).cloned()
		}
		fn create_group(&self, name: &str) -> Result<String, String> {
			let sid = format!("S-1-5-21-1-2-3-{}", 2000 + self.groups.borrow().len());
			self.groups.borrow_mut().insert(name.into(), sid.clone());
			self.calls.borrow_mut().push(format!("create group {name}"));
			Ok(sid)
		}
		fn add_member(&self, group: &str, member: &str) -> Result<(), String> {
			self.calls.borrow_mut().push(format!("add {member} to {group}"));
			Ok(())
		}
		fn remove_member(&self, group: &str, member: &str) -> Result<(), String> {
			self.calls.borrow_mut().push(format!("remove {member} from {group}"));
			if *self.refuse_removal.borrow() {
				return Err("access denied".into());
			}
			Ok(())
		}
		fn delete_group(&self, name: &str) -> Result<(), String> {
			self.groups.borrow_mut().remove(name);
			self.calls.borrow_mut().push(format!("delete group {name}"));
			Ok(())
		}
		fn enforce_endpoints(&self, agents: &[Agent], gone: &[String]) -> Result<(), String> {
			let agents: Vec<String> = agents.iter().map(|a| format!("{}@{}", a.sid, a.session)).collect();
			self.endpoints.borrow_mut().push(format!("deny [{}] gone [{}]", agents.join(" "), gone.join(" ")));
			if self.fail_endpoints {
				Err("Dnscache: access denied".into())
			} else {
				Ok(())
			}
		}
	}

	#[derive(Default)]
	struct Memory(RefCell<BTreeMap<String, Record>>, RefCell<BTreeMap<String, Group>>);
	impl Store for &Memory {
		fn records(&self) -> Vec<Record> {
			self.0.borrow().values().cloned().collect()
		}
		fn save(&self, record: &Record) {
			self.0.borrow_mut().insert(record.agent.clone(), record.clone());
		}
		fn remove(&self, agent: &str) {
			self.0.borrow_mut().remove(agent);
		}
		fn groups(&self) -> Vec<Group> {
			self.1.borrow().values().cloned().collect()
		}
		fn save_group(&self, group: &Group) {
			self.1.borrow_mut().insert(group.name.clone(), group.clone());
		}
		fn remove_group(&self, name: &str) {
			self.1.borrow_mut().remove(name);
		}
	}

	fn fake() -> Fake {
		let fake = Fake { port_owner: Some(OWNER.into()), ..Default::default() };
		fake.markers
			.borrow_mut()
			.insert("E3-M6".into(), Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1006".into()) });
		fake.markers.borrow_mut().insert("Q1-Q1".into(), Marker { registration_id: "other-app".into(), sid: None });
		fake.sessions.borrow_mut().insert("E3-M6".into(), vec![4]);
		fake.sessions.borrow_mut().insert("Q1-Q1".into(), vec![5]);
		fake
	}

	fn attach(agent: &str) -> Request {
		Request::Attach { agent: agent.into(), app_id: APP.into(), proxy_port: 53129, secret: SECRET.into() }
	}

	#[test]
	fn an_attach_records_first_then_relays_then_maps_the_session_and_again_answers_the_same() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		assert_eq!(helper.handle(OWNER, attach("E3-M6")), Response::Attached { ok: true, compartment: 2 });
		assert_eq!(
			*fake.calls.borrow(),
			["create ns-0 -> 2", format!("relay 2 :53129 for {OWNER}").as_str(), "map 4 -> 2"]
		);
		assert_eq!(helper.handle(OWNER, attach("E3-M6")), Response::Attached { ok: true, compartment: 2 });
		assert_eq!(fake.calls.borrow().len(), 3);
		let other =
			Request::Attach { agent: "E3-M6".into(), app_id: APP.into(), proxy_port: 53130, secret: SECRET.into() };
		assert!(matches!(helper.handle(OWNER, other), Response::Refused { code: "attached", .. }));
	}

	#[test]
	fn only_the_owner_and_only_its_chopin_sessions_get_a_network() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		let refused = |caller: &str, request: Request| match helper.handle(caller, request) {
			Response::Refused { code, .. } => code,
			other => panic!("{other:?}"),
		};
		assert_eq!(refused("S-1-5-21-1-2-3-1002", attach("E3-M6")), "not-owner");
		assert_eq!(refused(OWNER, attach("Q1-Q1")), "not-chopin");
		assert_eq!(refused(OWNER, attach("Z9-Z9")), "not-yours");
		fake.sessions.borrow_mut().insert("E3-M6".into(), vec![]);
		assert_eq!(refused(OWNER, attach("E3-M6")), "no-session");
		fake.sessions.borrow_mut().insert("E3-M6".into(), vec![4, 6]);
		assert_eq!(refused(OWNER, attach("E3-M6")), "no-session");
		assert!(fake.calls.borrow().is_empty());
		assert!(memory.0.borrow().is_empty());
	}

	#[test]
	fn the_relay_leads_only_to_a_port_the_owner_listens_on() {
		let mut fake = fake();
		fake.port_owner = Some("S-1-5-21-1-2-3-1007".into());
		let memory = Memory::default();
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Refused { code: "not-your-port", .. }));
	}

	#[test]
	fn a_failed_attach_leaves_nothing() {
		let mut fake = fake();
		fake.fail_relay = true;
		let memory = Memory::default();
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Refused { code: "compartment-failed", .. }));
		assert!(memory.0.borrow().is_empty());
		assert_eq!(fake.calls.borrow().last().map(String::as_str), Some("delete ns-0"));
		assert!(fake.mapped.borrow().is_empty());
	}

	#[test]
	fn a_detach_maps_the_session_back_before_it_closes_the_relay_and_deletes_the_namespace() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		helper.handle(OWNER, attach("E3-M6"));
		fake.calls.borrow_mut().clear();
		assert_eq!(helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }), Response::Done { ok: true });
		assert_eq!(*fake.calls.borrow(), ["map 4 -> 1", "stop relay 2", "delete ns-0"]);
		assert!(memory.0.borrow().is_empty());
		// Detaching what isn't there is done already.
		assert_eq!(helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }), Response::Done { ok: true });
	}

	#[test]
	fn the_sweep_detaches_only_sessions_that_are_gone() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		helper.handle(OWNER, attach("E3-M6"));
		assert_eq!(helper.handle(OWNER, Request::Sweep), Response::Swept { ok: true, removed: vec![] });
		fake.sessions.borrow_mut().insert("E3-M6".into(), vec![]);
		assert_eq!(helper.handle(OWNER, Request::Sweep), Response::Swept { ok: true, removed: vec!["E3-M6".into()] });
		// A session gone still has its mapping undone, which Windows keeps and which would hold the
		// namespace.
		assert!(fake.calls.borrow().ends_with(&[
			"map 4 -> 1".to_string(),
			"stop relay 2".to_string(),
			"delete ns-0".to_string()
		]));
	}

	#[test]
	fn on_start_the_helper_relays_again_for_live_sessions_and_detaches_the_rest() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		helper.handle(OWNER, attach("E3-M6"));
		(&memory).save(&Record {
			agent: "K7-A8".into(),
			owner: OWNER.into(),
			app_id: APP.into(),
			proxy_port: 53129,
			secret: SECRET.into(),
			namespace: "ns-crashed".into(),
			session: 9,
			sid: None,
			compartment: None,
			ended: None,
			deleting: false,
		});
		fake.calls.borrow_mut().clear();
		helper.recover();
		assert_eq!(*fake.calls.borrow(), ["relay 2 :53129 for S-1-5-21-1-2-3-1001", "map 9 -> 1", "delete ns-crashed"]);
		assert_eq!((&memory).records().len(), 1);
	}

	#[test]
	fn a_namespace_windows_still_holds_is_deleted_in_the_background_and_its_record_kept_until_then() {
		let mut fake = fake();
		fake.slow_delete = true;
		let memory = Memory::default();
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		helper.handle(OWNER, attach("E3-M6"));
		assert_eq!(helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() }), Response::Done { ok: true });
		let kept = (&memory).records();
		assert_eq!(kept.len(), 1);
		assert!(kept[0].deleting);
		// Swept again, as after a restart, its deletion is asked for again, and nothing else is done.
		fake.calls.borrow_mut().clear();
		helper.recover();
		assert_eq!(*fake.calls.borrow(), ["map 4 -> 1", "stop relay 2", "delete ns-0"]);
	}

	#[test]
	fn a_session_id_windows_reused_for_a_later_launch_keeps_that_launchs_network() {
		let fake = fake();
		fake.markers.borrow_mut().insert("K7-A8".into(), Marker { registration_id: APP.into(), sid: None });
		let memory = Memory::default();
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		helper.handle(OWNER, attach("E3-M6"));
		// E3-M6's session ended without a detach; Windows gave its id, 4, to K7-A8, attached since.
		fake.sessions.borrow_mut().insert("E3-M6".into(), vec![]);
		fake.sessions.borrow_mut().insert("K7-A8".into(), vec![4]);
		let mut later = (&memory).records()[0].clone();
		later.agent = "K7-A8".into();
		later.namespace = "ns-later".into();
		later.compartment = Some(9);
		(&memory).save(&later);
		fake.calls.borrow_mut().clear();
		assert_eq!(helper.handle(OWNER, Request::Sweep), Response::Swept { ok: true, removed: vec!["E3-M6".into()] });
		assert_eq!(*fake.calls.borrow(), ["stop relay 2", "delete ns-0"]);
	}

	const GROUP: &str = "chopin-0a1b2c3d-00112233445566ff";

	#[test]
	fn a_planners_launch_joins_its_group_before_sign_in_and_leaves_it_at_detach() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		let join = |agent: &str| Request::Join { agent: agent.into(), app_id: APP.into(), group: GROUP.into() };
		assert_eq!(
			helper.handle(OWNER, join("E3-M6")),
			Response::Joined { ok: true, sid: "S-1-5-21-1-2-3-2000".into() }
		);
		assert_eq!(
			*fake.calls.borrow(),
			[format!("create group {GROUP}"), format!("add S-1-5-21-1-2-3-1006 to {GROUP}")]
		);
		// The same join again changes nothing.
		helper.handle(OWNER, join("E3-M6"));
		assert_eq!(fake.calls.borrow().len(), 2);
		helper.handle(OWNER, attach("E3-M6"));
		fake.calls.borrow_mut().clear();
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		assert_eq!(fake.calls.borrow()[0], format!("remove S-1-5-21-1-2-3-1006 from {GROUP}"));
		assert!((&memory).groups()[0].members.is_empty());
		assert_eq!(helper.handle(OWNER, Request::Drop { group: GROUP.into() }), Response::Done { ok: true });
		assert!(fake.calls.borrow().ends_with(&[format!("delete group {GROUP}")]));
	}

	#[test]
	fn only_groups_the_helper_made_for_the_owner_are_joined_or_dropped() {
		let fake = fake();
		fake.groups.borrow_mut().insert(GROUP.into(), "S-1-5-21-9-9-9-500".into());
		let memory = Memory::default();
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		let join = Request::Join { agent: "E3-M6".into(), app_id: APP.into(), group: GROUP.into() };
		assert!(matches!(helper.handle(OWNER, join), Response::Refused { code: "not-chopin", .. }));
		assert_eq!(helper.handle(OWNER, Request::Drop { group: GROUP.into() }), Response::Done { ok: true });
		assert!(fake.calls.borrow().is_empty());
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
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		helper.handle(OWNER, attach("E3-M6"));
		assert_eq!(*fake.endpoints.borrow(), ["deny [S-1-5-21-1-2-3-1006@4] gone []"]);
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		assert_eq!(fake.endpoints.borrow()[1], "deny [] gone [S-1-5-21-1-2-3-1006]");
	}

	#[test]
	fn an_attach_whose_endpoints_cant_be_closed_is_refused_and_undone() {
		let fake = Fake { fail_endpoints: true, ..fake() };
		let memory = Memory::default();
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		assert!(matches!(helper.handle(OWNER, attach("E3-M6")), Response::Refused { code: "endpoints-failed", .. }));
		assert_eq!(
			*fake.calls.borrow(),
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
	}

	#[test]
	fn status_lists_the_launches_the_helper_found_must_end_and_why() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		helper.handle(OWNER, attach("E3-M6"));
		let record = (&memory).records().pop().unwrap();
		(&memory).save(&Record { ended: Some("The DNS service restarted.".into()), ..record });
		assert_eq!(
			helper.handle(OWNER, Request::Status),
			Response::Status {
				ok: true,
				version: env!("CARGO_PKG_VERSION"),
				records: 1,
				leaving: vec![],
				ended: vec![Ended { agent: "E3-M6".into(), reason: "The DNS service restarted.".into() }],
			}
		);
	}

	#[test]
	fn a_member_windows_wouldnt_take_out_is_kept_tried_again_and_listed_until_it_is() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		let group = "chopin-0a1b2c3d-00112233445566ff";
		helper.handle(OWNER, Request::Join { agent: "E3-M6".into(), app_id: APP.into(), group: group.into() });
		*fake.refuse_removal.borrow_mut() = true;
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		let leaving = vec![Leaving { group: group.into(), agent: "E3-M6".into() }];
		let Response::Status { leaving: listed, .. } = helper.handle(OWNER, Request::Status) else { panic!() };
		assert_eq!(listed, leaving);
		// The next sweep tries again; once Windows takes it out, it is no longer listed.
		helper.handle(OWNER, Request::Sweep);
		let Response::Status { leaving: listed, .. } = helper.handle(OWNER, Request::Status) else { panic!() };
		assert_eq!(listed, leaving);
		*fake.refuse_removal.borrow_mut() = false;
		helper.handle(OWNER, Request::Sweep);
		let Response::Status { leaving: listed, .. } = helper.handle(OWNER, Request::Status) else { panic!() };
		assert!(listed.is_empty());
		let removals = fake.calls.borrow().iter().filter(|c| c.starts_with("remove S-1-5-21-1-2-3-1006")).count();
		assert_eq!(removals, 3);
	}

	#[test]
	fn a_member_joining_again_isnt_taken_out_by_its_earlier_refused_removal() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		let group = "chopin-0a1b2c3d-00112233445566ff";
		let join =
			|| helper.handle(OWNER, Request::Join { agent: "E3-M6".into(), app_id: APP.into(), group: group.into() });
		join();
		*fake.refuse_removal.borrow_mut() = true;
		helper.handle(OWNER, Request::Detach { agent: "E3-M6".into() });
		*fake.refuse_removal.borrow_mut() = false;
		join();
		helper.handle(OWNER, Request::Sweep);
		let Response::Status { leaving, .. } = helper.handle(OWNER, Request::Status) else { panic!() };
		assert!(leaving.is_empty());
		let removals = fake.calls.borrow().iter().filter(|c| c.starts_with("remove S-1-5-21-1-2-3-1006")).count();
		assert_eq!(removals, 1);
	}

	#[test]
	fn a_new_account_given_a_deleted_ones_name_joins_and_the_old_one_is_taken_out() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		let group = "chopin-0a1b2c3d-00112233445566ff";
		let join =
			|| helper.handle(OWNER, Request::Join { agent: "E3-M6".into(), app_id: APP.into(), group: group.into() });
		join();
		// Its account is deleted with no detach, and Windows gives the name to a new account.
		fake.markers
			.borrow_mut()
			.insert("E3-M6".into(), Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1009".into()) });
		join();
		let calls = fake.calls.borrow().clone();
		assert!(calls.iter().any(|c| c == &format!("add S-1-5-21-1-2-3-1009 to {group}")), "{calls:?}");
		assert!(calls.iter().any(|c| c == &format!("remove S-1-5-21-1-2-3-1006 from {group}")), "{calls:?}");
		// The new account stays a member through a sweep, since Windows records its SID for the name.
		helper.handle(OWNER, Request::Sweep);
		assert!(!fake.calls.borrow().iter().any(|c| c.starts_with("remove S-1-5-21-1-2-3-1009")));
		let found = memory.1.borrow()[group].clone();
		assert_eq!(found.members, [("E3-M6".to_string(), "S-1-5-21-1-2-3-1009".to_string())]);
	}

	#[test]
	fn a_sweep_takes_out_a_member_whose_name_windows_now_records_for_another_account() {
		let fake = fake();
		let memory = Memory::default();
		let helper = Helper { platform: &fake, store: &memory, owner: OWNER.into() };
		let group = "chopin-0a1b2c3d-00112233445566ff";
		helper.handle(OWNER, Request::Join { agent: "E3-M6".into(), app_id: APP.into(), group: group.into() });
		fake.markers
			.borrow_mut()
			.insert("E3-M6".into(), Marker { registration_id: APP.into(), sid: Some("S-1-5-21-1-2-3-1009".into()) });
		helper.handle(OWNER, Request::Sweep);
		assert!(fake.calls.borrow().iter().any(|c| c == &format!("remove S-1-5-21-1-2-3-1006 from {group}")));
		let found = memory.1.borrow()[group].clone();
		assert!(found.members.is_empty() && found.leaving.is_empty());
	}
}
