//! The helper's only door: a named pipe only the owner and SYSTEM may open, on which each
//! connection is one request line and one answer line. Who asks is read from the pipe client's own
//! token, never from the request.

use windows::core::HSTRING;
use windows::Win32::Foundation::{CloseHandle, LocalFree, ERROR_PIPE_CONNECTED, HANDLE, HLOCAL};
use windows::Win32::Security::Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
use windows::Win32::Security::{RevertToSelf, PSECURITY_DESCRIPTOR, SECURITY_ATTRIBUTES, TOKEN_QUERY};
use windows::Win32::Storage::FileSystem::{
	FlushFileBuffers, ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, PIPE_ACCESS_DUPLEX,
};
use windows::Win32::System::Pipes::{
	ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, ImpersonateNamedPipeClient, PIPE_READMODE_BYTE,
	PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
};
use windows::Win32::System::Threading::{GetCurrentThread, OpenThreadToken};

use super::sid::{identifies, token_has_group, token_user, AGENT_USERS};
use super::Running;
use crate::request::{parse, Response, REQUEST_LIMIT};

pub const PIPE: &str = r"\\.\pipe\chopin-session-helper";

/// Read and write (`FILE_GENERIC_READ | FILE_GENERIC_WRITE`), as clients open a pipe. That holds
/// the right to make an instance too, which only matters while the helper isn't running: it makes its
/// own first instance with `FILE_FLAG_FIRST_PIPE_INSTANCE`, so it never serves on one someone else made.
const CLIENT_RIGHTS: &str = "0x12019F";

/// The person the helper was installed for, by the token of the client at the other end of `pipe`:
/// one that can be identified, and not an agent account.
fn caller(pipe: HANDLE) -> Option<String> {
	unsafe {
		ImpersonateNamedPipeClient(pipe).ok()?;
		let mut token = HANDLE::default();
		let opened = OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, true, &mut token);
		let _ = RevertToSelf();
		opened.ok()?;
		let user = (identifies(token) && !token_has_group(token, AGENT_USERS)).then(|| token_user(token)).flatten();
		let _ = CloseHandle(token);
		user
	}
}

fn read_line(pipe: HANDLE) -> Option<String> {
	let mut line = Vec::new();
	let mut buffer = [0u8; 4096];
	while line.len() <= REQUEST_LIMIT {
		let mut read = 0u32;
		if unsafe { ReadFile(pipe, Some(&mut buffer), Some(&mut read), None) }.is_err() || read == 0 {
			break;
		}
		line.extend_from_slice(&buffer[..read as usize]);
		if let Some(end) = line.iter().position(|&b| b == b'\n') {
			line.truncate(end);
			return String::from_utf8(line).ok();
		}
	}
	None
}

fn answer(pipe: HANDLE, response: &Response) {
	let mut said = serde_json::to_vec(response).unwrap_or_else(|_| b"{\"ok\":false}".to_vec());
	said.push(b'\n');
	let mut written = 0u32;
	unsafe {
		let _ = WriteFile(pipe, Some(&said), Some(&mut written), None);
		let _ = FlushFileBuffers(pipe);
	}
}

/// How many instances of the pipe there may be: the one serving and the one waiting.
const INSTANCES: u32 = 2;

/// Serves requests one at a time until `stop` says so; the service wakes it to stop by connecting.
pub fn serve(helper: &Running, stop: &dyn Fn() -> bool) -> Result<(), String> {
	let sddl = format!("D:P(A;;GA;;;SY)(A;;{CLIENT_RIGHTS};;;{})", helper.owner);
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
	// The first instance only if the name is free: a pipe someone else made isn't the helper's. Then
	// the next instance is always made before one is let go, so the name never lapses while the
	// helper runs, and no one else can take it.
	let make = |first: bool| {
		let mode = if first { PIPE_ACCESS_DUPLEX | FILE_FLAG_FIRST_PIPE_INSTANCE } else { PIPE_ACCESS_DUPLEX };
		let pipe = unsafe {
			CreateNamedPipeW(
				&HSTRING::from(PIPE),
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
			Err(format!("The helper couldn't open its pipe {PIPE}: {}", windows::core::Error::from_thread()))
		} else {
			Ok(pipe)
		}
	};
	let result = (|| {
		let mut pipe = make(true)?;
		loop {
			if stop() {
				unsafe {
					let _ = CloseHandle(pipe);
				}
				return Ok(());
			}
			let connected = unsafe { ConnectNamedPipe(pipe, None) };
			let next = make(false);
			if connected.is_ok() || connected.as_ref().is_err_and(|e| e.code() == ERROR_PIPE_CONNECTED.to_hresult()) {
				if !stop() {
					// Windows lets a pipe's server take its client's identity only once it has read from it.
					let line = read_line(pipe);
					let response = match (caller(pipe), line.map(|line| parse(&line))) {
						(None, _) => Response::refused("not-owner", "The helper couldn't tell who asked."),
						(_, None) => Response::refused("malformed", "The request didn't arrive whole."),
						(_, Some(Err(refused))) => refused,
						(Some(who), Some(Ok(request))) => helper.handle(&who, request),
					};
					answer(pipe, &response);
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

/// Connects to the pipe and goes, which wakes `serve` to see that it should stop.
pub fn wake() {
	let _ = std::fs::OpenOptions::new().read(true).write(true).open(PIPE);
}
