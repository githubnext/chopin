//! Reading who a token, a thread or a process belongs to.

use windows::core::PWSTR;
use windows::Win32::Foundation::{CloseHandle, LocalFree, HANDLE, HLOCAL};
use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
use windows::Win32::Security::{
	GetTokenInformation, SecurityIdentification, TokenGroups, TokenImpersonationLevel, TokenUser, PSID,
	SECURITY_IMPERSONATION_LEVEL, TOKEN_GROUPS, TOKEN_QUERY, TOKEN_USER,
};
use windows::Win32::System::Threading::{OpenProcess, OpenProcessToken, PROCESS_QUERY_LIMITED_INFORMATION};

/// Agent users: what every account Windows makes for an isolation session belongs to.
pub const AGENT_USERS: &str = "S-1-5-32-586";

pub fn sid_string(sid: PSID) -> Option<String> {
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

/// The user a token is for.
pub fn token_user(token: HANDLE) -> Option<String> {
	let buffer = information(token, TokenUser)?;
	let user = unsafe { &*(buffer.as_ptr() as *const TOKEN_USER) };
	sid_string(user.User.Sid)
}

/// Whether a token's groups hold `group` (enabled or not).
pub fn token_has_group(token: HANDLE, group: &str) -> bool {
	let Some(buffer) = information(token, TokenGroups) else { return true };
	let groups = unsafe { &*(buffer.as_ptr() as *const TOKEN_GROUPS) };
	let all = unsafe { std::slice::from_raw_parts(groups.Groups.as_ptr(), groups.GroupCount as usize) };
	all.iter().any(|g| sid_string(g.Sid).as_deref() == Some(group))
}

/// Whether an impersonation token lets its holder be identified, not merely be anonymous.
pub fn identifies(token: HANDLE) -> bool {
	let Some(buffer) = information(token, TokenImpersonationLevel) else { return false };
	let level = unsafe { *(buffer.as_ptr() as *const SECURITY_IMPERSONATION_LEVEL) };
	level.0 >= SecurityIdentification.0
}

/// The user process `pid` runs as.
pub fn process_user(pid: u32) -> Option<String> {
	unsafe {
		let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid).ok()?;
		let mut token = HANDLE::default();
		let opened = OpenProcessToken(process, TOKEN_QUERY, &mut token);
		let _ = CloseHandle(process);
		opened.ok()?;
		let user = token_user(token);
		let _ = CloseHandle(token);
		user
	}
}
