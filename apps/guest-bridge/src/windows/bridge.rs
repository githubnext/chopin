//! The device check, the host's vsock listener, the launcher's lanes on the pipe, and the relay.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use windows::core::{HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
	GetLastError, LocalFree, ERROR_IO_PENDING, ERROR_PIPE_CONNECTED, HANDLE, HLOCAL, INVALID_HANDLE_VALUE,
	WAIT_OBJECT_0,
};
use windows::Win32::Security::Authorization::{
	ConvertSecurityDescriptorToStringSecurityDescriptorW, ConvertSidToStringSidW,
	ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo, SDDL_REVISION_1, SE_KERNEL_OBJECT,
};
use windows::Win32::Security::{
	GetTokenInformation, RevertToSelf, SecurityIdentification, TokenImpersonationLevel, TokenSessionId, TokenUser,
	DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, SECURITY_IMPERSONATION_LEVEL, TOKEN_QUERY,
	TOKEN_USER,
};
use windows::Win32::Storage::FileSystem::{
	CreateFileW, QueryDosDeviceW, ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, FILE_FLAG_OVERLAPPED,
	FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING, PIPE_ACCESS_DUPLEX, READ_CONTROL,
};
use windows::Win32::System::Pipes::{
	ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, GetNamedPipeClientProcessId, ImpersonateNamedPipeClient,
	PIPE_READMODE_BYTE, PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows::Win32::System::Threading::{
	CreateEventW, GetCurrentThread, OpenThreadToken, ResetEvent, SetEvent, WaitForMultipleObjects, INFINITE,
};
use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

use super::{log, OwnedHandle, Settings};
use crate::gate::{device_dacl_shut, is_launcher, is_preamble, PREAMBLE, SERVICE_SID};

/// The pipe the launcher's lanes connect to.
pub const PIPE: &str = r"\\.\pipe\chopin-guest-launcher";
/// The guest's vsock port the host connects to, as for a Linux guest's launcher.
const PORT: u32 = 1002;
/// The host's vsock address.
const HOST_CID: u32 = 2;
/// AF_VSOCK, as viosock registers it with Winsock.
const AF_VSOCK: i32 = 40;
/// How many lanes there may be at once: idle ones waiting for the host, and ones carrying a connection.
const LANES: u32 = 4;
/// How long a lane may take to send its preamble once connected.
const PREAMBLE_WAIT: Duration = Duration::from_secs(5);
/// How long a host connection waits for an idle lane before it's closed; the host connects again.
const PAIR_WAIT: Duration = Duration::from_secs(5);
/// What a lane's client may do: read and write the pipe's data and attributes, and wait on it. Not
/// FILE_CREATE_PIPE_INSTANCE (FILE_APPEND_DATA, 0x4), so no client can make an instance of the pipe.
const CLIENT_RIGHTS: &str = "0x12018B";

// Winsock, declared here as viosock's provider is reached: AF_VSOCK has no binding in the windows crate.
#[repr(C)]
#[derive(Default)]
struct SockaddrVm {
	family: u16,
	reserved: u16,
	port: u32,
	cid: u32,
	zero: [u8; 4],
}
type Socket = usize;
const INVALID_SOCKET: Socket = usize::MAX;
#[link(name = "ws2_32")]
extern "system" {
	fn WSAStartup(version: u16, data: *mut u8) -> i32;
	fn socket(family: i32, kind: i32, protocol: i32) -> Socket;
	fn bind(socket: Socket, address: *const SockaddrVm, length: i32) -> i32;
	fn listen(socket: Socket, backlog: i32) -> i32;
	fn accept(socket: Socket, address: *mut SockaddrVm, length: *mut i32) -> Socket;
	fn recv(socket: Socket, buffer: *mut u8, length: i32, flags: i32) -> i32;
	fn send(socket: Socket, buffer: *const u8, length: i32, flags: i32) -> i32;
	fn shutdown(socket: Socket, how: i32) -> i32;
	fn closesocket(socket: Socket) -> i32;
	fn WSAGetLastError() -> i32;
}
#[repr(C)]
struct UnicodeString {
	length: u16,
	maximum: u16,
	buffer: *mut u16,
}
#[repr(C)]
struct ProcessIdInformation {
	process: usize,
	image: UnicodeString,
}
#[link(name = "ntdll")]
extern "system" {
	fn NtQuerySystemInformation(class: u32, info: *mut core::ffi::c_void, length: u32, returned: *mut u32) -> i32;
}
/// SystemProcessIdInformation: a process's image by its id, which any account may ask.
const SYSTEM_PROCESS_ID_INFORMATION: u32 = 0x58;

/// A vsock socket, closed when dropped.
struct VsockSocket(Socket);
impl Drop for VsockSocket {
	fn drop(&mut self) {
		unsafe {
			closesocket(self.0);
		}
	}
}

/// The vsock device's DACL, as Windows writes it.
pub fn device_dacl() -> Result<String, String> {
	let device = HSTRING::from(r"\\.\Viosock");
	let handle = unsafe {
		CreateFileW(
			PCWSTR(device.as_ptr()),
			READ_CONTROL.0,
			FILE_SHARE_READ | FILE_SHARE_WRITE,
			None,
			OPEN_EXISTING,
			Default::default(),
			None,
		)
	}
	.map_err(|e| format!("the VirtIO socket device can't be opened: {e}"))?;
	let handle = OwnedHandle(handle);
	let mut descriptor = PSECURITY_DESCRIPTOR::default();
	let status = unsafe {
		GetSecurityInfo(
			handle.0,
			SE_KERNEL_OBJECT,
			DACL_SECURITY_INFORMATION,
			None,
			None,
			None,
			None,
			Some(&mut descriptor),
		)
	};
	if status.is_err() {
		return Err(format!("the VirtIO socket device's security can't be read ({status:?})"));
	}
	let mut text = PWSTR::null();
	let converted = unsafe {
		ConvertSecurityDescriptorToStringSecurityDescriptorW(
			descriptor,
			SDDL_REVISION_1,
			DACL_SECURITY_INFORMATION,
			&mut text,
			None,
		)
	};
	unsafe {
		let _ = LocalFree(Some(HLOCAL(descriptor.0)));
	}
	converted.map_err(|e| format!("the VirtIO socket device's security can't be written out: {e}"))?;
	let value = unsafe { text.to_string() }.unwrap_or_default();
	unsafe {
		let _ = LocalFree(Some(HLOCAL(text.0.cast())));
	}
	Ok(value)
}

/// Refuses unless the vsock device is open to SYSTEM and this service alone.
pub fn check_device() -> Result<(), String> {
	let dacl = device_dacl()?;
	if device_dacl_shut(&dacl) {
		Ok(())
	} else {
		Err(format!("the VirtIO socket device's security is {dacl}, not SYSTEM's and {SERVICE_SID}'s alone"))
	}
}

/// An idle lane the host may take: the bridge hands it a host connection and sets its event.
struct Idle {
	paired: Mutex<Option<VsockSocket>>,
	event: OwnedHandle,
}

/// The idle lanes, oldest first.
struct Pool {
	idle: Mutex<VecDeque<Arc<Idle>>>,
	more: Condvar,
}

impl Pool {
	/// Takes an idle lane, waiting until one is there or `wait` has passed.
	fn take(&self, wait: Duration) -> Option<Arc<Idle>> {
		let deadline = Instant::now() + wait;
		let mut idle = self.idle.lock().unwrap_or_else(|e| e.into_inner());
		loop {
			if let Some(lane) = idle.pop_front() {
				return Some(lane);
			}
			let left = deadline.saturating_duration_since(Instant::now());
			if left.is_zero() {
				return None;
			}
			idle = self.more.wait_timeout(idle, left).unwrap_or_else(|e| e.into_inner()).0;
		}
	}

	/// Takes `lane` out of the pool, answering whether it was still there, so the host can no longer take it.
	fn withdraw(&self, lane: &Arc<Idle>) -> bool {
		let mut idle = self.idle.lock().unwrap_or_else(|e| e.into_inner());
		let before = idle.len();
		idle.retain(|other| !Arc::ptr_eq(other, lane));
		idle.len() != before
	}
}

fn event() -> Result<OwnedHandle, String> {
	unsafe { CreateEventW(None, true, false, PCWSTR::null()) }.map(OwnedHandle).map_err(|e| format!("no event: {e}"))
}

/// Waits for an overlapped operation on `handle` until it completes, `stop` signals or `timeout` passes. On stop or
/// timeout it cancels the operation and waits for the cancellation, so the caller's OVERLAPPED and buffer stay valid.
fn finish(handle: HANDLE, overlapped: &OVERLAPPED, stop: HANDLE, timeout: Option<Duration>) -> Option<u32> {
	let ms = timeout.map_or(INFINITE, |t| t.as_millis().clamp(1, u32::MAX as u128 - 1) as u32);
	let signaled = unsafe { WaitForMultipleObjects(&[stop, overlapped.hEvent], false, ms) };
	let mut done = 0u32;
	if signaled.0 == WAIT_OBJECT_0.0 + 1 {
		return unsafe { GetOverlappedResult(handle, overlapped, &mut done, false) }.ok().map(|()| done);
	}
	unsafe {
		let _ = CancelIoEx(handle, Some(overlapped));
		let _ = GetOverlappedResult(handle, overlapped, &mut done, true);
	}
	None
}

/// Reads into `buffer` from the pipe: the bytes read, or None on its end, an error, stop or timeout.
fn read(pipe: HANDLE, buffer: &mut [u8], io: HANDLE, stop: HANDLE, timeout: Option<Duration>) -> Option<usize> {
	unsafe {
		let _ = ResetEvent(io);
	}
	let mut overlapped = OVERLAPPED { hEvent: io, ..Default::default() };
	let mut got = 0u32;
	match unsafe { ReadFile(pipe, Some(buffer), Some(&mut got), Some(&mut overlapped)) } {
		Ok(()) => (got > 0).then_some(got as usize),
		Err(e) if e.code() == ERROR_IO_PENDING.to_hresult() => {
			finish(pipe, &overlapped, stop, timeout).filter(|&n| n > 0).map(|n| n as usize)
		}
		Err(_) => None,
	}
}

/// Writes all of `data` to the pipe.
fn write(pipe: HANDLE, mut data: &[u8], io: HANDLE, stop: HANDLE) -> bool {
	while !data.is_empty() {
		unsafe {
			let _ = ResetEvent(io);
		}
		let mut overlapped = OVERLAPPED { hEvent: io, ..Default::default() };
		let mut put = 0u32;
		let wrote = match unsafe { WriteFile(pipe, Some(data), Some(&mut put), Some(&mut overlapped)) } {
			Ok(()) => put,
			Err(e) if e.code() == ERROR_IO_PENDING.to_hresult() => match finish(pipe, &overlapped, stop, None) {
				Some(n) => n,
				None => return false,
			},
			Err(_) => return false,
		};
		if wrote == 0 {
			return false;
		}
		data = &data[wrote as usize..];
	}
	true
}

fn sid_string(sid: windows::Win32::Security::PSID) -> Option<String> {
	let mut text = PWSTR::null();
	unsafe {
		ConvertSidToStringSidW(sid, &mut text).ok()?;
		let value = text.to_string().ok();
		let _ = LocalFree(Some(HLOCAL(text.0.cast())));
		value
	}
}

fn information(token: HANDLE, class: windows::Win32::Security::TOKEN_INFORMATION_CLASS) -> Option<Vec<u8>> {
	let mut size = 0u32;
	unsafe {
		let _ = GetTokenInformation(token, class, None, 0, &mut size);
		if size == 0 {
			return None;
		}
		let mut buffer = vec![0u8; size as usize];
		GetTokenInformation(token, class, Some(buffer.as_mut_ptr().cast()), size, &mut size).ok()?;
		Some(buffer)
	}
}

/// The image of process `pid`, as the system's process table names it (`\Device\HarddiskVolumeN\...`).
fn image_of(pid: u32) -> Option<String> {
	let mut name = vec![0u16; 1024];
	let mut info = ProcessIdInformation {
		process: pid as usize,
		image: UnicodeString { length: 0, maximum: (name.len() * 2) as u16, buffer: name.as_mut_ptr() },
	};
	let status = unsafe {
		NtQuerySystemInformation(
			SYSTEM_PROCESS_ID_INFORMATION,
			(&mut info as *mut ProcessIdInformation).cast(),
			std::mem::size_of::<ProcessIdInformation>() as u32,
			std::ptr::null_mut(),
		)
	};
	(status == 0).then(|| String::from_utf16_lossy(&name[..info.image.length as usize / 2]))
}

/// The device the drive of `path` stands for, as `\Device\HarddiskVolumeN`.
fn drive_device(path: &str) -> Option<String> {
	let drive = HSTRING::from(path.get(..2)?);
	let mut target = vec![0u16; 512];
	let length = unsafe { QueryDosDeviceW(PCWSTR(drive.as_ptr()), Some(&mut target)) } as usize;
	(length > 0)
		.then(|| String::from_utf16_lossy(&target[..target[..length].iter().position(|&c| c == 0).unwrap_or(length)]))
}

/// Whether the client of `pipe`, which just sent its preamble, is the launcher: identified (no more) as the owner, in
/// the session its sign-in gives it, running the installed launcher. The thread's impersonation ends before anything
/// else, and a failure to end it ends the process.
fn verify(pipe: HANDLE, settings: &Settings) -> Result<(), String> {
	let token = unsafe {
		ImpersonateNamedPipeClient(pipe).map_err(|e| format!("can't identify the client: {e}"))?;
		let mut token = HANDLE::default();
		let opened = OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, true, &mut token);
		if RevertToSelf().is_err() {
			std::process::abort();
		}
		opened.map_err(|e| format!("can't read the client's token: {e}"))?;
		OwnedHandle(token)
	};
	let level = information(token.0, TokenImpersonationLevel)
		.map(|b| unsafe { *(b.as_ptr() as *const SECURITY_IMPERSONATION_LEVEL) })
		.ok_or("the client's impersonation level can't be read")?;
	if level != SecurityIdentification {
		return Err(format!("the client connected at impersonation level {}, not identification", level.0));
	}
	let user = information(token.0, TokenUser)
		.and_then(|b| sid_string(unsafe { &*(b.as_ptr() as *const TOKEN_USER) }.User.Sid))
		.ok_or("the client's user can't be read")?;
	if user != settings.owner {
		return Err(format!("the client runs as {user}, not the launcher's account"));
	}
	let session = information(token.0, TokenSessionId)
		.map(|b| unsafe { *(b.as_ptr() as *const u32) })
		.ok_or("the client's session can't be read")?;
	if (settings.logon == "S4U") != (session == 0) {
		return Err(format!("the client runs in session {session}, which a {} sign-in doesn't give", settings.logon));
	}
	let mut pid = 0u32;
	unsafe { GetNamedPipeClientProcessId(pipe, &mut pid) }
		.map_err(|e| format!("the client's process isn't known: {e}"))?;
	let image = image_of(pid).ok_or("the client's program can't be read")?;
	let device = drive_device(&settings.launcher).ok_or("the launcher's drive isn't known")?;
	if !is_launcher(&image, &settings.launcher, &device) {
		return Err(format!("the client runs {image}, not the launcher"));
	}
	Ok(())
}

