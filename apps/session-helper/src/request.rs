//! What the connector asks the helper, as one JSON line, and what the helper answers.
//!
//! Every field is checked here, before anything is looked up: a request that names an account,
//! an app, a port or a secret of any other shape is refused as malformed.

use serde::{Deserialize, Serialize};

use crate::jobs::{Kind, Pool, Share};

/// The longest request line the helper reads.
pub const REQUEST_LIMIT: usize = 64 * 1024;

/// A request, as parsed and checked.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Request {
	/// Give the session of `agent` a network compartment of its own, whose only way out is a relay
	/// to the owner's proxy on `proxy_port`, which opens each connection with `secret`; and, given
	/// its `share`, a job that holds every process of the session to it; `kind` says what the launch
	/// is, for a pool that shares one budget. With `end_with_owner`, the launch ends with the process that asked for
	/// it, the helper's pipe client (never a process a request names): its account's every process is ended, and the
	/// session detached, when that process exits, or when the helper starts again.
	Attach {
		agent: String,
		app_id: String,
		proxy_port: u16,
		secret: String,
		share: Option<Share>,
		kind: Option<Kind>,
		end_with_owner: bool,
	},
	/// Take the compartment back from the session of `agent`, and delete it.
	Detach { agent: String },
	/// Before the session of `agent` signs in, make it a member of `group`, the local group of one
	/// Planner's launches (made if it isn't there yet), which that Planner's folder is granted to.
	Join { agent: String, app_id: String, group: String },
	/// Delete `group`, its Planner forgotten.
	Drop { group: String },
	/// Detach every session of the owner's whose account or Windows session is gone.
	Sweep,
	/// Whether the helper answers, and how many sessions of the owner's it holds.
	Status,
	/// Hold the launches of the Chopin of `app_id` to `pool` together, from now on; and say what
	/// they use.
	Pool { app_id: String, pool: Pool },
	/// Whether Windows gives a launch a network of its own here: one made and deleted again.
	Probe,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Wire {
	op: String,
	#[serde(rename = "agentUserName")]
	agent: Option<String>,
	#[serde(rename = "appId")]
	app_id: Option<String>,
	#[serde(rename = "proxyPort")]
	proxy_port: Option<u32>,
	secret: Option<String>,
	group: Option<String>,
	#[serde(rename = "memoryMib")]
	memory_mib: Option<u32>,
	cpus: Option<u32>,
	kind: Option<String>,
	#[serde(rename = "sharedBudget")]
	shared_budget: Option<bool>,
	#[serde(rename = "endWithOwner")]
	end_with_owner: Option<bool>,
}

/// The helper's answer: `ok`, with what was asked for, or a refusal with a code and words.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum Response {
	Attached {
		ok: bool,
		compartment: u32,
		/// The Windows session the helper recorded for the attach, the one it mapped to the compartment: never looked up
		/// again to answer.
		#[serde(rename = "sessionId")]
		session_id: u32,
		/// The job the launch's programs join, by the launcher at `launcher`, where it was given a share.
		#[serde(skip_serializing_if = "Option::is_none")]
		job: Option<String>,
		#[serde(skip_serializing_if = "Option::is_none")]
		launcher: Option<String>,
		/// Whether the launch ends with the process that attached it (`Request::Attach`'s `end_with_owner`).
		#[serde(rename = "endWithOwner", skip_serializing_if = "std::ops::Not::not")]
		end_with_owner: bool,
	},
	/// What the pool's launches commit together now, in bytes, and how many there are; and whether
	/// the helper holds them to one shared budget, as asked.
	Pooled {
		ok: bool,
		#[serde(rename = "memoryUsed")]
		memory_used: u64,
		launches: usize,
		#[serde(rename = "sharedBudget", skip_serializing_if = "std::ops::Not::not")]
		shared_budget: bool,
	},
	Joined {
		ok: bool,
		sid: String,
	},
	Swept {
		ok: bool,
		removed: Vec<String>,
	},
	Status {
		ok: bool,
		version: &'static str,
		records: usize,
		leaving: Vec<Leaving>,
		ended: Vec<Ended>,
		/// That this helper ends a launch attached with `endWithOwner` when the process that attached it exits: a
		/// launcher asks this once at its start.
		#[serde(rename = "endWithOwner")]
		end_with_owner: bool,
	},
	Done {
		ok: bool,
	},
	Refused {
		ok: bool,
		code: &'static str,
		message: String,
	},
}

