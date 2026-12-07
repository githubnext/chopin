//! The bridge on Windows: its service glue, its settings, the vsock device's check, the host's listener, the launcher's
//! lanes and the relay between them.

pub mod bridge;
pub mod service;

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::sync::Mutex;

use windows::core::{HSTRING, PCWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE};
use windows::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ};

/// The service's name, which its service SID is made from.
pub const SERVICE: &str = "ChopinGuestBridge";

/// A handle closed when dropped.
pub struct OwnedHandle(pub HANDLE);
impl Drop for OwnedHandle {
	fn drop(&mut self) {
		if !self.0.is_invalid() && !self.0 .0.is_null() {
			unsafe {
				let _ = CloseHandle(self.0);
			}
		}
	}
}
unsafe impl Send for OwnedHandle {}
unsafe impl Sync for OwnedHandle {}

/// What the guest's setup tells the bridge, in `HKLM\SYSTEM\CurrentControlSet\Services\ChopinGuestBridge\Parameters`,
/// which only administrators may change: the launcher's account and program, and how it signs in.
pub struct Settings {
	/// The SID of the account the launcher runs as.
	pub owner: String,
	/// The launcher's program, `C:\...\chopin-guest-launcher.exe`, in a folder only administrators may change.
	pub launcher: String,
	/// How the launcher's account signs in: `S4U` (session 0) or `Interactive` (a session of its own).
	pub logon: String,
}

fn setting(name: &str) -> Result<String, String> {
	let key = HSTRING::from(format!(r"SYSTEM\CurrentControlSet\Services\{SERVICE}\Parameters"));
	let value = HSTRING::from(name);
	let mut buffer = vec![0u16; 1024];
	let mut size = (buffer.len() * 2) as u32;
	let status = unsafe {
		RegGetValueW(
			HKEY_LOCAL_MACHINE,
			PCWSTR(key.as_ptr()),
			PCWSTR(value.as_ptr()),
			RRF_RT_REG_SZ,
			None,
			Some(buffer.as_mut_ptr().cast()),
			Some(&mut size),
		)
	};
	if status.is_err() {
		return Err(format!("its setting {name} can't be read ({:?})", status));
	}
	let chars = (size as usize / 2).saturating_sub(1);
	Ok(String::from_utf16_lossy(&buffer[..chars]))
}

impl Settings {
	pub fn read() -> Result<Settings, String> {
		let settings = Settings { owner: setting("Owner")?, launcher: setting("Launcher")?, logon: setting("Logon")? };
		if !settings.owner.starts_with("S-1-5-21-") {
			return Err(format!("its setting Owner is {}, not a local account's SID", settings.owner));
		}
		if settings.logon != "S4U" && settings.logon != "Interactive" {
			return Err(format!("its setting Logon is {}, not S4U or Interactive", settings.logon));
		}
		Ok(settings)
	}
}

/// The bridge's log: what it accepted, refused and ended, never what it relayed. Kept under 1 MiB.
static LOG: Mutex<Option<File>> = Mutex::new(None);
const LOG_PATH: &str = r"C:\ProgramData\chopin-guest\bridge\bridge.log";

pub fn open_log() {
	let big = std::fs::metadata(LOG_PATH).map(|m| m.len() > 1 << 20).unwrap_or(false);
	let file = OpenOptions::new().create(true).append(!big).write(true).truncate(big).open(LOG_PATH).ok();
	*LOG.lock().unwrap_or_else(|e| e.into_inner()) = file;
}

pub fn log(line: &str) {
	if let Some(file) = LOG.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
		let secs = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
		let _ = writeln!(file, "{secs} {line}");
	}
}
