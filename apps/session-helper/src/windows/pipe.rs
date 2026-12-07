//! The helper's only door: a named pipe only the owner and SYSTEM may open, on which each
//! connection is one request line and one answer line. Who asks is read from the pipe client's own
//! token, never from the request.
//!
//! Uses overlapped I/O with a stop event and per-request read/write/drain timeouts so a stalled
//! client can never wedge the service or block SCM stop, and `SERVICE_RUNNING` is reported only
//! after the first pipe instance is created.

use std::sync::Arc;
use std::time::{Duration, Instant};

use windows::core::{HSTRING, PCWSTR};
use windows::Win32::Foundation::{
	CloseHandle, LocalFree, ERROR_BROKEN_PIPE, ERROR_IO_PENDING, ERROR_PIPE_CONNECTED, HANDLE, HLOCAL, WAIT_OBJECT_0,
	WAIT_TIMEOUT,
};
use windows::Win32::Security::Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
use windows::Win32::Security::{RevertToSelf, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY};
use windows::Win32::Storage::FileSystem::{
	ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED, PIPE_ACCESS_DUPLEX,
};
use windows::Win32::System::Pipes::{
	ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeClientProcessId, ImpersonateNamedPipeClient,
	PeekNamedPipe, PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows::Win32::System::Threading::{
	CreateEventW, GetCurrentThread, OpenProcess, OpenProcessToken, OpenThreadToken, ResetEvent, WaitForMultipleObjects,
	WaitForSingleObject, INFINITE, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
};
use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

use super::sid::{identifies, token_has_group, token_user, AGENT_USERS};
use super::Running;
use crate::helper::Owner;
use crate::request::{parse, Request, Response, REQUEST_LIMIT};

pub const PIPE: &str = r"\\.\pipe\chopin-session-helper";

/// Read and write (`FILE_GENERIC_READ | FILE_GENERIC_WRITE`), as clients open a pipe. That holds
/// the right to make an instance too, which only matters while the helper isn't running: it makes its
/// own first instance with `FILE_FLAG_FIRST_PIPE_INSTANCE`, so it never serves on one someone else made.
const CLIENT_RIGHTS: &str = "0x12019F";

/// How many instances of the pipe there may be: the one serving and the one waiting.
const INSTANCES: u32 = 2;

/// Maximum time a single pipe client may stall reading its request or draining its reply before
/// being disconnected.
const DEFAULT_IO_TIMEOUT: Duration = Duration::from_secs(5);

struct OwnedHandle(HANDLE);
impl Drop for OwnedHandle {
	fn drop(&mut self) {
		if !self.0.is_invalid() {
			unsafe {
				let _ = CloseHandle(self.0);
			}
		}
	}
}

fn is_stopped(stop_event: HANDLE) -> bool {
	unsafe { WaitForMultipleObjects(&[stop_event], false, 0) == WAIT_OBJECT_0 }
}

/// Waits for an overlapped operation on `pipe` until `io_event` signals, `stop_event` signals, or
/// `timeout_ms` elapses. On stop or timeout, cancels the overlapped I/O and waits for kernel
/// cancellation before returning so the caller's stack `OVERLAPPED` and buffer stay valid.
fn wait_overlapped(
	pipe: HANDLE,
	overlapped: &OVERLAPPED,
	io_event: HANDLE,
	stop_event: HANDLE,
	timeout_ms: u32,
) -> Option<u32> {
	let waits = [stop_event, io_event];
	let signaled = unsafe { WaitForMultipleObjects(&waits, false, timeout_ms) };
	if signaled.0 == WAIT_OBJECT_0.0 + 1 {
		let mut transferred = 0u32;
		unsafe { GetOverlappedResult(pipe, overlapped, &mut transferred, false) }.ok().map(|()| transferred)
	} else {
		// Stop requested, timed out, or wait failed: cancel and drain before dropping `overlapped`.
		let _ = signaled == WAIT_TIMEOUT;
		unsafe {
			let _ = CancelIoEx(pipe, Some(overlapped));
			let mut transferred = 0u32;
			let _ = GetOverlappedResult(pipe, overlapped, &mut transferred, true);
		}
		None
	}
}

/// The process at the other end of the pipe, held open from the moment its request was read, while it is still
/// connected: never a process a request names. A launch attached with `endWithOwner` ends when it exits.
pub struct OwnerProcess(OwnedHandle);

// The handle is the helper's own, to a process it only waits on.
unsafe impl Send for OwnerProcess {}
unsafe impl Sync for OwnerProcess {}

impl OwnerProcess {
	/// The client process of `pipe`, whose user must be `user`, the caller read from its token, and which must not
	/// have exited; else the code to refuse with (`owner-unknown`, `owner-gone`) and why.
	pub fn of_client(pipe: HANDLE, user: &str) -> Result<OwnerProcess, (&'static str, String)> {
		let unknown = |why: String| ("owner-unknown", why);
		let gone = || ("owner-gone", "The process that asked has already exited.".to_string());
		let mut pid = 0u32;
		unsafe { GetNamedPipeClientProcessId(pipe, &mut pid) }
			.map_err(|e| unknown(format!("The helper couldn't tell which process asked: {e}")))?;
		let process = unsafe { OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }
			.map_err(|e| unknown(format!("The helper couldn't open the process that asked: {e}")))?;
		let owner = OwnerProcess(OwnedHandle(process));
		// Read from the handle, never from the id, which may be another process's by now.
		let mut token = HANDLE::default();
		let runs_as = unsafe { OpenProcessToken(owner.0 .0, TOKEN_QUERY, &mut token) }.ok().and_then(|()| {
			let token = OwnedHandle(token);
			token_user(token.0)
		});
		if owner.exited() {
			return Err(gone());
		}
		if !runs_as.is_some_and(|sid| sid.eq_ignore_ascii_case(user)) {
			return Err(unknown("The process that asked doesn't run as the person who asked.".into()));
		}
		// Still connected after the handle was taken: a client that is there still has the id it had, so the handle
		// is the client's, never a process that took its id once it exited.
		if unsafe { PeekNamedPipe(pipe, None, 0, None, None, None) }.is_err() {
			return Err(gone());
		}
		Ok(owner)
	}
}

impl Owner for OwnerProcess {
	fn id(&self) -> u32 {
		unsafe { windows::Win32::System::Threading::GetProcessId(self.0 .0) }
	}
	fn exited(&self) -> bool {
		(unsafe { WaitForSingleObject(self.0 .0, 0) }) == WAIT_OBJECT_0
	}
	fn handle(&self) -> usize {
		self.0 .0 .0 as usize
	}
}

/// The person the helper was installed for, by the token of the client at the other end of `pipe`:
/// one that can be identified, and not an agent account.
fn caller(pipe: HANDLE) -> Option<String> {
	unsafe {
		ImpersonateNamedPipeClient(pipe).ok()?;
		let mut token = HANDLE::default();
		let opened = OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, true, &mut token);
		if RevertToSelf().is_err() {
			// Continuing after a failed RevertToSelf leaves this thread impersonating the client.
			std::process::abort();
		}
		opened.ok()?;
		let token = OwnedHandle(token);
		(identifies(token.0) && !token_has_group(token.0, AGENT_USERS)).then(|| token_user(token.0)).flatten()
	}
}

