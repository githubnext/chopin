//! The machine's endpoints on Windows: each service's and each interactive session's named ALPC
//! ports, found among their processes' handles, their DACLs edited as `crate::endpoints` says. The
//! helper runs as LocalSystem; it opens a process to read and duplicate its handles, and a port to
//! read and change its DACL.

use std::path::Path;
use std::sync::{Mutex, OnceLock};

use windows::core::{HSTRING, PWSTR};
use windows::Wdk::Foundation::{NtQueryObject, OBJECT_INFORMATION_CLASS};
use windows::Wdk::System::Threading::{NtQueryInformationProcess, PROCESSINFOCLASS};
use windows::Win32::Foundation::{
	CloseHandle, DuplicateHandle, GetLastError, LocalFree, DUPLICATE_HANDLE_OPTIONS, DUPLICATE_SAME_ACCESS,
	ERROR_INSUFFICIENT_BUFFER, ERROR_NOT_ALL_ASSIGNED, HANDLE, HLOCAL,
};
use windows::Win32::Security::Authorization::{
	ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
	GetNamedSecurityInfoW, SDDL_REVISION_1, SE_FILE_OBJECT,
};
use windows::Win32::Security::{
	GetKernelObjectSecurity, SetKernelObjectSecurity, DACL_SECURITY_INFORMATION, OWNER_SECURITY_INFORMATION,
	PSECURITY_DESCRIPTOR,
};
use windows::Win32::System::RemoteDesktop::{WTSEnumerateProcessesW, WTSFreeMemory, WTS_PROCESS_INFOW};
use windows::Win32::System::Services::{
	CloseServiceHandle, OpenSCManagerW, OpenServiceW, QueryServiceStatusEx, SC_MANAGER_CONNECT, SC_STATUS_PROCESS_INFO,
	SERVICE_QUERY_STATUS, SERVICE_STATUS_PROCESS,
};
use windows::Win32::System::Threading::{
	GetCurrentProcess, OpenProcess, PROCESS_DUP_HANDLE, PROCESS_QUERY_INFORMATION,
};

use crate::endpoints::{denied_on, ui_port, with_denies, Agent, DaclEdit, DNS_PORT, DNS_SERVICE, SERVICES};

const PROCESS_HANDLE_INFORMATION: PROCESSINFOCLASS = PROCESSINFOCLASS(51);
const OBJECT_NAME_INFORMATION: OBJECT_INFORMATION_CLASS = OBJECT_INFORMATION_CLASS(1);
const OBJECT_TYPE_INFORMATION: OBJECT_INFORMATION_CLASS = OBJECT_INFORMATION_CLASS(2);
const STATUS_INFO_LENGTH_MISMATCH: i32 = 0xC000_0004_u32 as i32;
const STATUS_BUFFER_OVERFLOW: i32 = 0x8000_0005_u32 as i32;
const STATUS_BUFFER_TOO_SMALL: i32 = 0xC000_0023_u32 as i32;
/// READ_CONTROL | WRITE_DAC.
const EDIT_DACL: u32 = 0x0006_0000;
/// Cap dynamically grown DACL buffers at 8 MiB (1M u64 words).
const MAX_DACL_WORDS: usize = 1 << 20;

/// One entry of `PROCESS_HANDLE_SNAPSHOT_INFORMATION`.
#[repr(C)]
struct HandleEntry {
	handle: HANDLE,
	handle_count: usize,
	pointer_count: usize,
	granted_access: u32,
	object_type_index: u32,
	handle_attributes: u32,
	reserved: u32,
}

#[repr(C)]
struct UnicodeString {
	length: u16,
	maximum_length: u16,
	buffer: *const u16,
}

/// The index Windows gives the "ALPC Port" type this boot, learned from the first one seen, so other
/// handles needn't be duplicated to be told apart.
static ALPC_TYPE: OnceLock<u32> = OnceLock::new();
/// Serializes kernel DACL edits beneath `Helper::lock`.
static EDITING: Mutex<()> = Mutex::new(());

