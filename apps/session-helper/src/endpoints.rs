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

/// Result of computing the desired DACL edit for a port.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DaclEdit {
	/// The DACL already has the exact required deny ACEs first and none of the removed agents' ACEs.
	Unchanged,
	/// The DACL must be rewritten to this SDDL string.
	Changed(String),
	/// The DACL could not be safely parsed or edited (e.g. null DACL `NO_ACCESS_CONTROL` or malformed).
	Unreadable(&'static str),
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
/// every other ACE kept as it was, in order. Distinguishes already-compliant DACLs (`Unchanged`)
/// from unreadable/null DACLs (`Unreadable`) so callers fail closed on unreadable endpoints.
pub fn with_denies(dacl: &str, deny: &[String], agents: &[String]) -> DaclEdit {
	let Some(body) = dacl.strip_prefix("D:") else {
		return DaclEdit::Unreadable("security descriptor has no DACL");
	};
	let first = body.find('(').unwrap_or(body.len());
	let (flags, list) = body.split_at(first);
	// A null DACL lets everyone in, and has no ACL to put an ACE in.
	if flags.contains("NO_ACCESS_CONTROL") {
		return DaclEdit::Unreadable("DACL is NO_ACCESS_CONTROL (null DACL)");
	}
	let Some(all) = aces(list) else {
		return DaclEdit::Unreadable("malformed ACE list in DACL");
	};
	let ours = |ace: &str| {
		let inner = &ace[1..ace.len() - 1];
		inner
			.strip_prefix("D;;0x1f0001;;;")
			.is_some_and(|sid| agents.iter().chain(deny).any(|known| known.eq_ignore_ascii_case(sid)))
	};
	let kept: Vec<&str> = all.iter().copied().filter(|ace| !ours(ace)).collect();
	let wanted: Vec<String> = deny.iter().map(|sid| deny_ace(sid)).collect();
	let now: Vec<&str> = all.iter().copied().filter(|ace| ours(ace)).collect();
	if now.len() == wanted.len()
		&& now.iter().zip(&wanted).all(|(a, b)| a.eq_ignore_ascii_case(b))
		&& all.starts_with(&now)
	{
		return DaclEdit::Unchanged;
	}
	DaclEdit::Changed(format!("D:{flags}{}{}", wanted.concat(), kept.concat()))
}

/// TrustedInstaller SID on Windows.
const TRUSTED_INSTALLER_SID: &str = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";

/// File/directory access bits that permit modifying, deleting, replacing, or re-ACLing an object:
/// FILE_WRITE_DATA (0x2) | FILE_APPEND_DATA (0x4) | FILE_WRITE_EA (0x10) | FILE_DELETE_CHILD (0x40)
/// | FILE_WRITE_ATTRIBUTES (0x100) | DELETE (0x10000) | WRITE_DAC (0x40000) | WRITE_OWNER (0x80000)
/// | GENERIC_ALL (0x10000000) | GENERIC_WRITE (0x40000000).
const FILE_MODIFY_MASK: u32 = 0x500D_0156;
/// On a Windows volume root (`C:\`), Authenticated Users hold `FILE_ADD_SUBDIRECTORY` (`LC` = 0x4)
/// to create new top-level folders, without rights to delete, rename, or alter existing directories.
const VOLUME_ROOT_MODIFY_MASK: u32 = FILE_MODIFY_MASK & !0x0000_0004;

fn is_admin_trustee(trustee: &str) -> bool {
	trustee.eq_ignore_ascii_case("SY")
		|| trustee.eq_ignore_ascii_case("BA")
		|| trustee.eq_ignore_ascii_case("S-1-5-18")
		|| trustee.eq_ignore_ascii_case("S-1-5-32-544")
		|| trustee.eq_ignore_ascii_case(TRUSTED_INSTALLER_SID)
}

fn sddl_rights_allow_modify(rights: &str, allow_append_subdir: bool) -> bool {
	let forbidden_mask = if allow_append_subdir { VOLUME_ROOT_MODIFY_MASK } else { FILE_MODIFY_MASK };
	if let Some(hex) = rights.strip_prefix("0x").or_else(|| rights.strip_prefix("0X")) {
		return u32::from_str_radix(hex, 16).map_or(true, |mask| (mask & forbidden_mask) != 0);
	}
	// Two-letter SDDL access-right tokens; only standard read/execute tokens are safe for non-admins
	// (plus `LC` = 0x4 `FILE_ADD_SUBDIRECTORY` on a volume root).
	if (rights.len() & 1) != 0 {
		return true;
	}
	let mut i = 0;
	while i + 2 <= rights.len() {
		let token = &rights[i..i + 2];
		match token {
			"FR" | "FX" | "GR" | "GX" | "RC" => {}
			"LC" if allow_append_subdir => {}
			_ => return true,
		}
		i += 2;
	}
	false
}

fn check_path_sddl(sddl: &str, allow_append_subdir: bool) -> Result<(), String> {
	// Extract owner (`O:<sid>`) up to the next section (`G:`, `D:`, `S:`).
	let owner = sddl
		.strip_prefix("O:")
		.map(|rest| {
			let end = ["G:", "D:", "S:"].iter().filter_map(|tag| rest.find(tag)).min().unwrap_or(rest.len());
			&rest[..end]
		})
		.ok_or_else(|| "Security descriptor has no owner.".to_string())?;
	if !is_admin_trustee(owner) {
		return Err(format!("owned by non-administrator {owner}"));
	}
	let dacl_start = sddl.find("D:").ok_or_else(|| "Security descriptor has no DACL.".to_string())?;
	let after_d = &sddl[dacl_start + 2..];
	let dacl_end = after_d.find("S:").unwrap_or(after_d.len());
	let body = &after_d[..dacl_end];
	let first = body.find('(').unwrap_or(body.len());
	let (flags, list) = body.split_at(first);
	if flags.contains("NO_ACCESS_CONTROL") {
		return Err("has a null DACL (writable by everyone)".into());
	}
	let all = aces(list).ok_or_else(|| "DACL couldn't be parsed.".to_string())?;
	for ace in all {
		let inner = &ace[1..ace.len() - 1];
		let parts: Vec<&str> = inner.split(';').collect();
		if parts.len() < 6 {
			return Err(format!("malformed ACE {ace}"));
		}
		let (ace_type, ace_flags, rights, trustee) = (parts[0], parts[1], parts[2], parts[5]);
		// Only Allow ACEs that actually apply to this object (not Inherit-Only `IO`) grant access.
		if !matches!(ace_type, "A" | "XA" | "OA") {
			continue;
		}
		if ace_flags.contains("IO") {
			continue;
		}
		if !is_admin_trustee(trustee) && sddl_rights_allow_modify(rights, allow_append_subdir) {
			return Err(format!("grants write or modify access ({rights}) to non-administrator {trustee}"));
		}
	}
	Ok(())
}

/// Checks an SDDL string (`O:...D:...`) for an executable or any non-root ancestor directory to
/// verify that only SYSTEM, Administrators, or TrustedInstaller own or can modify it.
pub fn install_path_safe(sddl: &str) -> Result<(), String> {
	check_path_sddl(sddl, false)
}

/// Protected DACL applied to the `ChopinSessionHelper` service object at install (both create and
/// upgrade): only SYSTEM (`SY`) and Administrators (`BA`) get full/control rights including
/// `SERVICE_USER_DEFINED_CONTROL` (`CR`, needed for control 128), stop (`WP`), and reconfiguration
/// (`DC`); Authenticated Users (`AU`), Interactive (`IU`), and Service (`SU`) keep only read/status
/// rights (`CCLCSWLORC` = query config/status, enumerate dependents, interrogate, read control) so
/// the unprivileged connector can verify the service without being able to stop or control it.
pub const SERVICE_DACL: &str =
	"D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;CCLCSWLORC;;;AU)(A;;CCLCSWLORC;;;IU)(A;;CCLCSWLORC;;;SU)";

/// Read-only service access mask allowed for non-administrators:
/// `SERVICE_QUERY_CONFIG (0x1) | SERVICE_QUERY_STATUS (0x4) | SERVICE_ENUMERATE_DEPENDENTS (0x8)
/// | SERVICE_INTERROGATE (0x80) | READ_CONTROL (0x20000)`.
const SERVICE_READ_ONLY_MASK: u32 = 0x0002_008D;

fn service_rights_read_only(rights: &str) -> bool {
	if let Some(hex) = rights.strip_prefix("0x").or_else(|| rights.strip_prefix("0X")) {
		return u32::from_str_radix(hex, 16).is_ok_and(|mask| (mask & !SERVICE_READ_ONLY_MASK) == 0);
	}
	if (rights.len() & 1) != 0 {
		return false;
	}
	let mut i = 0;
	while i + 2 <= rights.len() {
		match &rights[i..i + 2] {
			// CC=QUERY_CONFIG, LC=QUERY_STATUS, SW=ENUM_DEPENDENTS, LO=INTERROGATE, RC=READ_CONTROL.
			// Explicitly excludes CR (USER_DEFINED_CONTROL), RP (START), WP (STOP), DT (PAUSE),
			// DC (CHANGE_CONFIG), SD/WD/WO, GA/GW/GX.
			"CC" | "LC" | "SW" | "LO" | "RC" => {}
			_ => return false,
		}
		i += 2;
	}
	true
}

/// Validates that a service DACL SDDL is protected (`D:P`), grants non-administrators no control,
/// stop, start, or configuration rights (especially no `CR`/`GA`/`GX`/`WP`/`DC`), and preserves
/// read/status query access (`CC` + `LC`) for the unprivileged connector.
pub fn service_dacl_safe(sddl: &str) -> Result<(), String> {
	let body = sddl.strip_prefix("D:").ok_or_else(|| "Service SDDL has no DACL.".to_string())?;
	let first = body.find('(').unwrap_or(body.len());
	let (flags, list) = body.split_at(first);
	if flags.contains("NO_ACCESS_CONTROL") {
		return Err("Service DACL is null.".into());
	}
	if !flags.contains('P') {
		return Err("Service DACL must be protected (D:P).".into());
	}
	let all = aces(list).ok_or_else(|| "Service DACL couldn't be parsed.".to_string())?;
	let mut au_can_query = false;
	let mut iu_can_query = false;
	for ace in all {
		let inner = &ace[1..ace.len() - 1];
		let parts: Vec<&str> = inner.split(';').collect();
		if parts.len() < 6 {
			return Err(format!("malformed ACE {ace}"));
		}
		let (ace_type, rights, trustee) = (parts[0], parts[2], parts[5]);
		if !matches!(ace_type, "A" | "XA" | "OA") {
			continue;
		}
		if !is_admin_trustee(trustee) {
			if !service_rights_read_only(rights) {
				return Err(format!("grants privileged service rights ({rights}) to non-administrator {trustee}"));
			}
			let can_query = rights.contains("CC") && rights.contains("LC");
			if trustee.eq_ignore_ascii_case("AU") && can_query {
				au_can_query = true;
			}
			if trustee.eq_ignore_ascii_case("IU") && can_query {
				iu_can_query = true;
			}
		}
	}
	if !au_can_query || !iu_can_query {
		return Err("Service DACL must allow AU and IU to query config/status (CC+LC).".into());
	}
	Ok(())
}

/// Checks an SDDL string for a volume root (such as `C:\`): requires an admin owner and refuses
/// delete/write/DAC/owner rights for non-administrators, while allowing Windows' default
/// `FILE_ADD_SUBDIRECTORY` (`LC` = 0x4) create-folder right for Authenticated Users.
pub fn install_volume_root_safe(sddl: &str) -> Result<(), String> {
	check_path_sddl(sddl, true)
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
			with_denies(dacl, &[A.into()], &[A.into()]),
			DaclEdit::Changed("D:(D;;0x1f0001;;;S-1-5-21-1-2-3-1001)(A;;0x1f0001;;;WD)(A;;0x1f0001;;;SY)".into())
		);
		// Its flags stay, and a conditional ACE's parentheses with them.
		let flagged = "D:P(A;;0x1f0001;;;WD)(XA;;0x1;;;WD;(@User.x == 1))";
		assert_eq!(
			with_denies(flagged, &[A.into()], &[]),
			DaclEdit::Changed(
				"D:P(D;;0x1f0001;;;S-1-5-21-1-2-3-1001)(A;;0x1f0001;;;WD)(XA;;0x1;;;WD;(@User.x == 1))".into()
			)
		);
	}

	#[test]
	fn a_port_already_as_wanted_is_left_alone() {
		let dacl = "D:(D;;0x1f0001;;;S-1-5-21-1-2-3-1001)(A;;0x1f0001;;;WD)";
		assert_eq!(with_denies(dacl, &[A.into()], &[A.into(), B.into()]), DaclEdit::Unchanged);
	}

	#[test]
	fn an_agent_gone_is_taken_out_and_nothing_else_is() {
		// Another product's deny ACE for some account, and one with other rights, stay.
		let dacl = "D:(D;;0x1f0001;;;S-1-5-21-1-2-3-1002)(D;;0x1f0001;;;S-1-5-21-9-9-9-500)(D;;0x1;;;S-1-5-21-1-2-3-1002)(A;;0x1f0001;;;WD)";
		assert_eq!(
			with_denies(dacl, &[], &[B.into()]),
			DaclEdit::Changed(
				"D:(D;;0x1f0001;;;S-1-5-21-9-9-9-500)(D;;0x1;;;S-1-5-21-1-2-3-1002)(A;;0x1f0001;;;WD)".into()
			)
		);
	}

	#[test]
	fn a_deny_ace_moved_from_first_place_is_put_back() {
		let dacl = "D:(A;;0x1f0001;;;WD)(D;;0x1f0001;;;S-1-5-21-1-2-3-1001)";
		assert_eq!(
			with_denies(dacl, &[A.into()], &[]),
			DaclEdit::Changed("D:(D;;0x1f0001;;;S-1-5-21-1-2-3-1001)(A;;0x1f0001;;;WD)".into())
		);
	}

	#[test]
	fn what_isnt_a_dacl_the_helper_reads_is_reported_unreadable() {
		assert!(matches!(with_denies("O:SYG:SY", &[A.into()], &[]), DaclEdit::Unreadable(_)));
		assert!(matches!(with_denies("D:(A;;0x1;;;WD", &[A.into()], &[]), DaclEdit::Unreadable(_)));
		assert!(matches!(with_denies("D:(A;;0x1;;;WD)junk", &[A.into()], &[]), DaclEdit::Unreadable(_)));
		assert!(matches!(with_denies("D:NO_ACCESS_CONTROL", &[A.into()], &[]), DaclEdit::Unreadable(_)));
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

	#[test]
	fn install_path_check_accepts_program_files_and_refuses_user_writable_paths() {
		// Exact Windows 11 SDDLs for C:\Program Files\Chopin and its exe.
		let dir_sddl = concat!(
			"O:BAG:S-1-5-21-2759721941-2096544666-1513421812-513",
			"D:AI(A;ID;FA;;;S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464)",
			"(A;CIIOID;GA;;;S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464)",
			"(A;ID;FA;;;SY)(A;OICIIOID;GA;;;SY)(A;ID;FA;;;BA)(A;OICIIOID;GA;;;BA)",
			"(A;ID;0x1200a9;;;BU)(A;OICIIOID;GXGR;;;BU)(A;OICIIOID;GA;;;CO)",
			"(A;ID;0x1200a9;;;AC)(A;OICIIOID;GXGR;;;AC)",
			"(A;ID;0x1200a9;;;S-1-15-2-2)(A;OICIIOID;GXGR;;;S-1-15-2-2)"
		);
		let exe_sddl = concat!(
			"O:BAG:S-1-5-21-2759721941-2096544666-1513421812-513",
			"D:AI(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;ID;0x1200a9;;;BU)",
			"(A;ID;0x1200a9;;;AC)(A;ID;0x1200a9;;;S-1-15-2-2)"
		);
		assert_eq!(install_path_safe(dir_sddl), Ok(()));
		assert_eq!(install_path_safe(exe_sddl), Ok(()));

		// User-owned path.
		assert!(install_path_safe("O:S-1-5-21-1-2-3-1001G:DUD:P(A;;FA;;;SY)(A;;FA;;;BA)").is_err());
		// Authenticated Users with Modify (0x1301bf).
		assert!(install_path_safe("O:BAG:SYD:AI(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1301bf;;;AU)").is_err());
		// Builtin Users with generic write.
		assert!(install_path_safe("O:BAG:SYD:AI(A;;FA;;;SY)(A;;FA;;;BA)(A;;GW;;;BU)").is_err());
		// LC (0x4 = FILE_ADD_SUBDIRECTORY) and RP (0x10 = FILE_WRITE_EA) are refused on non-root paths.
		assert!(install_path_safe("O:BAG:SYD:AI(A;;FA;;;SY)(A;;FA;;;BA)(A;;LC;;;AU)").is_err());
		assert!(install_path_safe("O:BAG:SYD:AI(A;;FA;;;SY)(A;;FA;;;BA)(A;;RP;;;AU)").is_err());
		// Null DACL.
		assert!(install_path_safe("O:BAG:SYD:NO_ACCESS_CONTROL").is_err());

		// Real Windows 11 SDDL for C:\ (allows Authenticated Users LC=0x4 only on the volume root,
		// while still rejecting delete/write-data/RP on the volume root).
		let root_sddl = concat!(
			"O:S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464G:SY",
			"D:(A;OICIIO;SDGXGWGR;;;AU)(A;;LC;;;AU)(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)",
			"(A;OICI;0x1200a9;;;BU)(A;;0x1000a1;;;S-1-15-3-65536-1888954469-739942743-1668119174-2468466756-4239452838-1296943325-355587736-700089176)"
		);
		let program_files_sddl = concat!(
			"O:S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
			"G:S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464",
			"D:PAI(A;OICIIO;GA;;;CO)(A;OICIIO;GA;;;SY)(A;;0x1301bf;;;SY)(A;OICIIO;GA;;;BA)(A;;0x1301bf;;;BA)",
			"(A;OICIIO;GXGR;;;BU)(A;;0x1200a9;;;BU)(A;CIIO;GA;;;S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464)",
			"(A;;FA;;;S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464)",
			"(A;;0x1200a9;;;AC)(A;OICIIO;GXGR;;;AC)(A;;0x1200a9;;;S-1-15-2-2)(A;OICIIO;GXGR;;;S-1-15-2-2)"
		);
		assert_eq!(install_volume_root_safe(root_sddl), Ok(()));
		assert_eq!(install_path_safe(program_files_sddl), Ok(()));
		assert!(install_volume_root_safe("O:BAG:SYD:(A;;FA;;;SY)(A;;SD;;;AU)").is_err());
		assert!(install_volume_root_safe("O:BAG:SYD:(A;;FA;;;SY)(A;;RP;;;AU)").is_err());
		assert!(install_volume_root_safe("O:BAG:SYD:(A;;FA;;;SY)(A;;0x40;;;AU)").is_err());
	}

	#[test]
	fn service_dacl_restricts_user_defined_control_to_system_and_administrators() {
		assert_eq!(service_dacl_safe(SERVICE_DACL), Ok(()));

		// Windows' default CreateServiceW DACL grants CR (SERVICE_USER_DEFINED_CONTROL) to IU/SU
		// and is not protected: must be rejected.
		let default_win_dacl =
			"D:(A;;CCLCSWRPWPDTLOCRRC;;;SY)(A;;CCDCLCSWRPWPDTLOCRSDRCWDWO;;;BA)(A;;CCLCSWLOCRRC;;;IU)(A;;CCLCSWLOCRRC;;;SU)";
		assert!(service_dacl_safe(default_win_dacl).is_err());

		// Every privileged right granted to a non-admin trustee must be rejected.
		for bad in ["CR", "GA", "GX", "GW", "WP", "RP", "DT", "DC", "SD", "WD", "WO", "0x0100", "0x0020"] {
			let sddl = format!("D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;CCLCSWLORC;;;AU)(A;;CCLCSWLO{bad}RC;;;IU)");
			assert!(service_dacl_safe(&sddl).is_err(), "should reject non-admin right {bad}");
		}
	}
}
