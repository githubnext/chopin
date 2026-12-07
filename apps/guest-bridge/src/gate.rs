//! What the bridge decides from what Windows tells it, apart from asking Windows: whether the vsock device is
//! shut to the right accounts and owner, whether a pipe client's program is the installed launcher, and whether a lane's
//! first line is the launcher's preamble.

/// The service SID of `ChopinGuestBridge`: S-1-5-80- and the SHA-1 of the service's upper-cased name.
pub const SERVICE_SID: &str = "S-1-5-80-2474300742-88980291-1742570303-4175324640-1920377932";

/// The line a launcher sends first on each lane, once it has checked that the pipe's server is this service. The
/// bridge reads the client's identity from it and forwards no byte of the host's before it has.
pub const PREAMBLE: &[u8] = b"chopin-lane 1\n";

/// Whether `security`, the vsock device's owner and DACL as an open handle reads them (`O:` the owner, then `D:` and
/// its ACEs), is shut: owned by SYSTEM or the administrators, whom Windows lets change it anyway (an owner may always
/// rewrite the DACL); and a protected DACL allowing exactly SYSTEM full access and this service read and write, what
/// making a vsock socket asks, without the rights to change the device's security or owner. The guest image's
/// `vsock-lock.ps1` checks the same.
pub fn device_shut(security: &str) -> bool {
	let Some(rest) = security.strip_prefix("O:") else { return false };
	let Some(at) = rest.find("D:") else { return false };
	let (owner, dacl) = rest.split_at(at);
	if !matches!(owner, "SY" | "BA" | "S-1-5-18" | "S-1-5-32-544") {
		return false;
	}
	let Some(rest) = dacl.strip_prefix("D:") else { return false };
	let Some(open) = rest.find('(') else { return false };
	let (flags, aces) = rest.split_at(open);
	if !flags.contains('P') {
		return false;
	}
	let Some(aces) = aces.strip_prefix('(').and_then(|aces| aces.strip_suffix(')')) else { return false };
	let mut who: Vec<&str> = Vec::new();
	for ace in aces.split(")(") {
		let fields: Vec<&str> = ace.split(';').collect();
		// type;flags;rights;object;inherited object;sid
		if fields.len() != 6
			|| fields[0] != "A"
			|| !fields[1].is_empty()
			|| !fields[3].is_empty()
			|| !fields[4].is_empty()
		{
			return false;
		}
		let rights = fields[2].to_ascii_uppercase();
		let sid = match fields[5] {
			"SY" | "S-1-5-18" if matches!(rights.as_str(), "GA" | "FA" | "0X1F01FF") => "S-1-5-18",
			sid if sid == SERVICE_SID && matches!(rights.as_str(), "GRGW" | "GWGR" | "0X12019F") => SERVICE_SID,
			_ => return false,
		};
		if who.contains(&sid) {
			return false;
		}
		who.push(sid);
	}
	who.len() == 2
}

/// Whether `image`, a process's image as the system's process table names it (`\Device\HarddiskVolumeN\...`), is
/// the launcher at `launcher` (`C:\...`), given the device `drive` stands for (`QueryDosDevice("C:")`).
pub fn is_launcher(image: &str, launcher: &str, drive_device: &str) -> bool {
	let Some((drive, path)) = launcher.split_once(':') else { return false };
	if drive.len() != 1 || !path.starts_with('\\') {
		return false;
	}
	let expected = format!("{drive_device}{path}");
	image.eq_ignore_ascii_case(&expected)
}

/// Whether `line` is the launcher's preamble, exactly.
pub fn is_preamble(line: &[u8]) -> bool {
	line == PREAMBLE
}

/// What a send to the host's connection answers, by its error: the host has no room for more now, to be tried again,
/// or the connection can't go on. Winsock says no room with `WSAEWOULDBLOCK`; viosock, the VirtIO socket's Winsock
/// provider, says it with `STATUS_BUFFER_TOO_SMALL` (an NTSTATUS, as `WSAGetLastError` hands it on) once the host's
/// window is full, and its `select` reports the socket writable all the while.
#[derive(Debug, PartialEq, Eq)]
pub enum SendError {
	/// No room now; viosock's own answer, which no `select` waits out.
	Full {
		viosock: bool,
	},
	Failed,
}

