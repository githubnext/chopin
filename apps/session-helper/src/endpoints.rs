//! Which of the machine's endpoints keep each launch's agent account out, and how a port's DACL says
//! so. A session's network compartment keeps its own sockets from leaving except through the relay,
//! but some services act for a caller from outside it: the DNS Client resolves names, WinHTTP's
//! auto-proxy service fetches a PAC URL, the print spooler reaches printer hosts. And every other
//! interactive session's UI (its text input, its desktop composition, its shell) answers ALPC calls
//! from any session. Each is closed to an agent by a deny ACE for its account, first in the DACL of
//! each of the named ALPC ports it serves on.

/// The services that act for a caller beyond its compartment, whose every named ALPC port denies
/// every agent.
pub const SERVICES: [&str; 3] = ["Dnscache", "WinHttpAutoProxySvc", "Spooler"];

/// The service whose restart the helper watches closely: what reaches it in the moment before its
/// ports deny agents again is a lookup a launch keeps for its whole life.
pub const DNS_SERVICE: &str = "Dnscache";

/// The DNS Client's own port, which a restart of it is ready to answer on once it is made again.
pub const DNS_PORT: &str = "\\RPC Control\\DNSResolver";

/// Whether `name`, a named ALPC port of a process in an interactive session, is one of that
/// session's UI: text input (`msctf.server`), desktop composition (`DwmApiPort`), the shell's
/// (`CoreUI`) and shell infrastructure's (`SIPC_`).
pub fn ui_port(name: &str) -> bool {
	["msctf.server", "DwmApiPort", "CoreUI", "SIPC_"].iter().any(|part| name.contains(part))
}

/// An attached launch: its agent account's SID, and the Windows session it runs in.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Agent {
	pub sid: String,
	pub session: u32,
}

/// The agents a port denies: a service's, every agent; a UI port of interactive session `session`,
/// every agent but those running in that session.
pub fn denied_on(agents: &[Agent], session: Option<u32>) -> Vec<String> {
	agents.iter().filter(|agent| Some(agent.session) != session).map(|agent| agent.sid.clone()).collect()
}

/// The deny ACE the helper puts first in a port's DACL for `sid`: no connecting, and none of the
/// standard rights.
pub fn deny_ace(sid: &str) -> String {
	format!("(D;;0x1f0001;;;{sid})")
}

/// The ACEs of an SDDL ACL, `(...)` each, nested parentheses (a conditional ACE's) kept whole.
fn aces(list: &str) -> Option<Vec<&str>> {
	let mut found = Vec::new();
	let mut depth = 0usize;
	let mut start = 0usize;
	for (at, c) in list.char_indices() {
		match c {
			'(' => {
				if depth == 0 {
					start = at;
				}
				depth += 1;
			}
			')' => {
				depth = depth.checked_sub(1)?;
				if depth == 0 {
					found.push(&list[start..=at]);
				}
			}
			_ if depth == 0 => return None,
			_ => {}
		}
	}
	(depth == 0).then_some(found)
}

/// `dacl`, a DACL as SDDL (`D:` and its flags, then its ACEs), with exactly the helper's deny ACEs
/// for `deny` first: theirs for any other agent of `agents` (attached, or gone now) taken out, and
/// every other ACE kept as it was, in order. None when it already is so, or isn't a DACL the helper
/// can read.
pub fn with_denies(dacl: &str, deny: &[String], agents: &[String]) -> Option<String> {
	let body = dacl.strip_prefix("D:")?;
	let first = body.find('(').unwrap_or(body.len());
	let (flags, list) = body.split_at(first);
	// A null DACL lets everyone in, and has no ACL to put an ACE in.
	if flags.contains("NO_ACCESS_CONTROL") {
		return None;
	}
	let ours = |ace: &str| {
		let inner = &ace[1..ace.len() - 1];
		inner
			.strip_prefix("D;;0x1f0001;;;")
			.is_some_and(|sid| agents.iter().chain(deny).any(|known| known.eq_ignore_ascii_case(sid)))
	};
	let all = aces(list)?;
	let kept: Vec<&str> = all.iter().copied().filter(|ace| !ours(ace)).collect();
	let wanted: Vec<String> = deny.iter().map(|sid| deny_ace(sid)).collect();
	let now: Vec<&str> = all.iter().copied().filter(|ace| ours(ace)).collect();
	if now.len() == wanted.len()
		&& now.iter().zip(&wanted).all(|(a, b)| a.eq_ignore_ascii_case(b))
		&& all.starts_with(&now)
	{
		return None;
	}
	Some(format!("D:{flags}{}{}", wanted.concat(), kept.concat()))
}