fn read_line(pipe: HANDLE, io_event: HANDLE, stop_event: HANDLE, timeout: Duration) -> Option<String> {
	let deadline = Instant::now() + timeout;
	let mut line = Vec::new();
	let mut buffer = [0u8; 4096];
	while line.len() <= REQUEST_LIMIT {
		let remaining = deadline.saturating_duration_since(Instant::now());
		if remaining.is_zero() || is_stopped(stop_event) {
			return None;
		}
		unsafe {
			let _ = ResetEvent(io_event);
		}
		let mut overlapped = OVERLAPPED { hEvent: io_event, ..Default::default() };
		let mut read = 0u32;
		let res = unsafe { ReadFile(pipe, Some(&mut buffer), Some(&mut read), Some(&mut overlapped)) };
		let got = match res {
			Ok(()) => read,
			Err(ref e) if e.code() == ERROR_IO_PENDING.to_hresult() => {
				let ms = remaining.as_millis().clamp(1, u32::MAX as u128) as u32;
				wait_overlapped(pipe, &overlapped, io_event, stop_event, ms)?
			}
			Err(_) => return None,
		};
		if got == 0 {
			break;
		}
		line.extend_from_slice(&buffer[..got as usize]);
		if let Some(end) = line.iter().position(|&b| b == b'\n') {
			line.truncate(end);
			return String::from_utf8(line).ok();
		}
	}
	None
}