/// The pipe's security: owned by this service's SID, which the launcher checks before it sends anything, with full
/// control for it, which makes the pipe's instances; for SYSTEM and the launcher's account, only a client's rights.
fn pipe_security(owner: &str) -> Result<(PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES), String> {
	let sddl = HSTRING::from(format!(
		"O:{SERVICE_SID}D:P(A;;FA;;;{SERVICE_SID})(A;;{CLIENT_RIGHTS};;;SY)(A;;{CLIENT_RIGHTS};;;{owner})"
	));
	let mut descriptor = PSECURITY_DESCRIPTOR::default();
	unsafe {
		ConvertStringSecurityDescriptorToSecurityDescriptorW(
			PCWSTR(sddl.as_ptr()),
			SDDL_REVISION_1,
			&mut descriptor,
			None,
		)
	}
	.map_err(|e| format!("the pipe's security can't be made: {e}"))?;
	let attributes = SECURITY_ATTRIBUTES {
		nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
		lpSecurityDescriptor: descriptor.0,
		bInheritHandle: false.into(),
	};
	Ok((descriptor, attributes))
}

fn instance(attributes: &SECURITY_ATTRIBUTES, first: bool) -> Result<OwnedHandle, String> {
	let name = HSTRING::from(PIPE);
	let mode = PIPE_ACCESS_DUPLEX
		| FILE_FLAG_OVERLAPPED
		| if first { FILE_FLAG_FIRST_PIPE_INSTANCE } else { Default::default() };
	let handle = unsafe {
		CreateNamedPipeW(
			PCWSTR(name.as_ptr()),
			mode,
			PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
			LANES,
			64 * 1024,
			64 * 1024,
			0,
			Some(attributes),
		)
	};
	if handle == INVALID_HANDLE_VALUE {
		let error = unsafe { GetLastError() };
		return Err(format!("the pipe {PIPE} can't be made ({error:?}): another process may hold its name"));
	}
	Ok(OwnedHandle(handle))
}