pub fn send_error(code: i32) -> SendError {
	const WSAEWOULDBLOCK: i32 = 10035;
	const STATUS_BUFFER_TOO_SMALL: i32 = 0xC000_0023_u32 as i32;
	match code {
		WSAEWOULDBLOCK => SendError::Full { viosock: false },
		STATUS_BUFFER_TOO_SMALL => SendError::Full { viosock: true },
		_ => SendError::Failed,
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn the_device_is_shut_with_system_and_the_service_alone() {
		// As the converted image's device reads: owned by the administrators.
		assert!(device_shut(&format!("O:BAD:P(A;;FA;;;SY)(A;;0x12019f;;;{SERVICE_SID})")));
		assert!(device_shut(&format!("O:SYD:P(A;;GA;;;SY)(A;;GWGR;;;{SERVICE_SID})")));
		assert!(device_shut(&format!("O:S-1-5-32-544D:PAI(A;;0x1f01ff;;;S-1-5-18)(A;;GRGW;;;{SERVICE_SID})")));
	}

	#[test]
	fn any_other_device_security_is_open() {
		let service = format!("(A;;0x12019f;;;{SERVICE_SID})");
		// The driver's own: everyone may read and write.
		assert!(!device_shut("O:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1201bf;;;WD)(A;;0x1200a9;;;RC)"));
		// Another owner, who could rewrite the DACL; no owner read.
		assert!(!device_shut(&format!("O:BUD:P(A;;FA;;;SY){service}")));
		assert!(!device_shut(&format!("O:{SERVICE_SID}D:P(A;;FA;;;SY){service}")));
		assert!(!device_shut(&format!("D:P(A;;FA;;;SY){service}")));
		// The service with full access, so it could change who may use the device.
		assert!(!device_shut(&format!("O:BAD:P(A;;FA;;;SY)(A;;FA;;;{SERVICE_SID})")));
		assert!(!device_shut(&format!("O:BAD:P(A;;FA;;;SY)(A;;0x1f019f;;;{SERVICE_SID})")));
		// SYSTEM with less than full access.
		assert!(!device_shut(&format!("O:BAD:P(A;;0x12019f;;;SY){service}")));
		// Not protected, so it could inherit more.
		assert!(!device_shut(&format!("O:BAD:(A;;FA;;;SY){service}")));
		// A third account, a deny, an inheritable entry, one account twice, one missing, none, a NULL DACL.
		assert!(!device_shut(&format!("O:BAD:P(A;;FA;;;SY){service}(A;;GR;;;BU)")));
		assert!(!device_shut(&format!("O:BAD:P(D;;FA;;;SY){service}")));
		assert!(!device_shut(&format!("O:BAD:P(A;OICI;FA;;;SY){service}")));
		assert!(!device_shut("O:BAD:P(A;;FA;;;SY)(A;;FA;;;SY)"));
		assert!(!device_shut("O:BAD:P(A;;FA;;;SY)"));
		assert!(!device_shut("O:BAD:P"));
		assert!(!device_shut("O:BAD:NO_ACCESS_CONTROL"));
		assert!(!device_shut(""));
	}

	#[test]
	fn the_launcher_is_named_by_its_device_path() {
		let device = r"\Device\HarddiskVolume3";
		let launcher = r"C:\Program Files\Chopin\guest\chopin-guest-launcher.exe";
		assert!(is_launcher(
			r"\Device\HarddiskVolume3\Program Files\Chopin\guest\chopin-guest-launcher.exe",
			launcher,
			device
		));
		assert!(is_launcher(
			r"\device\harddiskvolume3\PROGRAM FILES\chopin\GUEST\chopin-guest-launcher.EXE",
			launcher,
			device
		));
		assert!(!is_launcher(
			r"\Device\HarddiskVolume4\Program Files\Chopin\guest\chopin-guest-launcher.exe",
			launcher,
			device
		));
		assert!(!is_launcher(r"\Device\HarddiskVolume3\Users\x\chopin-guest-launcher.exe", launcher, device));
		assert!(!is_launcher(
			r"\Device\HarddiskVolume3\Program Files\Chopin\guest\chopin-guest-launcher.exe.bak",
			launcher,
			device
		));
		assert!(!is_launcher("", launcher, device));
		assert!(!is_launcher(r"\Device\HarddiskVolume3\x", "relative.exe", device));
	}

	#[test]
	fn a_send_the_host_has_no_room_for_is_tried_again_however_viosock_says_it() {
		assert_eq!(send_error(10035), SendError::Full { viosock: false });
		// What viosock's send answered on 26H2, measured, once 256 KiB waited for a host that didn't read.
		assert_eq!(send_error(-1073741789), SendError::Full { viosock: true });
		// WSAECONNRESET, WSAECONNABORTED, WSAENOTCONN.
		for failed in [10054, 10053, 10057] {
			assert_eq!(send_error(failed), SendError::Failed);
		}
	}

	#[test]
	fn the_preamble_is_one_exact_line() {
		assert!(is_preamble(b"chopin-lane 1\n"));
		assert!(!is_preamble(b"chopin-lane 1"));
		assert!(!is_preamble(b"chopin-lane 2\n"));
		assert!(!is_preamble(b"{\"id\":1,\"op\":\"hello\"}\n"));
	}
}