fn answer(pipe: HANDLE, response: &Response, io_event: HANDLE, stop_event: HANDLE, timeout: Duration) {
	let mut said = serde_json::to_vec(response).unwrap_or_else(|_| b"{\"ok\":false}".to_vec());
	said.push(b'\n');
	let deadline = Instant::now() + timeout;
	let mut offset = 0usize;
	while offset < said.len() {
		let remaining = deadline.saturating_duration_since(Instant::now());
		if remaining.is_zero() || is_stopped(stop_event) {
			return;
		}
		unsafe {
			let _ = ResetEvent(io_event);
		}
		let mut overlapped = OVERLAPPED { hEvent: io_event, ..Default::default() };
		let mut written = 0u32;
		let res = unsafe { WriteFile(pipe, Some(&said[offset..]), Some(&mut written), Some(&mut overlapped)) };
		let got = match res {
			Ok(()) => written,
			Err(ref e) if e.code() == ERROR_IO_PENDING.to_hresult() => {
				let ms = remaining.as_millis().clamp(1, u32::MAX as u128) as u32;
				match wait_overlapped(pipe, &overlapped, io_event, stop_event, ms) {
					Some(n) => n,
					None => return,
				}
			}
			Err(_) => return,
		};
		if got == 0 {
			return;
		}
		offset += got as usize;
	}
	// Wait boundedly for the client to finish reading the reply and close its end instead of calling
	// unbounded blocking `FlushFileBuffers`. Normal clients close immediately (`ERROR_BROKEN_PIPE`);
	// stalled clients time out or abort immediately when `stop_event` signals.
	let remaining = deadline.saturating_duration_since(Instant::now());
	if remaining.is_zero() || is_stopped(stop_event) {
		return;
	}
	unsafe {
		let _ = ResetEvent(io_event);
	}
	let mut overlapped = OVERLAPPED { hEvent: io_event, ..Default::default() };
	let mut probe = [0u8; 1];
	let mut read = 0u32;
	let res = unsafe { ReadFile(pipe, Some(&mut probe), Some(&mut read), Some(&mut overlapped)) };
	if let Err(ref e) = res {
		if e.code() == ERROR_IO_PENDING.to_hresult() {
			let ms = remaining.as_millis().clamp(1, u32::MAX as u128) as u32;
			let _ = wait_overlapped(pipe, &overlapped, io_event, stop_event, ms);
		} else {
			let _ = e.code() == ERROR_BROKEN_PIPE.to_hresult();
		}
	}
}

fn pipe_sddl(owner: &str, system_owner: bool) -> String {
	if system_owner {
		format!("O:SYD:P(A;;GA;;;SY)(A;;{CLIENT_RIGHTS};;;{owner})")
	} else {
		format!("D:P(A;;GA;;;SY)(A;;{CLIENT_RIGHTS};;;{owner})")
	}
}

/// Serves requests one at a time on `PIPE` until `stop_event` is signaled. Calls `on_ready` only
/// after the first pipe instance is created so callers never observe a running service without its
/// pipe. When `system_owner` is true (service mode, running as LocalSystem), sets the pipe owner
/// explicitly to `O:SY` (`S-1-5-18`) so clients can verify the pipe owner on the same handle.
pub fn serve(helper: &Running, stop_event: HANDLE, system_owner: bool, on_ready: impl FnOnce()) -> Result<(), String> {
	serve_on(PIPE, helper, stop_event, system_owner, DEFAULT_IO_TIMEOUT, on_ready)
}

