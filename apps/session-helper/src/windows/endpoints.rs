//! The machine's endpoints on Windows: each service's and each interactive session's named ALPC
//! ports, found among their processes' handles, their DACLs edited as `crate::endpoints` says. The
//! helper runs as LocalSystem; it opens a process to read and duplicate its handles, and a port to
//! read and change its DACL.

use std::sync::{Mutex, OnceLock};

use windows::core::{HSTRING, PWSTR};
use windows::Wdk::Foundation::{NtQueryObject, OBJECT_INFORMATION_CLASS};
use windows::Wdk::System::Threading::{NtQueryInformationProcess, PROCESSINFOCLASS};
use windows::Win32::Foundation::{
	CloseHandle, DuplicateHandle, LocalFree, DUPLICATE_HANDLE_OPTIONS, DUPLICATE_SAME_ACCESS, HANDLE, HLOCAL,
};
use windows::Win32::Security::Authorization::{
	ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertStringSecurityDescriptorToSecurityDescriptorW,
	SDDL_REVISION_1,
};
use windows::Win32::Security::{
	GetKernelObjectSecurity, SetKernelObjectSecurity, DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR,
};
use windows::Win32::System::RemoteDesktop::{WTSEnumerateProcessesW, WTSFreeMemory, WTS_PROCESS_INFOW};
use windows::Win32::System::Services::{
	CloseServiceHandle, OpenSCManagerW, OpenServiceW, QueryServiceStatusEx, SC_MANAGER_CONNECT, SC_STATUS_PROCESS_INFO,
	SERVICE_QUERY_STATUS, SERVICE_STATUS_PROCESS,
};
use windows::Win32::System::Threading::{
	GetCurrentProcess, OpenProcess, PROCESS_DUP_HANDLE, PROCESS_QUERY_INFORMATION,
};

use crate::endpoints::{denied_on, ui_port, with_denies, Agent, SERVICES};

const PROCESS_HANDLE_INFORMATION: PROCESSINFOCLASS = PROCESSINFOCLASS(51);
const OBJECT_NAME_INFORMATION: OBJECT_INFORMATION_CLASS = OBJECT_INFORMATION_CLASS(1);
const OBJECT_TYPE_INFORMATION: OBJECT_INFORMATION_CLASS = OBJECT_INFORMATION_CLASS(2);
const STATUS_INFO_LENGTH_MISMATCH: i32 = 0xC000_0004_u32 as i32;
/// READ_CONTROL | WRITE_DAC.
const EDIT_DACL: u32 = 0x0006_0000;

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
/// One edit of the machine's endpoints at a time: an attach's, a detach's and the watchers'.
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
fn handles(process: HANDLE) -> Vec<(HANDLE, u32)> {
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
			return Vec::new();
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
	entries.iter().map(|e| (e.handle, e.object_type_index)).collect()
}

/// The text of a `UNICODE_STRING` at the start of what `NtQueryObject` answered.
fn object_text(handle: HANDLE, class: OBJECT_INFORMATION_CLASS) -> Option<String> {
	let mut buffer: Vec<u64> = vec![0; 512];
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
	if status.0 < 0 {
		return None;
	}
	let text = unsafe { &*buffer.as_ptr().cast::<UnicodeString>() };
	if text.buffer.is_null() || text.length == 0 {
		return Some(String::new());
	}
	Some(String::from_utf16_lossy(unsafe { std::slice::from_raw_parts(text.buffer, text.length as usize / 2) }))
}

/// `value`, a handle of `process`, duplicated into the helper with `access` (or the same access).
fn duplicate(process: HANDLE, value: HANDLE, access: Option<u32>) -> Option<Owned> {
	let mut mine = HANDLE::default();
	let options = if access.is_some() { DUPLICATE_HANDLE_OPTIONS(0) } else { DUPLICATE_SAME_ACCESS };
	unsafe { DuplicateHandle(process, value, GetCurrentProcess(), &mut mine, access.unwrap_or(0), false, options) }
		.ok()?;
	Some(Owned(mine))
}

/// A kernel object's DACL as SDDL.
fn dacl_of(object: HANDLE) -> Option<String> {
	let mut buffer: Vec<u64> = vec![0; 1024];
	let mut needed = 0u32;
	unsafe {
		GetKernelObjectSecurity(
			object,
			DACL_SECURITY_INFORMATION.0,
			Some(PSECURITY_DESCRIPTOR(buffer.as_mut_ptr().cast())),
			(buffer.len() * 8) as u32,
			&mut needed,
		)
		.ok()?;
		let mut text = PWSTR::null();
		ConvertSecurityDescriptorToStringSecurityDescriptorW(
			PSECURITY_DESCRIPTOR(buffer.as_mut_ptr().cast()),
			SDDL_REVISION_1,
			DACL_SECURITY_INFORMATION,
			&mut text,
			None,
		)
		.ok()?;
		let sddl = text.to_string().ok();
		let _ = LocalFree(Some(HLOCAL(text.0.cast())));
		sddl
	}
}