/// Waits for a client to connect to `pipe`.
fn connect(pipe: HANDLE, io: HANDLE, stop: HANDLE) -> bool {
	unsafe {
		let _ = ResetEvent(io);
	}
	let mut overlapped = OVERLAPPED { hEvent: io, ..Default::default() };
	match unsafe { ConnectNamedPipe(pipe, Some(&mut overlapped)) } {
		Ok(()) => true,
		Err(e) if e.code() == ERROR_PIPE_CONNECTED.to_hresult() => true,
		Err(e) if e.code() == ERROR_IO_PENDING.to_hresult() => finish(pipe, &overlapped, stop, None).is_some(),
		Err(_) => false,
	}
}

/// Relays bytes between the host's connection and the lane until either ends, then ends both.
fn relay(pipe: HANDLE, host: VsockSocket, stop: HANDLE) {
	let pipe_raw = pipe.0 as usize;
	let stop_raw = stop.0 as usize;
	let host_raw = host.0;
	let up = std::thread::spawn(move || {
		// Host to launcher.
		let pipe = HANDLE(pipe_raw as *mut core::ffi::c_void);
		let stop = HANDLE(stop_raw as *mut core::ffi::c_void);
		let Ok(io) = event() else { return };
		let mut buffer = vec![0u8; 64 * 1024];
		loop {
			let n = unsafe { recv(host_raw, buffer.as_mut_ptr(), buffer.len() as i32, 0) };
			if n <= 0 || !write(pipe, &buffer[..n as usize], io.0, stop) {
				break;
			}
		}
		unsafe {
			let _ = CancelIoEx(pipe, None);
			shutdown(host_raw, 2);
		}
	});
	// Launcher to host.
	if let Ok(io) = event() {
		let mut buffer = vec![0u8; 64 * 1024];
		while let Some(n) = read(pipe, &mut buffer, io.0, stop, None) {
			let mut sent = 0usize;
			while sent < n {
				let wrote = unsafe { send(host_raw, buffer[sent..n].as_ptr(), (n - sent) as i32, 0) };
				if wrote <= 0 {
					break;
				}
				sent += wrote as usize;
			}
			if sent < n {
				break;
			}
		}
	}
	unsafe {
		shutdown(host_raw, 2);
		let _ = CancelIoEx(pipe, None);
	}
	let _ = up.join();
	drop(host);
}