fn serve_on<P: crate::helper::Platform, S: crate::helper::Store>(
	pipe_name: &str,
	helper: &crate::helper::Helper<P, S>,
	stop_event: HANDLE,
	system_owner: bool,
	io_timeout: Duration,
	on_ready: impl FnOnce(),
) -> Result<(), String> {
	let sddl = pipe_sddl(&helper.owner, system_owner);
	let mut descriptor = PSECURITY_DESCRIPTOR::default();
	unsafe {
		ConvertStringSecurityDescriptorToSecurityDescriptorW(
			&HSTRING::from(sddl),
			SDDL_REVISION_1,
			&mut descriptor,
			None,
		)
	}
	.map_err(|e| format!("The helper couldn't make its pipe's access: {e}"))?;
	let attributes = SECURITY_ATTRIBUTES {
		nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
		lpSecurityDescriptor: descriptor.0,
		bInheritHandle: false.into(),
	};
	let io_event = match unsafe { CreateEventW(None, true, false, PCWSTR::null()) } {
		Ok(handle) => OwnedHandle(handle),
		Err(e) => {
			unsafe {
				let _ = LocalFree(Some(HLOCAL(descriptor.0)));
			}
			return Err(format!("The helper couldn't make its pipe event: {e}"));
		}
	};
	// The first instance only if the name is free: a pipe someone else made isn't the helper's. Then
	// the next instance is always made before one is let go, so the name never lapses while the
	// helper runs, and no one else can take it.
	let make = |first: bool| {
		let base = PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED;
		let mode = if first { base | FILE_FLAG_FIRST_PIPE_INSTANCE } else { base };
		let pipe = unsafe {
			CreateNamedPipeW(
				&HSTRING::from(pipe_name),
				mode,
				PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
				INSTANCES,
				4096,
				4096,
				0,
				Some(&attributes),
			)
		};
		if pipe.is_invalid() {
			Err(format!("The helper couldn't open its pipe {pipe_name}: {}", windows::core::Error::from_thread()))
		} else {
			Ok(pipe)
		}
	};

	let result = (|| {
		let mut pipe = make(true)?;
		on_ready();
		loop {
			if is_stopped(stop_event) {
				unsafe {
					let _ = CloseHandle(pipe);
				}
				return Ok(());
			}
			unsafe {
				let _ = ResetEvent(io_event.0);
			}
			let mut overlapped = OVERLAPPED { hEvent: io_event.0, ..Default::default() };
			let connected = match unsafe { ConnectNamedPipe(pipe, Some(&mut overlapped)) } {
				Ok(()) => true,
				Err(ref e) if e.code() == ERROR_PIPE_CONNECTED.to_hresult() => true,
				Err(ref e) if e.code() == ERROR_IO_PENDING.to_hresult() => {
					wait_overlapped(pipe, &overlapped, io_event.0, stop_event, INFINITE).is_some()
				}
				Err(_) => false,
			};
			if is_stopped(stop_event) {
				unsafe {
					let _ = DisconnectNamedPipe(pipe);
					let _ = CloseHandle(pipe);
				}
				return Ok(());
			}
			let next = make(false);
			if connected {
				// Windows lets a pipe's server take its client's identity only once it has read from it.
				let line = read_line(pipe, io_event.0, stop_event, io_timeout);
				if !is_stopped(stop_event) {
					if let Some(line) = line {
						let response = match (caller(pipe), parse(&line)) {
							(None, _) => Response::refused("not-owner", "The helper couldn't tell who asked."),
							(_, Err(refused)) => refused,
							(Some(who), Ok(request)) => {
								// The process to end a launch with is the one at the other end, while it is still
								// connected, and only where the attach asks for it.
								let owned = matches!(request, Request::Attach { end_with_owner: true, .. });
								match owned.then(|| OwnerProcess::of_client(pipe, &who)) {
									Some(Err((code, why))) => Response::refused(code, why),
									Some(Ok(process)) => {
										helper.handle_from(&who, Some(Arc::new(process) as Arc<dyn Owner>), request)
									}
									None => helper.handle(&who, request),
								}
							}
						};
						answer(pipe, &response, io_event.0, stop_event, io_timeout);
					}
				}
				unsafe {
					let _ = DisconnectNamedPipe(pipe);
				}
			}
			unsafe {
				let _ = CloseHandle(pipe);
			}
			pipe = next?;
		}
	})();
	unsafe {
		let _ = LocalFree(Some(HLOCAL(descriptor.0)));
	}
	result
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::io::{BufRead, BufReader, Write};
	use std::sync::{mpsc, Arc};
	use windows::Win32::System::Threading::{GetCurrentProcessId, SetEvent};

	use crate::helper::{Deleted, Group, Helper, Marker, Platform, Record, Store};

	struct NoopPlatform;
	impl Platform for NoopPlatform {
		fn marker(&self, _: &str, _: &str) -> Option<Marker> {
			None
		}
		fn sessions_of(&self, _: &str, _: Option<&str>) -> Vec<u32> {
			vec![]
		}
		fn listener_owner(&self, _: u16) -> Option<String> {
			None
		}
		fn new_namespace_id(&self) -> String {
			String::new()
		}
		fn create_compartment(&self, _: &str) -> Result<u32, String> {
			Err("unused".into())
		}
		fn delete_compartment(&self, _: &Record) -> Result<Deleted, String> {
			Ok(Deleted::Now)
		}
		fn set_session_compartment(&self, _: u32, _: u32) -> Result<(), String> {
			Ok(())
		}
		fn session_compartment(&self, _: u32) -> Option<u32> {
			Some(1)
		}
		fn start_relay(&self, _: u32, _: u16, _: &str, _: &str) -> Result<u64, String> {
			Ok(1)
		}
		fn stop_relay(&self, _: u32) {}
		fn stop_relay_started(&self, _: u32, _: u64) {}
		fn group_sid(&self, _: &str) -> Option<String> {
			None
		}
		fn create_group(&self, _: &str) -> Result<String, String> {
			Err("unused".into())
		}
		fn add_member(&self, _: &str, _: &str) -> Result<(), String> {
			Ok(())
		}
		fn remove_member(&self, _: &str, _: &str) -> Result<(), String> {
			Ok(())
		}
		fn delete_group(&self, _: &str) -> Result<(), String> {
			Ok(())
		}
		fn enforce_endpoints(&self, _: &[crate::endpoints::Agent], _: &[String]) -> Result<(), String> {
			Ok(())
		}
	}

	struct EmptyStore;
	impl Store for EmptyStore {
		fn records(&self) -> Vec<Record> {
			vec![]
		}
		fn create(&self, _: &Record) -> Result<(), String> {
			Ok(())
		}
		fn update_if_match(&self, _: &str, _: &str, _: &Record) -> Result<bool, String> {
			Ok(false)
		}
		fn remove(&self, _: &str) {}
		fn groups(&self) -> Vec<Group> {
			vec![]
		}
		fn save_group(&self, _: &Group) -> Result<(), String> {
			Ok(())
		}
		fn remove_group(&self, _: &str) {}
		fn pools(&self) -> Vec<(String, crate::jobs::Pool)> {
			vec![]
		}
		fn save_pool(&self, _: &str, _: crate::jobs::Pool) -> Result<(), String> {
			Ok(())
		}
		fn leftovers(&self) -> Vec<(String, String)> {
			Vec::new()
		}
		fn keep_leftovers(&self, _: &str, _: &str) -> Result<(), String> {
			Ok(())
		}
		fn forget_leftovers(&self, _: &str) {}
		fn owner_ended(&self) -> Result<Vec<String>, String> {
			Ok(Vec::new())
		}
		fn has_record(&self, _: &str, _: &str) -> Result<bool, String> {
			Ok(false)
		}
		fn keep_owner_ended(&self, _: &str) -> Result<(), String> {
			Ok(())
		}
	}

	fn current_user_sid() -> String {
		super::super::sid::process_user(unsafe { GetCurrentProcessId() }).unwrap()
	}

	#[test]
	fn the_process_a_launch_ends_with_is_the_pipe_clients_and_its_exit_is_seen() {
		use std::io::Write as _;
		use std::process::{Command, Stdio};
		/// The child, ended however the test ends.
		struct Ended(std::process::Child);
		impl Drop for Ended {
			fn drop(&mut self) {
				let _ = self.0.kill();
				let _ = self.0.wait();
			}
		}
		let leaf = format!("chopin-owner-test-{}", std::process::id());
		let name = format!(r"\\.\pipe\{leaf}");
		let pipe = unsafe {
			CreateNamedPipeW(
				&HSTRING::from(name.as_str()),
				PIPE_ACCESS_DUPLEX,
				PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
				1,
				4096,
				4096,
				0,
				None,
			)
		};
		assert!(!pipe.is_invalid());
		let pipe = OwnedHandle(pipe);
		// Another process connects, and stays until told to go.
		let mut child = Ended(
			Command::new("powershell.exe")
				.args([
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					&format!(
						"$p = New-Object IO.Pipes.NamedPipeClientStream('.', '{leaf}', 'InOut'); $p.Connect(30000); $null = [Console]::In.ReadLine()"
					),
				])
				.stdin(Stdio::piped())
				.spawn()
				.unwrap(),
		);
		let (connected, waited) = std::sync::mpsc::channel();
		let raw = pipe.0 .0 as usize;
		std::thread::spawn(move || {
			let _ = unsafe { ConnectNamedPipe(HANDLE(raw as *mut core::ffi::c_void), None) };
			let _ = connected.send(());
		});
		waited.recv_timeout(Duration::from_secs(60)).expect("the child never connected");
		let me = current_user_sid();
		let owner = OwnerProcess::of_client(pipe.0, &me).unwrap();
		assert_eq!(owner.id(), child.0.id(), "the pipe client's process, not this one");
		assert!(!owner.exited());
		// A process that doesn't run as the one who asked is refused.
		assert_eq!(OwnerProcess::of_client(pipe.0, "S-1-5-21-1-2-3-4").err().map(|e| e.0), Some("owner-unknown"));
		// It exits: the held handle says so.
		child.0.stdin.take().unwrap().write_all(b"go\n").unwrap();
		let deadline = Instant::now() + Duration::from_secs(30);
		while !owner.exited() && Instant::now() < deadline {
			std::thread::sleep(Duration::from_millis(20));
		}
		assert!(owner.exited());
		// Asked again now, it has gone: never another process that has its id by now.
		assert_eq!(OwnerProcess::of_client(pipe.0, &me).err().map(|e| e.0), Some("owner-gone"));
	}

	#[test]
	fn service_pipe_sddl_sets_system_as_owner() {
		let sddl = pipe_sddl("S-1-5-21-1-2-3-1001", true);
		assert_eq!(sddl, "O:SYD:P(A;;GA;;;SY)(A;;0x12019F;;;S-1-5-21-1-2-3-1001)");
	}

	#[test]
	fn pipe_answers_owner_recovers_from_hung_client_and_stops_promptly_on_event() {
		let owner = current_user_sid();
		let pipe_name = format!(r"\\.\pipe\chopin-session-helper-test-{}", std::process::id());
		let stop = OwnedHandle(unsafe { CreateEventW(None, true, false, PCWSTR::null()) }.unwrap());
		let stop_raw = stop.0 .0 as usize;
		let (ready_tx, ready_rx) = mpsc::channel();
		let helper = Arc::new(Helper::new(NoopPlatform, EmptyStore, owner.clone()));
		let server_helper = helper.clone();
		let server_pipe = pipe_name.clone();
		let server = std::thread::spawn(move || {
			serve_on(&server_pipe, &server_helper, HANDLE(stop_raw as _), false, Duration::from_millis(250), || {
				let _ = ready_tx.send(());
			})
		});
		ready_rx.recv_timeout(Duration::from_secs(5)).unwrap();

		// 1. A second server trying to claim the same pipe name must fail (FIRST_PIPE_INSTANCE).
		let dummy_stop = OwnedHandle(unsafe { CreateEventW(None, true, false, PCWSTR::null()) }.unwrap());
		assert!(serve_on(&pipe_name, &helper, dummy_stop.0, false, Duration::from_millis(100), || {}).is_err());

		// 2. Normal request/response succeeds.
		let mut client = std::fs::OpenOptions::new().read(true).write(true).open(&pipe_name).unwrap();
		client.write_all(b"{\"op\":\"status\"}\n").unwrap();
		let mut line = String::new();
		BufReader::new(client).read_line(&mut line).unwrap();
		assert!(line.contains("\"ok\":true"), "{line}");

		// 3. A hung client that never writes a newline times out cleanly and doesn't wedge the next request.
		let hung = std::fs::OpenOptions::new().read(true).write(true).open(&pipe_name).unwrap();
		std::thread::sleep(Duration::from_millis(350));
		let mut client2 = std::fs::OpenOptions::new().read(true).write(true).open(&pipe_name).unwrap();
		client2.write_all(b"{\"op\":\"status\"}\n").unwrap();
		let mut line2 = String::new();
		BufReader::new(client2).read_line(&mut line2).unwrap();
		assert!(line2.contains("\"ok\":true"), "{line2}");
		drop(hung);

		// 4. A client that sends a request and stalls reading the reply must not block stop_event.
		let mut stalled = std::fs::OpenOptions::new().read(true).write(true).open(&pipe_name).unwrap();
		stalled.write_all(b"{\"op\":\"status\"}\n").unwrap();
		std::thread::sleep(Duration::from_millis(50));
		let started = Instant::now();
		unsafe {
			let _ = SetEvent(stop.0);
		}
		server.join().unwrap().unwrap();
		assert!(started.elapsed() < Duration::from_secs(2));
		drop(stalled);
	}
}