/// Sets a kernel object's DACL from SDDL.
fn set_dacl(object: HANDLE, sddl: &str) -> Result<(), String> {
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

/// Edits each named ALPC port of process `pid` that `wanted` picks so it denies exactly `deny` of
/// `known`; answers the names of the ports it saw, or why the process can't be read.
fn edit_ports(
	pid: u32,
	wanted: impl Fn(&str) -> bool,
	deny: &[String],
	known: &[String],
) -> Result<Vec<String>, String> {
	let process = unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_DUP_HANDLE, false, pid) }
		.map_err(|e| format!("process {pid} can't be opened: {e}"))?;
	let process = Owned(process);
	let mut seen = Vec::new();
	for (value, type_index) in handles(process.0) {
		if ALPC_TYPE.get().is_some_and(|alpc| *alpc != type_index) {
			continue;
		}
		let Some(handle) = duplicate(process.0, value, None) else { continue };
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
		seen.push(name);
		let Some(port) = duplicate(process.0, value, Some(EDIT_DACL)) else { continue };
		if let Some(edited) = dacl_of(port.0).and_then(|dacl| with_denies(&dacl, deny, known)) {
			set_dacl(port.0, &edited)?;
		}
	}
	Ok(seen)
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
/// as `denied_on` says, and no longer deny `gone`. A service whose ports can't be edited fails it; a
/// session's process that can't be read (a protected one) is passed over.
pub fn enforce(agents: &[Agent], gone: &[String]) -> Result<(), String> {
	let _one = EDITING.lock().unwrap_or_else(|e| e.into_inner());
	let known: Vec<String> = agents.iter().map(|a| a.sid.clone()).chain(gone.iter().cloned()).collect();
	for service in SERVICES {
		if let Some(pid) = service_pid(service) {
			edit_ports(pid, |_| true, &denied_on(agents, None), &known).map_err(|e| format!("{service}: {e}"))?;
		}
	}
	for (pid, session) in interactive_processes() {
		let _ = edit_ports(pid, ui_port, &denied_on(agents, Some(session)), &known);
	}
	Ok(())
}

/// Makes the UI ports of `processes` (each with its session), ones started since the last look,
/// deny `agents` as `denied_on` says.
pub fn enforce_ui(agents: &[Agent], processes: &[(u32, u32)]) {
	let _one = EDITING.lock().unwrap_or_else(|e| e.into_inner());
	let known: Vec<String> = agents.iter().map(|a| a.sid.clone()).collect();
	for (pid, session) in processes {
		let _ = edit_ports(*pid, ui_port, &denied_on(agents, Some(*session)), &known);
	}
}

/// Turns on the debug privilege the helper's token holds, which opening another service's process
/// to read its handles needs.
pub fn enable_debug_privilege() {
	use windows::Win32::Security::{
		AdjustTokenPrivileges, LookupPrivilegeValueW, LUID_AND_ATTRIBUTES, SE_DEBUG_NAME, SE_PRIVILEGE_ENABLED,
		TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES, TOKEN_QUERY,
	};
	use windows::Win32::System::Threading::OpenProcessToken;
	unsafe {
		let mut token = HANDLE::default();
		if OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &mut token).is_err() {
			return;
		}
		let token = Owned(token);
		let mut privileges = TOKEN_PRIVILEGES { PrivilegeCount: 1, Privileges: [LUID_AND_ATTRIBUTES::default()] };
		if LookupPrivilegeValueW(None, SE_DEBUG_NAME, &mut privileges.Privileges[0].Luid).is_ok() {
			privileges.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
			let _ = AdjustTokenPrivileges(token.0, false, Some(&privileges), 0, None, None);
		}
	}
}

/// Makes service `service`'s ports deny `agents` again, as at its restart; answers the names of the
/// ports it found, or why it can't.
pub fn enforce_service(service: &str, agents: &[Agent]) -> Result<Vec<String>, String> {
	let _one = EDITING.lock().unwrap_or_else(|e| e.into_inner());
	let known: Vec<String> = agents.iter().map(|a| a.sid.clone()).collect();
	let pid = service_pid(service).ok_or_else(|| format!("{service} isn't running"))?;
	edit_ports(pid, |_| true, &denied_on(agents, None), &known)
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
/// process `server`: one it made to the DNS Client in the moment after its restart, before its
/// ports denied the session's account again, which stays open for that process's life.
pub fn connected_to(session: u32, server: u32) -> bool {
	for (pid, _) in interactive_processes().into_iter().filter(|(_, s)| *s == session) {
		let Ok(process) = (unsafe { OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_DUP_HANDLE, false, pid) }) else {
			continue;
		};
		let process = Owned(process);
		for (value, type_index) in handles(process.0) {
			if ALPC_TYPE.get().is_some_and(|alpc| *alpc != type_index) {
				continue;
			}
			let Some(handle) = duplicate(process.0, value, None) else { continue };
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