/// A launch the helper found must end, and why, as `status` lists them: the connector ends it and
/// says why. `code` is `out-of-memory` for a build the helper ended because its pool's memory was full.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Ended {
	#[serde(rename = "agentUserName")]
	pub agent: String,
	pub reason: String,
	#[serde(skip_serializing_if = "Option::is_none")]
	pub code: Option<&'static str>,
}

/// A member of a Planner's group Windows wouldn't take out yet, which the helper keeps trying to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Leaving {
	pub group: String,
	#[serde(rename = "agentUserName")]
	pub agent: String,
}

impl Response {
	pub fn refused(code: &'static str, message: impl Into<String>) -> Response {
		Response::Refused { ok: false, code, message: message.into() }
	}
}

/// An agent account's name as Windows makes them for isolation sessions: `E3-M6`.
pub fn agent_name(value: &str) -> bool {
	let mut parts = value.split('-');
	let (Some(a), Some(b), None) = (parts.next(), parts.next(), parts.next()) else { return false };
	let part = |p: &str| (1..=8).contains(&p.len()) && p.bytes().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit());
	part(a) && part(b)
}

/// A Chopin state directory's app id: `chopin-` and 8 lowercase hex digits.
pub fn chopin_app_id(value: &str) -> bool {
	value
		.strip_prefix("chopin-")
		.is_some_and(|hex| hex.len() == 8 && hex.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)))
}

/// A Planner's group, of any Chopin app id: `chopin-<8 lowercase hex>-<16 lowercase hex>`.
pub fn any_planner_group(group: &str) -> bool {
	let hex = |text: &str, length: usize| {
		text.len() == length && text.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
	};
	match group.strip_prefix("chopin-").and_then(|rest| rest.split_once('-')) {
		Some((owner, planner)) => hex(owner, 8) && hex(planner, 16),
		None => false,
	}
}

/// A Planner's group, of the Chopin of `app_id`: `chopin-<app id's 8 hex>-<16 hex>`.
pub fn planner_group(group: &str, app_id: &str) -> bool {
	let Some(app) = app_id.strip_prefix("chopin-") else { return false };
	any_planner_group(group)
		&& group.strip_prefix("chopin-").and_then(|r| r.split_once('-')).is_some_and(|(o, _)| o == app)
}