#[cfg(test)]
mod tests {
	use super::*;

	const A: &str = "S-1-5-21-1-2-3-1001";
	const B: &str = "S-1-5-21-1-2-3-1002";

	#[test]
	fn a_port_gets_the_agents_deny_ace_first_and_keeps_the_rest() {
		let dacl = "D:(A;;0x1f0001;;;WD)(A;;0x1f0001;;;SY)";
		assert_eq!(
			with_denies(dacl, &[A.into()], &[A.into()]).as_deref(),
			Some("D:(D;;0x1f0001;;;S-1-5-21-1-2-3-1001)(A;;0x1f0001;;;WD)(A;;0x1f0001;;;SY)")
		);
		// Its flags stay, and a conditional ACE's parentheses with them.
		let flagged = "D:P(A;;0x1f0001;;;WD)(XA;;0x1;;;WD;(@User.x == 1))";
		assert_eq!(
			with_denies(flagged, &[A.into()], &[]).as_deref(),
			Some("D:P(D;;0x1f0001;;;S-1-5-21-1-2-3-1001)(A;;0x1f0001;;;WD)(XA;;0x1;;;WD;(@User.x == 1))")
		);
	}

	#[test]
	fn a_port_already_as_wanted_is_left_alone() {
		let dacl = "D:(D;;0x1f0001;;;S-1-5-21-1-2-3-1001)(A;;0x1f0001;;;WD)";
		assert_eq!(with_denies(dacl, &[A.into()], &[A.into(), B.into()]), None);
	}

	#[test]
	fn an_agent_gone_is_taken_out_and_nothing_else_is() {
		// Another product's deny ACE for some account, and one with other rights, stay.
		let dacl = "D:(D;;0x1f0001;;;S-1-5-21-1-2-3-1002)(D;;0x1f0001;;;S-1-5-21-9-9-9-500)(D;;0x1;;;S-1-5-21-1-2-3-1002)(A;;0x1f0001;;;WD)";
		assert_eq!(
			with_denies(dacl, &[], &[B.into()]).as_deref(),
			Some("D:(D;;0x1f0001;;;S-1-5-21-9-9-9-500)(D;;0x1;;;S-1-5-21-1-2-3-1002)(A;;0x1f0001;;;WD)")
		);
	}

	#[test]
	fn a_deny_ace_moved_from_first_place_is_put_back() {
		let dacl = "D:(A;;0x1f0001;;;WD)(D;;0x1f0001;;;S-1-5-21-1-2-3-1001)";
		assert_eq!(
			with_denies(dacl, &[A.into()], &[]).as_deref(),
			Some("D:(D;;0x1f0001;;;S-1-5-21-1-2-3-1001)(A;;0x1f0001;;;WD)")
		);
	}

	#[test]
	fn what_isnt_a_dacl_the_helper_reads_is_left_alone() {
		assert_eq!(with_denies("O:SYG:SY", &[A.into()], &[]), None);
		assert_eq!(with_denies("D:(A;;0x1;;;WD", &[A.into()], &[]), None);
		assert_eq!(with_denies("D:(A;;0x1;;;WD)junk", &[A.into()], &[]), None);
		assert_eq!(with_denies("D:NO_ACCESS_CONTROL", &[A.into()], &[]), None);
	}

	#[test]
	fn a_ui_port_denies_every_agent_but_its_own_sessions() {
		let agents = [Agent { sid: A.into(), session: 2 }, Agent { sid: B.into(), session: 3 }];
		assert_eq!(denied_on(&agents, Some(1)), vec![A.to_string(), B.to_string()]);
		assert_eq!(denied_on(&agents, Some(2)), vec![B.to_string()]);
		assert_eq!(denied_on(&agents, None), vec![A.to_string(), B.to_string()]);
		assert!(ui_port("\\Sessions\\1\\Windows\\DwmApiPort"));
		assert!(ui_port("\\BaseNamedObjects\\msctf.serverDefault1"));
		assert!(ui_port("\\Sessions\\1\\BaseNamedObjects\\[CoreUI]-PID(1234)-TID(5678) 1a2b"));
		assert!(!ui_port("\\RPC Control\\LRPC-1a2b3c"));
	}
}