struct Owned(HANDLE);
impl Drop for Owned {
	fn drop(&mut self) {
		unsafe {
			let _ = CloseHandle(self.0);
		}
	}
}

/// The handles process `process` holds, by their value there and their type's index.
fn handles(process: HANDLE) -> Result<Vec<(HANDLE, u32)>, String> {
	let mut buffer: Vec<u64> = vec![0; 8192];
	loop {
		let mut needed = 0u32;
		let status = unsafe {
			NtQueryInformationProcess(
				process,
				PROCESS_HANDLE_INFORMATION,
				buffer.as_mut_ptr().cast(),
				(buffer.len() * 8) as u32,
				&mut needed,
			)
		};
		if status.0 == STATUS_INFO_LENGTH_MISMATCH && buffer.len() < (1 << 24) {
			buffer.resize((needed as usize / 8 + 512).max(buffer.len() * 2), 0);
			continue;
		}
		if status.0 < 0 {
			return Err(format!("NtQueryInformationProcess failed ({:#010x})", status.0 as u32));
		}
		break;
	}
	let count = buffer[0] as usize;
	let entries = unsafe {
		std::slice::from_raw_parts(
			buffer.as_ptr().add(2).cast::<HandleEntry>(),
			count.min((buffer.len() - 2) * 8 / size_of::<HandleEntry>()),
		)
	};
	Ok(entries.iter().map(|e| (e.handle, e.object_type_index)).collect())
}

/// The text of a `UNICODE_STRING` at the start of what `NtQueryObject` answered, growing its buffer
/// when needed.
fn object_text(handle: HANDLE, class: OBJECT_INFORMATION_CLASS) -> Option<String> {
	let mut buffer: Vec<u64> = vec![0; 512];
	loop {
		let mut needed = 0u32;
		let status = unsafe {
			NtQueryObject(
				Some(handle),
				class,
				Some(buffer.as_mut_ptr().cast()),
				(buffer.len() * 8) as u32,
				Some(&mut needed),
			)
		};
		if matches!(status.0, STATUS_INFO_LENGTH_MISMATCH | STATUS_BUFFER_OVERFLOW | STATUS_BUFFER_TOO_SMALL)
			&& buffer.len() < (1 << 16)
		{
			buffer.resize((needed as usize).div_ceil(8).max(buffer.len() * 2), 0);
			continue;
		}
		if status.0 < 0 {
			return None;
		}
		let text = unsafe { &*buffer.as_ptr().cast::<UnicodeString>() };
		if text.buffer.is_null() || text.length == 0 {
			return Some(String::new());
		}
		return Some(String::from_utf16_lossy(unsafe {
			std::slice::from_raw_parts(text.buffer, text.length as usize / 2)
		}));
	}
}

/// `value`, a handle of `process`, duplicated into the helper with `access` (or the same access).
fn duplicate(process: HANDLE, value: HANDLE, access: Option<u32>) -> Result<Owned, String> {
	let mut mine = HANDLE::default();
	let options = if access.is_some() { DUPLICATE_HANDLE_OPTIONS(0) } else { DUPLICATE_SAME_ACCESS };
	unsafe { DuplicateHandle(process, value, GetCurrentProcess(), &mut mine, access.unwrap_or(0), false, options) }
		.map_err(|e| e.to_string())?;
	Ok(Owned(mine))
}