/// One lane's life, again and again until stop: an instance of the pipe, its client checked, offered to the host
/// while idle, relayed once paired, then ended. A paired lane is never offered again.
fn lane(
	pool: Arc<Pool>,
	settings: Arc<Settings>,
	attributes: SendAttributes,
	stop: HANDLE,
	first: bool,
	stopping: Arc<AtomicBool>,
) {
	let mut first = first;
	while !stopping.load(Ordering::SeqCst) {
		let pipe = match instance(&attributes.0, first) {
			Ok(pipe) => pipe,
			Err(error) => {
				log(&error);
				if first {
					// Someone else holds the name: the bridge doesn't serve on a pipe it didn't make.
					stopping.store(true, Ordering::SeqCst);
					unsafe {
						let _ = SetEvent(stop);
					}
					return;
				}
				std::thread::sleep(Duration::from_secs(1));
				continue;
			}
		};
		first = false;
		let Ok(io) = event() else { return };
		if !connect(pipe.0, io.0, stop) {
			continue;
		}
		let mut line = [0u8; 64];
		let mut got = 0usize;
		let deadline = Instant::now() + PREAMBLE_WAIT;
		let mut ok = false;
		while got < PREAMBLE.len() {
			let left = deadline.saturating_duration_since(Instant::now());
			if left.is_zero() {
				break;
			}
			// Exactly the preamble's bytes, so no byte of what follows is read here.
			match read(pipe.0, &mut line[got..PREAMBLE.len()], io.0, stop, Some(left)) {
				Some(n) => got += n,
				None => break,
			}
			ok = got == PREAMBLE.len() && is_preamble(&line[..got]);
		}
		if !ok {
			log("a lane didn't send the preamble in time; closed");
			unsafe {
				let _ = DisconnectNamedPipe(pipe.0);
			}
			continue;
		}
		if let Err(why) = verify(pipe.0, &settings) {
			log(&format!("a lane was refused: {why}"));
			unsafe {
				let _ = DisconnectNamedPipe(pipe.0);
			}
			continue;
		}
		let Ok(paired_event) = event() else { return };
		let idle = Arc::new(Idle { paired: Mutex::new(None), event: paired_event });
		pool.idle.lock().unwrap_or_else(|e| e.into_inner()).push_back(idle.clone());
		pool.more.notify_one();
		// Idle: a one-byte read notices the client leaving (or sending what it mustn't) while it waits to be paired.
		unsafe {
			let _ = ResetEvent(io.0);
		}
		let mut probe = [0u8; 1];
		let mut overlapped = OVERLAPPED { hEvent: io.0, ..Default::default() };
		let mut got = 0u32;
		let pending = match unsafe { ReadFile(pipe.0, Some(&mut probe), Some(&mut got), Some(&mut overlapped)) } {
			Ok(()) => false,
			Err(e) => e.code() == ERROR_IO_PENDING.to_hresult(),
		};
		let signaled = if pending {
			unsafe { WaitForMultipleObjects(&[stop, idle.event.0, io.0], false, INFINITE) }.0 - WAIT_OBJECT_0.0
		} else {
			2
		};
		if pending {
			unsafe {
				let _ = CancelIoEx(pipe.0, Some(&overlapped));
				let mut done = 0u32;
				let _ = GetOverlappedResult(pipe.0, &overlapped, &mut done, true);
				got = done;
			}
		}
		let host = idle.paired.lock().unwrap_or_else(|e| e.into_inner()).take();
		if signaled == 1 && got == 0 {
			if let Some(host) = host {
				relay(pipe.0, host, stop);
				log("a host connection ended");
			}
		} else {
			// Stop, the client left or sent bytes unasked: the lane goes, and a host that took it in the meantime is
			// closed (it connects again).
			pool.withdraw(&idle);
			drop(host);
		}
		unsafe {
			let _ = DisconnectNamedPipe(pipe.0);
		}
	}
}

