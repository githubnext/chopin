//! What the bridge decides from what Windows tells it, apart from asking Windows: whether the vsock device is
//! open to the right accounts alone, whether a pipe client's program is the installed launcher, and whether a lane's
//! first line is the launcher's preamble.

/// The service SID of `ChopinGuestBridge`: S-1-5-80- and the SHA-1 of the service's upper-cased name.
pub const SERVICE_SID: &str = "S-1-5-80-2474300742-88980291-1742570303-4175324640-1920377932";

/// The line a launcher sends first on each lane, once it has checked that the pipe's server is this service. The
/// bridge reads the client's identity from it and forwards no byte of the host's before it has.
pub const PREAMBLE: &[u8] = b"chopin-lane 1\n";

/// Whether `dacl`, the vsock device's DACL as Windows writes it (`D:` and its ACEs), allows exactly SYSTEM and this
/// service, each full access, and nothing else, and is protected from inheritance.
pub fn device_dacl_shut(dacl: &str) -> bool {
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
		if !matches!(fields[2].to_ascii_uppercase().as_str(), "GA" | "FA" | "0X1F01FF") {
			return false;
		}
		let sid = match fields[5] {
			"SY" | "S-1-5-18" => "S-1-5-18",
			sid if sid == SERVICE_SID => SERVICE_SID,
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

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn the_device_is_shut_with_system_and_the_service_alone() {
		assert!(device_dacl_shut(&format!("D:P(A;;GA;;;SY)(A;;GA;;;{SERVICE_SID})")));
		assert!(device_dacl_shut(&format!("D:P(A;;FA;;;{SERVICE_SID})(A;;FA;;;SY)")));
		assert!(device_dacl_shut(&format!("D:PAI(A;;0x1f01ff;;;S-1-5-18)(A;;FA;;;{SERVICE_SID})")));
	}

	#[test]
	fn any_other_device_dacl_is_open() {
		// The driver's own: everyone may read and write.
		assert!(!device_dacl_shut("D:P(A;;GA;;;SY)(A;;GRGWGX;;;BA)(A;;GRGW;;;WD)(A;;GR;;;RC)"));
		// Not protected, so it could inherit more.
		assert!(!device_dacl_shut(&format!("D:(A;;GA;;;SY)(A;;GA;;;{SERVICE_SID})")));
		// A third account, a deny, an inheritable entry, less than full access, one account twice, one missing.
		assert!(!device_dacl_shut(&format!("D:P(A;;GA;;;SY)(A;;GA;;;{SERVICE_SID})(A;;GR;;;BU)")));
		assert!(!device_dacl_shut(&format!("D:P(D;;GA;;;SY)(A;;GA;;;{SERVICE_SID})")));
		assert!(!device_dacl_shut(&format!("D:P(A;OICI;GA;;;SY)(A;;GA;;;{SERVICE_SID})")));
		assert!(!device_dacl_shut(&format!("D:P(A;;GRGW;;;SY)(A;;GA;;;{SERVICE_SID})")));
		assert!(!device_dacl_shut("D:P(A;;GA;;;SY)(A;;GA;;;SY)"));
		assert!(!device_dacl_shut("D:P(A;;GA;;;SY)"));
		assert!(!device_dacl_shut("D:P"));
		assert!(!device_dacl_shut(""));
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
	fn the_preamble_is_one_exact_line() {
		assert!(is_preamble(b"chopin-lane 1\n"));
		assert!(!is_preamble(b"chopin-lane 1"));
		assert!(!is_preamble(b"chopin-lane 2\n"));
		assert!(!is_preamble(b"{\"id\":1,\"op\":\"hello\"}\n"));
	}
}