/// A kernel object's DACL as SDDL, dynamically sizing its buffer on `ERROR_INSUFFICIENT_BUFFER`.
pub fn dacl_of(object: HANDLE) -> Result<String, String> {
	let mut buffer: Vec<u64> = vec![0; 1024];
	let mut needed = 0u32;
	loop {
		let res = unsafe {
			GetKernelObjectSecurity(
				object,
				DACL_SECURITY_INFORMATION.0,
				Some(PSECURITY_DESCRIPTOR(buffer.as_mut_ptr().cast())),
				(buffer.len() * 8) as u32,
				&mut needed,
			)
		};
		match res {
			Ok(()) => break,
			Err(ref e) if e.code() == ERROR_INSUFFICIENT_BUFFER.to_hresult() && needed > 0 => {
				let words = (needed as usize).div_ceil(8);
				if words <= buffer.len() || words > MAX_DACL_WORDS {
					return Err(format!("DACL buffer resize invalid ({needed} bytes): {e}"));
				}
				buffer.resize(words, 0);
			}
			Err(e) => return Err(format!("GetKernelObjectSecurity failed: {e}")),
		}
	}
	unsafe {
		let mut text = PWSTR::null();
		ConvertSecurityDescriptorToStringSecurityDescriptorW(
			PSECURITY_DESCRIPTOR(buffer.as_mut_ptr().cast()),
			SDDL_REVISION_1,
			DACL_SECURITY_INFORMATION,
			&mut text,
			None,
		)
		.map_err(|e| format!("ConvertSecurityDescriptorToStringSecurityDescriptorW failed: {e}"))?;
		let sddl = text.to_string().map_err(|e| format!("DACL SDDL wasn't UTF-16: {e}"));
		let _ = LocalFree(Some(HLOCAL(text.0.cast())));
		sddl
	}
}

/// Sets a kernel object's DACL from SDDL.
pub fn set_dacl(object: HANDLE, sddl: &str) -> Result<(), String> {
	unsafe {
		let mut descriptor = PSECURITY_DESCRIPTOR::default();
		ConvertStringSecurityDescriptorToSecurityDescriptorW(
			&HSTRING::from(sddl),
			SDDL_REVISION_1,
			&mut descriptor,
			None,
		)
		.map_err(|e| format!("{sddl} isn't a DACL Windows reads: {e}"))?;
		let set = SetKernelObjectSecurity(object, DACL_SECURITY_INFORMATION, descriptor);
		let _ = LocalFree(Some(HLOCAL(descriptor.0)));
		set.map_err(|e| e.to_string())
	}
}

/// Reads the owner and DACL of filesystem `path` as an SDDL string (`O:...D:...`).
pub fn path_sddl(path: &Path) -> Result<String, String> {
	unsafe {
		let mut descriptor = PSECURITY_DESCRIPTOR::default();
		let status = GetNamedSecurityInfoW(
			&HSTRING::from(path.as_os_str()),
			SE_FILE_OBJECT,
			OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
			None,
			None,
			None,
			None,
			&mut descriptor,
		);
		if status.is_err() {
			return Err(format!("couldn't read security descriptor of {}: {}", path.display(), status.to_hresult()));
		}
		let mut text = PWSTR::null();
		let converted = ConvertSecurityDescriptorToStringSecurityDescriptorW(
			descriptor,
			SDDL_REVISION_1,
			OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
			&mut text,
			None,
		);
		let _ = LocalFree(Some(HLOCAL(descriptor.0)));
		converted.map_err(|e| format!("couldn't format security descriptor of {}: {e}", path.display()))?;
		let sddl =
			text.to_string().map_err(|e| format!("security descriptor of {} wasn't UTF-16: {e}", path.display()));
		let _ = LocalFree(Some(HLOCAL(text.0.cast())));
		sddl
	}
}