/// A launch's secret: 32 random bytes in unpadded base64url.
pub fn launch_secret(value: &str) -> bool {
	value.len() == 43 && value.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

/// Parses and checks one request line.
pub fn parse(line: &str) -> Result<Request, Response> {
	let malformed = |why: &str| Response::refused("malformed", why.to_string());
	if line.len() > REQUEST_LIMIT {
		return Err(malformed("The request is too long."));
	}
	let wire: Wire = serde_json::from_str(line).map_err(|_| malformed("The request isn't one the helper reads."))?;
	let agent = || match &wire.agent {
		Some(name) if agent_name(name) => Ok(name.clone()),
		_ => Err(malformed("agentUserName isn't an agent account's name.")),
	};
	let none_but = |allowed: &[&str]| {
		let given = [
			("agentUserName", wire.agent.is_some()),
			("appId", wire.app_id.is_some()),
			("proxyPort", wire.proxy_port.is_some()),
			("secret", wire.secret.is_some()),
			("group", wire.group.is_some()),
			("memoryMib", wire.memory_mib.is_some()),
			("cpus", wire.cpus.is_some()),
			("kind", wire.kind.is_some()),
			("sharedBudget", wire.shared_budget.is_some()),
			("endWithOwner", wire.end_with_owner.is_some()),
		];
		match given.iter().find(|(name, set)| *set && !allowed.contains(name)) {
			Some((name, _)) => Err(malformed(&format!("{name} doesn't belong in this request."))),
			None => Ok(()),
		}
	};
	let app_id = || match &wire.app_id {
		Some(id) if chopin_app_id(id) => Ok(id.clone()),
		_ => Err(malformed("appId isn't a Chopin app id.")),
	};
	// A share or a pool: at least 1 GiB, at most a machine's 1 PiB; at least one processor.
	let memory = || match wire.memory_mib {
		Some(mib) if (1024..=1 << 30).contains(&mib) => Ok(mib),
		_ => Err(malformed("memoryMib isn't a memory size from 1 GiB.")),
	};
	let cpus = || match wire.cpus {
		Some(cpus) if (1..=65_536).contains(&cpus) => Ok(cpus),
		_ => Err(malformed("cpus isn't a number of processors.")),
	};
	match wire.op.as_str() {
		"attach" => {
			none_but(&["agentUserName", "appId", "proxyPort", "secret", "memoryMib", "cpus", "kind", "endWithOwner"])?;
			let agent = agent()?;
			let app_id = match &wire.app_id {
				Some(id) if chopin_app_id(id) => id.clone(),
				_ => return Err(malformed("appId isn't a Chopin app id.")),
			};
			let proxy_port = match wire.proxy_port {
				Some(port) if (1024..=65535).contains(&port) => port as u16,
				_ => return Err(malformed("proxyPort isn't a port from 1024 to 65535.")),
			};
			let secret = match &wire.secret {
				Some(secret) if launch_secret(secret) => secret.clone(),
				_ => return Err(malformed("secret isn't a launch's secret.")),
			};
			// A share is both, or neither: a tools build has none.
			let share = match (wire.memory_mib, wire.cpus) {
				(None, None) => None,
				_ => Some(Share { memory_mib: memory()?, cpus: cpus()? }),
			};
			// What the launch is: only a launch given a share has a job for it to matter to.
			let kind = match &wire.kind {
				None => None,
				Some(_) if share.is_none() => return Err(malformed("kind belongs only with a share.")),
				Some(name) => match Kind::parse(name) {
					Some(kind) => Some(kind),
					None => return Err(malformed("kind isn't planner or build.")),
				},
			};
			let end_with_owner = wire.end_with_owner.unwrap_or(false);
			Ok(Request::Attach { agent, app_id, proxy_port, secret, share, kind, end_with_owner })
		}
		"join" => {
			none_but(&["agentUserName", "appId", "group"])?;
			let agent = agent()?;
			let app_id = match &wire.app_id {
				Some(id) if chopin_app_id(id) => id.clone(),
				_ => return Err(malformed("appId isn't a Chopin app id.")),
			};
			match &wire.group {
				Some(group) if planner_group(group, &app_id) => {
					Ok(Request::Join { agent, app_id, group: group.clone() })
				}
				_ => Err(malformed("group isn't one of this Chopin's Planner groups.")),
			}
		}
		"drop" => {
			none_but(&["group"])?;
			match &wire.group {
				Some(group) if any_planner_group(group) => Ok(Request::Drop { group: group.clone() }),
				_ => Err(malformed("group isn't a Planner group.")),
			}
		}
		"detach" => {
			none_but(&["agentUserName"])?;
			Ok(Request::Detach { agent: agent()? })
		}
		"sweep" => {
			none_but(&[])?;
			Ok(Request::Sweep)
		}
		"status" => {
			none_but(&[])?;
			Ok(Request::Status)
		}
		"probe" => {
			none_but(&[])?;
			Ok(Request::Probe)
		}
		"pool" => {
			none_but(&["appId", "memoryMib", "cpus", "sharedBudget"])?;
			let cpus = if wire.cpus.is_some() { Some(cpus()?) } else { None };
			let shared = wire.shared_budget.unwrap_or(false);
			Ok(Request::Pool { app_id: app_id()?, pool: Pool { memory_mib: memory()?, cpus, shared } })
		}
		_ => Err(malformed("op isn't attach, detach, join, drop, sweep, status, pool or probe.")),
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	const SECRET: &str = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO_-";

	#[test]
	fn an_attach_is_read_with_every_field_checked() {
		let line = format!(
			r#"{{"op":"attach","agentUserName":"E3-M6","appId":"chopin-0a1b2c3d","proxyPort":53129,"secret":"{SECRET}"}}"#
		);
		assert_eq!(
			parse(&line),
			Ok(Request::Attach {
				agent: "E3-M6".into(),
				app_id: "chopin-0a1b2c3d".into(),
				proxy_port: 53129,
				secret: SECRET.into(),
				share: None,
				kind: None,
				end_with_owner: false,
			})
		);
		let owned = format!(
			r#"{{"op":"attach","agentUserName":"E3-M6","appId":"chopin-0a1b2c3d","proxyPort":53129,"secret":"{SECRET}","endWithOwner":true}}"#
		);
		assert!(matches!(parse(&owned), Ok(Request::Attach { end_with_owner: true, .. })));
		// Only an attach may ask it; and it is a flag, never a process: no field names one.
		assert!(parse(r#"{"op":"detach","agentUserName":"E3-M6","endWithOwner":true}"#).is_err());
		assert!(parse(&owned.replace(r#""endWithOwner":true"#, r#""endWithOwner":1234"#)).is_err());
		assert!(parse(&owned.replace(r#""endWithOwner":true"#, r#""ownerPid":1234"#)).is_err());
		for bad in [
			r#""agentUserName":"e3-m6""#,
			r#""agentUserName":"E3M6""#,
			r#""agentUserName":"..\\E3-M6""#,
			r#""appId":"other-0a1b2c3d""#,
			r#""appId":"chopin-0A1B2C3D""#,
			r#""proxyPort":80"#,
			r#""proxyPort":70000"#,
			r#""secret":"short""#,
		] {
			let key = bad.split(':').next().unwrap();
			let mut fields = [
				r#""agentUserName":"E3-M6""#.to_string(),
				r#""appId":"chopin-0a1b2c3d""#.to_string(),
				r#""proxyPort":53129"#.to_string(),
				format!(r#""secret":"{SECRET}""#),
			];
			for field in fields.iter_mut() {
				if field.starts_with(key) {
					*field = bad.to_string();
				}
			}
			let line = format!(r#"{{"op":"attach",{}}}"#, fields.join(","));
			assert!(matches!(parse(&line), Err(Response::Refused { code: "malformed", .. })), "{line}");
		}
	}

	#[test]
	fn a_probe_names_nothing() {
		assert_eq!(parse(r#"{"op":"probe"}"#), Ok(Request::Probe));
		assert!(matches!(
			parse(r#"{"op":"probe","appId":"chopin-0a1b2c3d"}"#),
			Err(Response::Refused { code: "malformed", .. })
		));
	}

	#[test]
	fn an_attach_may_give_the_launchs_share_whole() {
		let line = |more: &str| {
			format!(
				r#"{{"op":"attach","agentUserName":"E3-M6","appId":"chopin-0a1b2c3d","proxyPort":53129,"secret":"{SECRET}"{more}}}"#
			)
		};
		assert!(matches!(
			parse(&line(r#","memoryMib":4096,"cpus":2"#)),
			Ok(Request::Attach { share: Some(Share { memory_mib: 4096, cpus: 2 }), .. })
		));
		for bad in
			[r#","memoryMib":4096"#, r#","cpus":2"#, r#","memoryMib":512,"cpus":2"#, r#","memoryMib":4096,"cpus":0"#]
		{
			assert!(matches!(parse(&line(bad)), Err(Response::Refused { code: "malformed", .. })), "{bad}");
		}
	}

	#[test]
	fn an_attach_with_a_share_may_say_whether_it_is_a_planner_or_a_build() {
		let line = |more: &str| {
			format!(
				r#"{{"op":"attach","agentUserName":"E3-M6","appId":"chopin-0a1b2c3d","proxyPort":53129,"secret":"{SECRET}"{more}}}"#
			)
		};
		for (name, kind) in [("planner", Kind::Planner), ("build", Kind::Build)] {
			let request = parse(&line(&format!(r#","memoryMib":4096,"cpus":2,"kind":"{name}""#)));
			assert!(matches!(request, Ok(Request::Attach { kind: Some(k), .. }) if k == kind), "{name}");
		}
		// Without a share there is no job for it to matter to; and only the two kinds.
		for bad in [
			r#","kind":"build""#,
			r#","memoryMib":4096,"cpus":2,"kind":"Planner""#,
			r#","memoryMib":4096,"cpus":2,"kind":"""#,
		] {
			assert!(matches!(parse(&line(bad)), Err(Response::Refused { code: "malformed", .. })), "{bad}");
		}
	}

	#[test]
	fn a_pool_names_its_chopin_and_its_limits() {
		assert_eq!(
			parse(r#"{"op":"pool","appId":"chopin-0a1b2c3d","memoryMib":59392,"cpus":8}"#),
			Ok(Request::Pool {
				app_id: "chopin-0a1b2c3d".into(),
				pool: Pool { memory_mib: 59392, cpus: Some(8), shared: false }
			})
		);
		assert_eq!(
			parse(r#"{"op":"pool","appId":"chopin-0a1b2c3d","memoryMib":59392}"#),
			Ok(Request::Pool {
				app_id: "chopin-0a1b2c3d".into(),
				pool: Pool { memory_mib: 59392, cpus: None, shared: false }
			})
		);
		// A pool runner's launches share its whole budget, where the connector asks.
		assert_eq!(
			parse(r#"{"op":"pool","appId":"chopin-0a1b2c3d","memoryMib":28672,"sharedBudget":true}"#),
			Ok(Request::Pool {
				app_id: "chopin-0a1b2c3d".into(),
				pool: Pool { memory_mib: 28672, cpus: None, shared: true }
			})
		);
		for bad in [
			r#"{"op":"pool","memoryMib":59392}"#,
			r#"{"op":"pool","appId":"chopin-0a1b2c3d"}"#,
			r#"{"op":"pool","appId":"chopin-0a1b2c3d","memoryMib":59392,"agentUserName":"E3-M6"}"#,
			r#"{"op":"pool","appId":"chopin-0a1b2c3d","memoryMib":59392,"sharedBudget":1}"#,
			r#"{"op":"pool","appId":"chopin-0a1b2c3d","memoryMib":59392,"kind":"build"}"#,
		] {
			assert!(matches!(parse(bad), Err(Response::Refused { code: "malformed", .. })), "{bad}");
		}
	}

	#[test]
	fn other_requests_take_only_their_own_fields() {
		assert_eq!(parse(r#"{"op":"detach","agentUserName":"K7-A8"}"#), Ok(Request::Detach { agent: "K7-A8".into() }));
		assert_eq!(parse(r#"{"op":"sweep"}"#), Ok(Request::Sweep));
		assert_eq!(parse(r#"{"op":"status"}"#), Ok(Request::Status));
		for bad in [
			r#"{"op":"detach","agentUserName":"K7-A8","proxyPort":2000}"#,
			r#"{"op":"sweep","agentUserName":"K7-A8"}"#,
			r#"{"op":"exec","agentUserName":"K7-A8"}"#,
			r#"{"op":"status","path":"C:\\Windows"}"#,
			"not json",
		] {
			assert!(matches!(parse(bad), Err(Response::Refused { code: "malformed", .. })), "{bad}");
		}
		assert!(parse(&"x".repeat(REQUEST_LIMIT + 1)).is_err());
	}

	#[test]
	fn a_join_names_one_of_this_chopins_planner_groups() {
		let app = "chopin-0a1b2c3d";
		let group = "chopin-0a1b2c3d-00112233445566ff";
		assert_eq!(
			parse(&format!(r#"{{"op":"join","agentUserName":"E3-M6","appId":"{app}","group":"{group}"}}"#)),
			Ok(Request::Join { agent: "E3-M6".into(), app_id: app.into(), group: group.into() })
		);
		for bad in [
			"chopin-ffffffff-00112233445566ff",
			"chopin-0a1b2c3d-short",
			"Administrators",
			"chopin-0a1b2c3d-00112233445566FF",
		] {
			let line = format!(r#"{{"op":"join","agentUserName":"E3-M6","appId":"{app}","group":"{bad}"}}"#);
			assert!(matches!(parse(&line), Err(Response::Refused { code: "malformed", .. })), "{bad}");
		}
		assert_eq!(parse(&format!(r#"{{"op":"drop","group":"{group}"}}"#)), Ok(Request::Drop { group: group.into() }));
		for bad in ["Users", "chopin-short", "chopin-0a1b2c3d-short", "chopin-0A1B2C3D-00112233445566ff"] {
			assert!(
				matches!(
					parse(&format!(r#"{{"op":"drop","group":"{bad}"}}"#)),
					Err(Response::Refused { code: "malformed", .. })
				),
				"{bad}"
			);
		}
	}

	#[test]
	fn answers_are_one_json_object() {
		let said = |r: Response| serde_json::to_string(&r).unwrap();
		assert_eq!(
			said(Response::Attached {
				ok: true,
				compartment: 7,
				session_id: 3,
				job: None,
				launcher: None,
				end_with_owner: false
			}),
			r#"{"ok":true,"compartment":7,"sessionId":3}"#
		);
		assert_eq!(
			said(Response::Attached {
				ok: true,
				compartment: 7,
				session_id: 3,
				job: None,
				launcher: None,
				end_with_owner: true
			}),
			r#"{"ok":true,"compartment":7,"sessionId":3,"endWithOwner":true}"#
		);
		assert_eq!(
			said(Response::Attached {
				ok: true,
				compartment: 7,
				session_id: 3,
				job: Some("Global\\chopin-launch-0".into()),
				launcher: Some("C:\\h.exe".into()),
				end_with_owner: false,
			}),
			r#"{"ok":true,"compartment":7,"sessionId":3,"job":"Global\\chopin-launch-0","launcher":"C:\\h.exe"}"#
		);
		// A pool held as before answers as before; one sharing its budget says so.
		assert_eq!(
			said(Response::Pooled { ok: true, memory_used: 5, launches: 1, shared_budget: false }),
			r#"{"ok":true,"memoryUsed":5,"launches":1}"#
		);
		assert_eq!(
			said(Response::Pooled { ok: true, memory_used: 5, launches: 1, shared_budget: true }),
			r#"{"ok":true,"memoryUsed":5,"launches":1,"sharedBudget":true}"#
		);
		let ended = |code| Ended { agent: "E3-M6".into(), reason: "Stopped.".into(), code };
		assert_eq!(
			said(Response::Status {
				ok: true,
				version: "1",
				records: 1,
				leaving: Vec::new(),
				ended: vec![ended(None), ended(Some("out-of-memory"))],
				end_with_owner: true,
			}),
			concat!(
				r#"{"ok":true,"version":"1","records":1,"leaving":[],"ended":["#,
				r#"{"agentUserName":"E3-M6","reason":"Stopped."},"#,
				r#"{"agentUserName":"E3-M6","reason":"Stopped.","code":"out-of-memory"}],"endWithOwner":true}"#
			)
		);
		assert_eq!(said(Response::refused("not-yours", "No.")), r#"{"ok":false,"code":"not-yours","message":"No."}"#);
	}
}