/// SECURITY_ATTRIBUTES the lane threads share; the descriptor it points to lives as long as the service.
#[derive(Clone, Copy)]
struct SendAttributes(SECURITY_ATTRIBUTES);
unsafe impl Send for SendAttributes {}

/// Serves until `stop` signals: checks the device, makes the lanes' pipe and the host's listener, then pairs each host
/// connection with an idle lane. `ready` is called once both exist.
pub fn serve(settings: Settings, stop: HANDLE, stopping: Arc<AtomicBool>, ready: impl FnOnce()) -> Result<(), String> {
	check_device()?;
	let settings = Arc::new(settings);
	let (descriptor, attributes) = pipe_security(&settings.owner)?;
	let attributes = SendAttributes(attributes);
	let pool = Arc::new(Pool { idle: Mutex::new(VecDeque::new()), more: Condvar::new() });

	let mut data = vec![0u8; 512];
	if unsafe { WSAStartup(0x0202, data.as_mut_ptr()) } != 0 {
		return Err("Winsock didn't start".into());
	}
	let listener = VsockSocket(unsafe { socket(AF_VSOCK, 1, 0) });
	if listener.0 == INVALID_SOCKET {
		return Err(format!("no vsock socket (Winsock error {})", unsafe { WSAGetLastError() }));
	}
	let address = SockaddrVm { family: AF_VSOCK as u16, port: PORT, cid: u32::MAX, ..Default::default() };
	if unsafe { bind(listener.0, &address, std::mem::size_of::<SockaddrVm>() as i32) } != 0 {
		return Err(format!("vsock port {PORT} can't be bound (Winsock error {})", unsafe { WSAGetLastError() }));
	}
	if unsafe { listen(listener.0, LANES as i32) } != 0 {
		return Err(format!("vsock port {PORT} can't be listened on (Winsock error {})", unsafe { WSAGetLastError() }));
	}

	let stop_raw = stop.0 as usize;
	let mut lanes = Vec::new();
	for index in 0..LANES {
		let (pool, settings, stopping) = (pool.clone(), settings.clone(), stopping.clone());
		lanes.push(std::thread::spawn(move || {
			lane(pool, settings, attributes, HANDLE(stop_raw as *mut core::ffi::c_void), index == 0, stopping)
		}));
		if index == 0 {
			// The first instance, made with FILE_FLAG_FIRST_PIPE_INSTANCE, before the others.
			std::thread::sleep(Duration::from_millis(200));
		}
	}
	ready();
	log(&format!("serving vsock port {PORT} for {}", settings.launcher));

	let listening = listener.0;
	let accepter = {
		let (pool, stopping) = (pool.clone(), stopping.clone());
		std::thread::spawn(move || {
			while !stopping.load(Ordering::SeqCst) {
				let mut peer = SockaddrVm::default();
				let mut length = std::mem::size_of::<SockaddrVm>() as i32;
				let accepted = unsafe { accept(listening, &mut peer, &mut length) };
				if accepted == INVALID_SOCKET {
					if stopping.load(Ordering::SeqCst) {
						break;
					}
					std::thread::sleep(Duration::from_millis(100));
					continue;
				}
				let host = VsockSocket(accepted);
				if peer.cid != HOST_CID {
					log(&format!("refused a vsock connection from CID {}", peer.cid));
					continue;
				}
				match pool.take(PAIR_WAIT) {
					Some(lane) => {
						*lane.paired.lock().unwrap_or_else(|e| e.into_inner()) = Some(host);
						unsafe {
							let _ = SetEvent(lane.event.0);
						}
					}
					None => log("no lane for a host connection within 5 s; closed"),
				}
			}
		})
	};

	unsafe {
		WaitForMultipleObjects(&[stop], false, INFINITE);
	}
	stopping.store(true, Ordering::SeqCst);
	drop(listener);
	let _ = accepter.join();
	for lane in lanes {
		let _ = lane.join();
	}
	unsafe {
		let _ = LocalFree(Some(HLOCAL(descriptor.0)));
	}
	Ok(())
}