/// Edits every named ALPC port of process `pid` that `wanted` picks so it denies exactly `deny` of
/// `known`, processing every port independently without aborting on the first error. Only ports
/// that actually succeeded are included in the returned `seen` list.
fn edit_ports(
	pid: u32,
	wanted: impl Fn(&str) -> bool,
	deny: &[String],
	known: &[String],
	strict_open: bool,
) -> (Vec<String>, Vec<String>) {
	let process = match unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_DUP_HANDLE, false, pid) } {
		Ok(handle) => Owned(handle),
		Err(e) => {
			return if strict_open {
				(Vec::new(), vec![format!("process {pid} can't be opened: {e}")])
			} else {
				(Vec::new(), Vec::new())
			};
		}
	};
	let list = match handles(process.0) {
		Ok(list) => list,
		Err(e) => {
			return if strict_open { (Vec::new(), vec![e]) } else { (Vec::new(), Vec::new()) };
		}
	};
	let mut seen = Vec::new();
	let mut errors = Vec::new();
	for (value, type_index) in list {
		if ALPC_TYPE.get().is_some_and(|alpc| *alpc != type_index) {
			continue;
		}
		let Ok(handle) = duplicate(process.0, value, None) else { continue };
		if ALPC_TYPE.get().is_none() {
			if object_text(handle.0, OBJECT_TYPE_INFORMATION).as_deref() != Some("ALPC Port") {
				continue;
			}
			let _ = ALPC_TYPE.set(type_index);
		}
		let Some(name) = object_text(handle.0, OBJECT_NAME_INFORMATION).filter(|n| !n.is_empty()) else { continue };
		if !wanted(&name) {
			continue;
		}
		let port = match duplicate(process.0, value, Some(EDIT_DACL)) {
			Ok(port) => port,
			Err(e) => {
				errors.push(format!("{name}: duplicate EDIT_DACL failed: {e}"));
				continue;
			}
		};
		let dacl = match dacl_of(port.0) {
			Ok(dacl) => dacl,
			Err(e) => {
				errors.push(format!("{name}: {e}"));
				continue;
			}
		};
		match with_denies(&dacl, deny, known) {
			DaclEdit::Unchanged => seen.push(name),
			DaclEdit::Changed(edited) => match set_dacl(port.0, &edited) {
				Ok(()) => seen.push(name),
				Err(e) => errors.push(format!("{name}: set_dacl failed: {e}")),
			},
			DaclEdit::Unreadable(why) => errors.push(format!("{name}: {why}")),
		}
	}
	(seen, errors)
}

/// The process id of service `name` while it runs.
pub fn service_pid(name: &str) -> Option<u32> {
	unsafe {
		let manager = OpenSCManagerW(None, None, SC_MANAGER_CONNECT).ok()?;
		let service = OpenServiceW(manager, &HSTRING::from(name), SERVICE_QUERY_STATUS);
		let pid = service.ok().and_then(|service| {
			let mut status = SERVICE_STATUS_PROCESS::default();
			let mut needed = 0u32;
			let queried = QueryServiceStatusEx(
				service,
				SC_STATUS_PROCESS_INFO,
				Some(std::slice::from_raw_parts_mut(
					(&mut status as *mut SERVICE_STATUS_PROCESS).cast::<u8>(),
					size_of::<SERVICE_STATUS_PROCESS>(),
				)),
				&mut needed,
			);
			let _ = CloseServiceHandle(service);
			queried.ok().and(Some(status.dwProcessId)).filter(|pid| *pid != 0)
		});
		let _ = CloseServiceHandle(manager);
		pid
	}
}

/// Every process in an interactive session (not session 0), with its session.
pub fn interactive_processes() -> Vec<(u32, u32)> {
	let mut found = Vec::new();
	unsafe {
		let mut list: *mut WTS_PROCESS_INFOW = std::ptr::null_mut();
		let mut count = 0u32;
		if WTSEnumerateProcessesW(None, 0, 1, &mut list, &mut count).is_err() {
			return found;
		}
		for process in std::slice::from_raw_parts(list, count as usize) {
			if process.SessionId != 0 {
				found.push((process.ProcessId, process.SessionId));
			}
		}
		WTSFreeMemory(list.cast());
	}
	found
}

/// Makes every service of `SERVICES` that runs, and every interactive session's UI, deny `agents`
/// as `denied_on` says, and no longer deny `gone`. Processes EVERY endpoint independently without
/// short-circuiting on error, returning `Err` if any service or matched port failed (or if
/// `Dnscache`'s `DNSResolver` port wasn't enforced while `agents` is non-empty).
pub fn enforce(agents: &[Agent], gone: &[String]) -> Result<(), String> {
	let _one = EDITING.lock().unwrap_or_else(|e| e.into_inner());
	let known: Vec<String> = agents.iter().map(|a| a.sid.clone()).chain(gone.iter().cloned()).collect();
	let mut errors = Vec::new();
	for service in SERVICES {
		match service_pid(service) {
			Some(pid) => {
				let (seen, errs) = edit_ports(pid, |_| true, &denied_on(agents, None), &known, true);
				for err in errs {
					errors.push(format!("{service}: {err}"));
				}
				if service == DNS_SERVICE && !agents.is_empty() && !seen.iter().any(|p| p == DNS_PORT) {
					errors.push(format!("{service}: {DNS_PORT} wasn't enforced"));
				}
			}
			None => {
				if service == DNS_SERVICE && !agents.is_empty() {
					errors.push(format!("{service} isn't running"));
				}
			}
		}
	}
	for (pid, session) in interactive_processes() {
		let (_, errs) = edit_ports(pid, ui_port, &denied_on(agents, Some(session)), &known, false);
		for err in errs {
			errors.push(format!("session {session} pid {pid}: {err}"));
		}
	}
	if errors.is_empty() {
		Ok(())
	} else {
		Err(errors.join("; "))
	}
}

/// Makes the UI ports of `processes` (each with its session), ones started since the last look,
/// deny `agents` as `denied_on` says and no longer deny `gone`.
pub fn enforce_ui(agents: &[Agent], gone: &[String], processes: &[(u32, u32)]) {
	let _one = EDITING.lock().unwrap_or_else(|e| e.into_inner());
	let known: Vec<String> = agents.iter().map(|a| a.sid.clone()).chain(gone.iter().cloned()).collect();
	for (pid, session) in processes {
		let _ = edit_ports(*pid, ui_port, &denied_on(agents, Some(*session)), &known, false);
	}
}

/// Turns on the debug privilege the helper's token holds, which opening another service's process
/// to read its handles needs.
pub fn enable_debug_privilege() -> Result<(), String> {
	use windows::Win32::Security::{
		AdjustTokenPrivileges, LookupPrivilegeValueW, LUID_AND_ATTRIBUTES, SE_DEBUG_NAME, SE_PRIVILEGE_ENABLED,
		TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES, TOKEN_QUERY,
	};
	use windows::Win32::System::Threading::OpenProcessToken;
	unsafe {
		let mut token = HANDLE::default();
		OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &mut token)
			.map_err(|e| format!("OpenProcessToken failed: {e}"))?;
		let token = Owned(token);
		let mut privileges = TOKEN_PRIVILEGES { PrivilegeCount: 1, Privileges: [LUID_AND_ATTRIBUTES::default()] };
		LookupPrivilegeValueW(None, SE_DEBUG_NAME, &mut privileges.Privileges[0].Luid)
			.map_err(|e| format!("LookupPrivilegeValueW(SeDebugPrivilege) failed: {e}"))?;
		privileges.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
		AdjustTokenPrivileges(token.0, false, Some(&privileges), 0, None, None)
			.map_err(|e| format!("AdjustTokenPrivileges(SeDebugPrivilege) failed: {e}"))?;
		if GetLastError() == ERROR_NOT_ALL_ASSIGNED {
			return Err("SeDebugPrivilege isn't held by this token.".into());
		}
		Ok(())
	}
}

/// Makes service `service`'s ports deny `agents` and no longer deny `gone`; answers the names of
/// the ports that were successfully enforced, or why it failed.
pub fn enforce_service(service: &str, agents: &[Agent], gone: &[String]) -> Result<Vec<String>, String> {
	let _one = EDITING.lock().unwrap_or_else(|e| e.into_inner());
	let known: Vec<String> = agents.iter().map(|a| a.sid.clone()).chain(gone.iter().cloned()).collect();
	let pid = service_pid(service).ok_or_else(|| format!("{service} isn't running"))?;
	let (seen, errs) = edit_ports(pid, |_| true, &denied_on(agents, None), &known, true);
	if !errs.is_empty() {
		return Err(format!("{service}: {}", errs.join("; ")));
	}
	Ok(seen)
}

#[repr(C)]
#[derive(Default)]
struct ServerSession {
	session_id: u32,
	process_id: u32,
}

/// The process that serves the ALPC port `port` is connected to, if it is a client's port.
fn server_of(port: HANDLE) -> Option<u32> {
	windows::core::link!("ntdll.dll" "system" fn NtAlpcQueryInformation(port: HANDLE, class: i32, information: *mut core::ffi::c_void, length: u32, returned: *mut u32) -> windows::Win32::Foundation::NTSTATUS);
	// AlpcServerSessionInformation: the session and process of the port's server (Windows 10 19H2 on).
	const ALPC_SERVER_SESSION_INFORMATION: i32 = 12;
	let mut server = ServerSession::default();
	let status = unsafe {
		NtAlpcQueryInformation(
			port,
			ALPC_SERVER_SESSION_INFORMATION,
			(&mut server as *mut ServerSession).cast(),
			size_of::<ServerSession>() as u32,
			std::ptr::null_mut(),
		)
	};
	(status.0 >= 0 && server.process_id != 0).then_some(server.process_id)
}

/// Whether a process of interactive session `session` holds a connection to an ALPC port of
/// process `server`: one it made to a restarted service before its ports denied the session's
/// account again, which stays open for that process's life.
pub fn connected_to(session: u32, server: u32) -> bool {
	for (pid, _) in interactive_processes().into_iter().filter(|(_, s)| *s == session) {
		let Ok(process) = (unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_DUP_HANDLE, false, pid) }) else {
			continue;
		};
		let process = Owned(process);
		let Ok(list) = handles(process.0) else { continue };
		for (value, type_index) in list {
			if ALPC_TYPE.get().is_some_and(|alpc| *alpc != type_index) {
				continue;
			}
			let Ok(handle) = duplicate(process.0, value, None) else { continue };
			if ALPC_TYPE.get().is_none()
				&& object_text(handle.0, OBJECT_TYPE_INFORMATION).as_deref() != Some("ALPC Port")
			{
				continue;
			}
			if server_of(handle.0) == Some(server) {
				return true;
			}
		}
	}
	false
}

#[cfg(test)]
mod tests {
	use super::*;
	use windows::Win32::System::Threading::CreateEventW;

	#[test]
	fn dacl_of_handles_dacls_larger_than_8_kib_and_roundtrips_deny_aces() {
		let name = HSTRING::from(format!("Local\\chopin-dacl-test-{}", std::process::id()));
		let event = Owned(unsafe { CreateEventW(None, true, false, &name) }.unwrap());
		// Build a DACL with 300 distinct synthetic SIDs (~10+ KiB binary SD, exceeding the old
		// fixed 8 KiB buffer).
		let mut large = String::from("D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;OW)");
		for i in 0..300u32 {
			large.push_str(&format!("(D;;0x1f0001;;;S-1-5-21-100-200-300-{})", 5000 + i));
		}
		set_dacl(event.0, &large).unwrap();
		let read = dacl_of(event.0).unwrap();
		assert!(read.contains("S-1-5-21-100-200-300-5299"));

		let agent = "S-1-5-21-100-200-300-9999".to_string();
		let DaclEdit::Changed(denied) = with_denies(&read, std::slice::from_ref(&agent), &[]) else {
			panic!("expected Changed");
		};
		set_dacl(event.0, &denied).unwrap();
		let after_add = dacl_of(event.0).unwrap();
		assert!(after_add.starts_with("D:(D;;0x1f0001;;;S-1-5-21-100-200-300-9999)"));

		let DaclEdit::Changed(cleaned) = with_denies(&after_add, &[], std::slice::from_ref(&agent)) else {
			panic!("expected Changed");
		};
		set_dacl(event.0, &cleaned).unwrap();
		let after_remove = dacl_of(event.0).unwrap();
		assert!(!after_remove.contains(&agent));
	}
}
