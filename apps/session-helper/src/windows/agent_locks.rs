//! agent-desktop's interaction locks for the launch accounts.
//!
//! agent-desktop keeps each account's interaction lock in `ProgramData\agent-desktop\<SID>` on
//! Windows' own drive, a folder it makes on first use: owned by the account, with a DACL of SYSTEM,
//! the administrators and the account alone that inherits nothing. It refuses one that isn't so, and
//! reads no setting that could move it. No launch account may create anything machine-wide, so none
//! can make its own: the helper makes each attached account's folder, afresh (`make`), and removes it
//! once the launch has ended (`remove`), and its sweep removes every other launch account's
//! (`sweep`).
//!
//! The parent folder is setup's (`chopin windows setup`): SYSTEM's and the administrators', which
//! every account may read. The helper never makes it, and never works in one that is a link, isn't
//! where its name says, isn't theirs, or lets anyone else add to it. Nothing here follows a link: a
//! link where a folder is expected goes as the link, and removing a folder removes each link in it
//! as the link (`std::fs::remove_dir_all`).

use std::ffi::{c_void, OsString};
use std::os::windows::ffi::OsStringExt;
use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::{Mutex, Once};

use windows::core::{w, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
	CloseHandle, GetLastError, LocalFree, ERROR_NONE_MAPPED, ERROR_NOT_ALL_ASSIGNED, ERROR_SUCCESS, HANDLE, HLOCAL,
};
use windows::Win32::NetworkManagement::NetManagement::{
	NetApiBufferFree, NetUserGetLocalGroups, LG_INCLUDE_INDIRECT, LOCALGROUP_USERS_INFO_0, MAX_PREFERRED_LENGTH,
};
use windows::Win32::Security::Authorization::{
	ConvertStringSecurityDescriptorToSecurityDescriptorW, ConvertStringSidToSidW, GetSecurityInfo, SDDL_REVISION_1,
	SE_FILE_OBJECT,
};
use windows::Win32::Security::{
	AdjustTokenPrivileges, GetAce, LookupAccountSidW, LookupPrivilegeValueW, ACCESS_ALLOWED_ACE, ACE_HEADER, ACL,
	DACL_SECURITY_INFORMATION, LUID_AND_ATTRIBUTES, OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID,
	SECURITY_ATTRIBUTES, SE_PRIVILEGE_ENABLED, SID_NAME_USE, TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES,
	TOKEN_PRIVILEGES_ATTRIBUTES, TOKEN_QUERY,
};
use windows::Win32::Storage::FileSystem::{
	CreateDirectoryW, CreateFileW, GetFileInformationByHandle, GetFinalPathNameByHandleW, BY_HANDLE_FILE_INFORMATION,
	FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
	FILE_NAME_NORMALIZED, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
	READ_CONTROL,
};
use windows::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;
use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

use super::sid::{sid_string, AGENT_USERS};

/// SYSTEM and the administrators: the only ones the parent folder may let add to it or change it.
const TRUSTED: [&str; 2] = ["S-1-5-18", "S-1-5-32-544"];

/// What lets a trustee add to, remove from or change a folder: `FILE_ADD_FILE`,
/// `FILE_ADD_SUBDIRECTORY`, `FILE_WRITE_EA`, `FILE_DELETE_CHILD`, `FILE_WRITE_ATTRIBUTES`, `DELETE`,
/// `WRITE_DAC`, `WRITE_OWNER`, `GENERIC_ALL` and `GENERIC_WRITE`.
const CHANGES: u32 = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x1_0000 | 0x4_0000 | 0x8_0000 | 0x1000_0000 | 0x4000_0000;

/// What to tell an administrator when the parent folder can't be trusted.
const FIX: &str = "Run `chopin windows setup --for <the local user chopin runs as>` as an administrator to make it so.";

/// One folder change at a time in this process: the restore privilege, which giving a folder to
/// another account needs, is on only while one is made.
static MAKING: Mutex<()> = Mutex::new(());

/// A handle closed when it goes.
struct Owned(HANDLE);
impl Drop for Owned {
	fn drop(&mut self) {
		let _ = unsafe { CloseHandle(self.0) };
	}
}

/// Memory Windows allocated, freed when it goes.
struct Local(*mut c_void);
impl Drop for Local {
	fn drop(&mut self) {
		if !self.0.is_null() {
			let _ = unsafe { LocalFree(Some(HLOCAL(self.0))) };
		}
	}
}

/// The parent folder, `ProgramData\agent-desktop` on Windows' own drive, as agent-desktop finds it:
/// `ProgramData` read where it really is, then `agent-desktop` in it as named.
pub fn parent() -> Result<PathBuf, String> {
	let mut buffer = [0u16; 32_768];
	let length = unsafe { GetSystemWindowsDirectoryW(Some(&mut buffer)) } as usize;
	if length == 0 || length >= buffer.len() {
		return Err("Windows wouldn't say where it is installed.".into());
	}
	let windows = PathBuf::from(OsString::from_wide(&buffer[..length]));
	let drive = match windows.components().next() {
		Some(Component::Prefix(prefix)) => match prefix.kind() {
			Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => format!("{}:\\", letter as char),
			_ => return Err(format!("Windows is installed at {}, on no drive letter.", windows.display())),
		},
		_ => return Err(format!("Windows is installed at {}, on no drive letter.", windows.display())),
	};
	let program_data = std::fs::canonicalize(Path::new(&drive).join("ProgramData"))
		.map_err(|e| format!("Windows' ProgramData couldn't be read ({e})."))?;
	Ok(plain(&program_data).join("agent-desktop"))
}

/// A path without the `\\?\` Windows puts before one it resolved.
fn plain(path: &Path) -> PathBuf {
	let text = path.to_string_lossy();
	PathBuf::from(text.strip_prefix(r"\\?\").unwrap_or(&text).to_string())
}

/// Opens `path` itself, a link as the link, for reading what it is and its security.
fn open(path: &Path) -> std::io::Result<Owned> {
	let handle = unsafe {
		CreateFileW(
			&HSTRING::from(path.as_os_str()),
			(FILE_READ_ATTRIBUTES | READ_CONTROL).0,
			FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
			None,
			OPEN_EXISTING,
			FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
			None,
		)
	}
	.map_err(|e| std::io::Error::from_raw_os_error(e.code().0 & 0xFFFF))?;
	Ok(Owned(handle))
}

/// Whether what `handle` is open on is a folder, and not a link.
fn plain_folder(handle: &Owned) -> Result<bool, String> {
	let mut info = BY_HANDLE_FILE_INFORMATION::default();
	unsafe { GetFileInformationByHandle(handle.0, &mut info) }
		.map_err(|e| format!("Windows wouldn't say what a lock folder is ({e})."))?;
	Ok(info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY.0 != 0
		&& info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0)
}

/// Where what `handle` is open on really is.
fn final_path(handle: &Owned) -> Result<PathBuf, String> {
	let mut buffer = vec![0u16; 32_768];
	let length = unsafe { GetFinalPathNameByHandleW(handle.0, &mut buffer, FILE_NAME_NORMALIZED) } as usize;
	if length == 0 || length >= buffer.len() {
		return Err("Windows wouldn't say where a lock folder is.".into());
	}
	Ok(plain(Path::new(&OsString::from_wide(&buffer[..length]))))
}

fn same_path(a: &Path, b: &Path) -> bool {
	a.to_string_lossy().eq_ignore_ascii_case(&b.to_string_lossy())
}

/// Who something is for: its owner, and each trustee its DACL allows something, with the mask.
type Access = (String, Vec<(String, u32)>);

/// The owner and each allowing ACE (trustee, mask) of what `handle` is open on. An ACE of any kind
/// but the plain allowing and denying ones counts as allowing everyone everything, so a check
/// refuses it.
fn security(handle: &Owned) -> Result<Access, String> {
	let mut owner = PSID::default();
	let mut dacl: *mut ACL = std::ptr::null_mut();
	let mut descriptor = PSECURITY_DESCRIPTOR::default();
	let done = unsafe {
		GetSecurityInfo(
			handle.0,
			SE_FILE_OBJECT,
			OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
			Some(&mut owner),
			None,
			Some(&mut dacl),
			None,
			Some(&mut descriptor),
		)
	};
	let _descriptor = Local(descriptor.0);
	if done != ERROR_SUCCESS {
		return Err(format!("Windows wouldn't say who a lock folder is for ({}).", done.0));
	}
	let owner = sid_string(owner).ok_or("Windows named a lock folder's owner unreadably.")?;
	if dacl.is_null() {
		// A null DACL lets everyone do everything.
		return Ok((owner, vec![("S-1-1-0".into(), u32::MAX)]));
	}
	let mut aces = Vec::new();
	for index in 0..unsafe { (*dacl).AceCount } as u32 {
		let mut ace: *mut c_void = std::ptr::null_mut();
		unsafe { GetAce(dacl, index, &mut ace) }
			.map_err(|e| format!("Windows wouldn't read a lock folder's access ({e})."))?;
		let header = unsafe { &*(ace as *const ACE_HEADER) };
		match header.AceType {
			// ACCESS_ALLOWED_ACE_TYPE.
			0 => {
				let allowed = unsafe { &*(ace as *const ACCESS_ALLOWED_ACE) };
				let trustee = sid_string(PSID(&allowed.SidStart as *const u32 as *mut c_void))
					.ok_or("Windows named a trustee of a lock folder unreadably.")?;
				aces.push((trustee, allowed.Mask));
			}
			// ACCESS_DENIED_ACE_TYPE takes nothing away from what the checks need.
			1 => {}
			// Any other kind may allow something: it counts as allowing everyone everything.
			_ => aces.push(("S-1-1-0".into(), u32::MAX)),
		}
	}
	Ok((owner, aces))
}

/// The parent folder `parent`, when it is there and is setup's: a folder, not a link, where its name
/// says, SYSTEM's or the administrators', and letting no one else add to it or change it. None while
/// it isn't there; why not, with the fix, when it isn't setup's.
fn trusted(parent: &Path) -> Result<Option<PathBuf>, String> {
	let parent = parent.to_path_buf();
	let handle = match open(&parent) {
		Ok(handle) => handle,
		Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
		Err(error) => return Err(format!("{} couldn't be opened ({error}). {FIX}", parent.display())),
	};
	if !plain_folder(&handle)? || !same_path(&final_path(&handle)?, &parent) {
		return Err(format!(
			"{} is a link, or isn't a folder, which the helper never follows. {FIX}",
			parent.display()
		));
	}
	let (owner, aces) = security(&handle)?;
	if !TRUSTED.contains(&owner.as_str()) {
		return Err(format!("{} is {owner}'s, not the administrators'. {FIX}", parent.display()));
	}
	if let Some((trustee, _)) =
		aces.iter().find(|(trustee, mask)| !TRUSTED.contains(&trustee.as_str()) && mask & CHANGES != 0)
	{
		return Err(format!("{} lets {trustee} add to it or change it. {FIX}", parent.display()));
	}
	Ok(Some(parent))
}

/// Whether `name` is a SID as a local account's is: `S-1-5-21-` and its numbers.
fn account_sid(name: &str) -> bool {
	name.strip_prefix("S-1-5-21-")
		.is_some_and(|rest| rest.split('-').all(|part| !part.is_empty() && part.bytes().all(|c| c.is_ascii_digit())))
}

/// Removes what is at `path`, never following a link: a link goes as the link, a folder with
/// everything in it, each link in it as the link. Nothing there is done.
fn clear(path: &Path) -> Result<(), String> {
	let metadata = match std::fs::symlink_metadata(path) {
		Ok(metadata) => metadata,
		Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
		Err(error) => return Err(format!("{} couldn't be read ({error}).", path.display())),
	};
	// `is_symlink` is true of every name-surrogate reparse point: a symbolic link or a junction.
	let removed = if metadata.file_type().is_symlink() {
		// A link to a folder, a junction included, goes as RemoveDirectoryW removes it: the link.
		std::fs::remove_dir(path).or_else(|_| std::fs::remove_file(path))
	} else if metadata.is_dir() {
		std::fs::remove_dir_all(path)
	} else {
		std::fs::remove_file(path)
	};
	removed.map_err(|e| format!("{} couldn't be removed ({e}).", path.display()))
}

/// The restore privilege on or off, in the helper's token: on only while a folder is given to an
/// account (`make`).
fn restore_privilege(on: bool) -> Result<(), String> {
	let mut token = HANDLE::default();
	unsafe {
		OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &mut token)
			.map_err(|e| format!("The helper couldn't open its own token ({e})."))?;
		let token = Owned(token);
		let mut privileges = TOKEN_PRIVILEGES { PrivilegeCount: 1, Privileges: [LUID_AND_ATTRIBUTES::default()] };
		LookupPrivilegeValueW(None, w!("SeRestorePrivilege"), &mut privileges.Privileges[0].Luid)
			.map_err(|e| format!("Windows has no SeRestorePrivilege ({e})."))?;
		privileges.Privileges[0].Attributes = if on { SE_PRIVILEGE_ENABLED } else { TOKEN_PRIVILEGES_ATTRIBUTES(0) };
		AdjustTokenPrivileges(token.0, false, Some(&privileges), 0, None, None)
			.map_err(|e| format!("The helper couldn't change SeRestorePrivilege ({e})."))?;
		if on && GetLastError() == ERROR_NOT_ALL_ASSIGNED {
			return Err("The helper doesn't hold SeRestorePrivilege, which LocalSystem does.".into());
		}
	}
	Ok(())
}

/// Makes the folder `path` for the account `sid` alone: owned by it, with the DACL agent-desktop
/// gives its own, SYSTEM's, the administrators' and the account's, inheriting nothing.
fn create(path: &Path, sid: &str) -> Result<(), String> {
	let sddl = HSTRING::from(format!("O:{sid}D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;{sid})"));
	let mut descriptor = PSECURITY_DESCRIPTOR::default();
	unsafe { ConvertStringSecurityDescriptorToSecurityDescriptorW(&sddl, SDDL_REVISION_1, &mut descriptor, None) }
		.map_err(|e| format!("The helper couldn't describe {}'s lock folder ({e}).", sid))?;
	let _descriptor = Local(descriptor.0);
	let attributes = SECURITY_ATTRIBUTES {
		nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
		lpSecurityDescriptor: descriptor.0,
		bInheritHandle: false.into(),
	};
	let _one = MAKING.lock().unwrap_or_else(|e| e.into_inner());
	restore_privilege(true)?;
	let made = unsafe { CreateDirectoryW(&HSTRING::from(path.as_os_str()), Some(&attributes)) };
	let _ = restore_privilege(false);
	made.map_err(|e| format!("Windows wouldn't make {} ({e}).", path.display()))
}

/// Makes agent-desktop's lock folder for the launch account `sid` afresh, before its launch runs:
/// whatever is at its name goes first, as a link where it is one, so no lock an earlier account of
/// the same SID left is found. Nothing while the parent folder isn't there, which agent-desktop then
/// reports itself; why not, with the fix, when it can't be made as it must be.
pub fn make(sid: &str) -> Result<(), String> {
	make_in(&parent()?, sid)
}

fn make_in(parent: &Path, sid: &str) -> Result<(), String> {
	if !account_sid(sid) {
		return Err(format!("{sid} isn't an account's SID, so the helper made no lock folder for it."));
	}
	let Some(parent) = trusted(parent)? else {
		static SAID: Once = Once::new();
		SAID.call_once(|| {
			eprintln!(
				"agent-desktop's lock folders' parent isn't there, so launches can't use agent-desktop's actions. {FIX}"
			)
		});
		return Ok(());
	};
	let path = parent.join(sid);
	let failed = |why: String| {
		format!(
			"The helper couldn't make agent-desktop's lock folder {} for the launch: {why} Have an administrator remove it, then try again.",
			path.display()
		)
	};
	clear(&path).map_err(failed)?;
	create(&path, sid).map_err(failed)?;
	// What is there now is the folder just made: not a link, where its name says, and the account's.
	let handle = open(&path).map_err(|e| failed(format!("it couldn't be opened ({e}).")))?;
	if !plain_folder(&handle).map_err(failed)? || !same_path(&final_path(&handle).map_err(failed)?, &path) {
		return Err(failed("something replaced it as it was made.".into()));
	}
	let (owner, _) = security(&handle).map_err(failed)?;
	if !owner.eq_ignore_ascii_case(sid) {
		return Err(failed(format!("Windows made it {owner}'s.")));
	}
	Ok(())
}

/// Removes the lock folder of the launch account `sid`, whose launch has ended, and everything in
/// it, never following a link in it. Nothing while the parent folder isn't there.
pub fn remove(sid: &str) -> Result<(), String> {
	remove_in(&parent()?, sid)
}

fn remove_in(parent: &Path, sid: &str) -> Result<(), String> {
	if !account_sid(sid) {
		return Ok(());
	}
	let Some(parent) = trusted(parent)? else { return Ok(()) };
	clear(&parent.join(sid))
		.map_err(|why| format!("The helper couldn't remove the lock folder of {sid}, whose launch has ended: {why}"))
}

/// What Windows says of the account `sid`: its name; or, where no account has it any more, none.
/// An error when Windows wouldn't say.
fn account_name(sid: &str) -> Result<Option<String>, ()> {
	let mut psid = PSID::default();
	unsafe { ConvertStringSidToSidW(&HSTRING::from(sid), &mut psid) }.map_err(|_| ())?;
	let _psid = Local(psid.0);
	let mut name = [0u16; 256];
	let mut domain = [0u16; 256];
	let (mut name_length, mut domain_length) = (name.len() as u32, domain.len() as u32);
	let mut kind = SID_NAME_USE::default();
	let found = unsafe {
		LookupAccountSidW(
			PCWSTR::null(),
			psid,
			Some(PWSTR(name.as_mut_ptr())),
			&mut name_length,
			Some(PWSTR(domain.as_mut_ptr())),
			&mut domain_length,
			&mut kind,
		)
	};
	match found {
		Ok(()) => Ok(Some(String::from_utf16_lossy(&name[..name_length as usize]))),
		Err(_) if unsafe { GetLastError() } == ERROR_NONE_MAPPED => Ok(None),
		Err(_) => Err(()),
	}
}

/// Whether the account `sid` is no launch's that may still run: gone, or a launch account (one of
/// BUILTIN\Agent Users). An account that is anyone else's, or one Windows won't say of, keeps its
/// folder.
fn launch_or_gone(sid: &str) -> bool {
	match account_name(sid) {
		Ok(None) => true,
		Ok(Some(account)) => agent_user(&account),
		Err(()) => false,
	}
}

/// Whether the local account named `account` is one of BUILTIN\Agent Users.
fn agent_user(account: &str) -> bool {
	let Ok(Some(group)) = account_name(AGENT_USERS) else { return false };
	let mut buffer: *mut u8 = std::ptr::null_mut();
	let (mut read, mut total) = (0u32, 0u32);
	let status = unsafe {
		NetUserGetLocalGroups(
			PCWSTR::null(),
			&HSTRING::from(account),
			0,
			LG_INCLUDE_INDIRECT,
			&mut buffer,
			MAX_PREFERRED_LENGTH,
			&mut read,
			&mut total,
		)
	};
	if status != 0 || buffer.is_null() {
		return false;
	}
	let groups = unsafe { std::slice::from_raw_parts(buffer as *const LOCALGROUP_USERS_INFO_0, read as usize) };
	let member =
		groups.iter().any(|g| unsafe { g.lgrui0_name.to_string() }.is_ok_and(|n| n.eq_ignore_ascii_case(&group)));
	let _ = unsafe { NetApiBufferFree(Some(buffer as *const c_void)) };
	member
}

/// Removes the lock folder of every launch account but those `live` names (by SID), and of every
/// account that is gone: what a helper that died, or ran before this one, left. Answers the SIDs
/// whose folders went. Nothing while the parent folder isn't there.
pub fn sweep(live: &[String]) -> Result<Vec<String>, String> {
	sweep_in(&parent()?, live, launch_or_gone)
}

/// `sweep` in `parent`, `ended` saying of a SID whether its account is gone or a launch's.
fn sweep_in(parent: &Path, live: &[String], ended: impl Fn(&str) -> bool) -> Result<Vec<String>, String> {
	let Some(parent) = trusted(parent)? else { return Ok(Vec::new()) };
	let entries = std::fs::read_dir(&parent).map_err(|e| format!("{} couldn't be listed ({e}).", parent.display()))?;
	let mut removed = Vec::new();
	let mut failed = Vec::new();
	for entry in entries.flatten() {
		let name = entry.file_name().to_string_lossy().to_string();
		if !account_sid(&name) || live.iter().any(|sid| sid.eq_ignore_ascii_case(&name)) || !ended(&name) {
			continue;
		}
		match clear(&parent.join(&name)) {
			Ok(()) => removed.push(name),
			Err(error) => failed.push(error),
		}
	}
	if failed.is_empty() {
		Ok(removed)
	} else {
		Err(format!("The helper couldn't remove every ended launch's lock folder: {}", failed.join("; ")))
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::process::Command;

	/// A scratch folder under the system's temporary folder, removed when it goes.
	struct Scratch(PathBuf);
	impl Scratch {
		fn new(name: &str) -> Scratch {
			let path = std::env::temp_dir().join(format!("chopin-agent-locks-{name}-{}", std::process::id()));
			let _ = std::fs::remove_dir_all(&path);
			std::fs::create_dir_all(&path).unwrap();
			Scratch(plain(&std::fs::canonicalize(&path).unwrap()))
		}
	}
	impl Drop for Scratch {
		fn drop(&mut self) {
			let _ = std::fs::remove_dir_all(&self.0);
		}
	}

	fn run(program: &str, words: &[&str]) {
		let out = Command::new(program).args(words).output().unwrap();
		assert!(out.status.success(), "{program} {words:?}: {}", String::from_utf8_lossy(&out.stderr));
	}

	fn junction(link: &Path, target: &Path) {
		run("cmd.exe", &["/c", "mklink", "/J", &link.to_string_lossy(), &target.to_string_lossy()]);
	}

	/// Makes `folder` as setup makes the parent: the administrators', SYSTEM's and theirs alone, read by
	/// everyone, inheriting nothing; with `more` (icacls words) granted on top.
	fn as_setup_makes_it(folder: &Path, more: &[&str]) {
		let at = folder.to_string_lossy().to_string();
		run("icacls.exe", &[&at, "/setowner", "*S-1-5-32-544", "/q"]);
		let mut words = vec![
			at.as_str(),
			"/inheritance:r",
			"/grant:r",
			"*S-1-5-18:(OI)(CI)F",
			"*S-1-5-32-544:(OI)(CI)F",
			"*S-1-5-32-545:(RX)",
			"/q",
		];
		words.extend_from_slice(more);
		run("icacls.exe", &words);
	}

	/// This process's user's SID, an account's, which the tests give folders to.
	fn me() -> String {
		let out = Command::new("whoami.exe").args(["/user", "/fo", "csv", "/nh"]).output().unwrap();
		let text = String::from_utf8_lossy(&out.stdout).to_string();
		text.trim().rsplit(',').next().unwrap().trim_matches('"').to_string()
	}

	#[test]
	fn removing_a_folder_never_follows_a_link_at_it_or_in_it() {
		let scratch = Scratch::new("clear");
		let outside = scratch.0.join("outside");
		std::fs::create_dir(&outside).unwrap();
		std::fs::write(outside.join("keep.txt"), "keep").unwrap();
		// A junction where the folder is expected goes as the junction.
		let at = scratch.0.join("S-1-5-21-1-2-3-1001");
		junction(&at, &outside);
		clear(&at).unwrap();
		assert!(std::fs::symlink_metadata(&at).is_err());
		// A folder with a junction inside it goes, the junction as the junction.
		std::fs::create_dir(&at).unwrap();
		std::fs::write(at.join("interaction.lock"), "").unwrap();
		junction(&at.join("escape"), &outside);
		clear(&at).unwrap();
		assert!(std::fs::symlink_metadata(&at).is_err());
		assert_eq!(std::fs::read_to_string(outside.join("keep.txt")).unwrap(), "keep");
		// Nothing there is done.
		clear(&at).unwrap();
	}

	#[test]
	fn the_parent_is_trusted_only_as_setup_makes_it() {
		let scratch = Scratch::new("parent");
		let parent = scratch.0.join("agent-desktop");
		// Not there: nothing to make, and no error.
		assert_eq!(trusted(&parent), Ok(None));
		std::fs::create_dir(&parent).unwrap();
		as_setup_makes_it(&parent, &[]);
		assert_eq!(trusted(&parent), Ok(Some(parent.clone())));
		// One that lets every account add a folder to it is refused, saying how to fix it.
		run("icacls.exe", &[&parent.to_string_lossy(), "/grant", "*S-1-5-32-545:(AD)", "/q"]);
		let refused = trusted(&parent).unwrap_err();
		assert!(refused.contains("S-1-5-32-545") && refused.contains("chopin windows setup"), "{refused}");
		// So is a junction in its place, however its target is made.
		let target = scratch.0.join("target");
		std::fs::create_dir(&target).unwrap();
		as_setup_makes_it(&target, &[]);
		run("cmd.exe", &["/c", "rmdir", "/s", "/q", &parent.to_string_lossy()]);
		junction(&parent, &target);
		assert!(trusted(&parent).unwrap_err().contains("is a link"));
	}

	#[test]
	fn an_accounts_lock_folder_is_made_afresh_its_alone_whatever_was_at_its_name() {
		let scratch = Scratch::new("make");
		let parent = scratch.0.join("agent-desktop");
		std::fs::create_dir(&parent).unwrap();
		as_setup_makes_it(&parent, &[]);
		let sid = me();
		let outside = scratch.0.join("outside");
		std::fs::create_dir(&outside).unwrap();
		std::fs::write(outside.join("keep.txt"), "keep").unwrap();
		// An earlier account's junction at its name goes as the junction; what it led to stays.
		junction(&parent.join(&sid), &outside);
		make_in(&parent, &sid).unwrap();
		let handle = open(&parent.join(&sid)).unwrap();
		assert!(plain_folder(&handle).unwrap());
		let (owner, aces) = security(&handle).unwrap();
		assert_eq!(owner, sid);
		let mut trustees: Vec<String> = aces.iter().map(|(trustee, _)| trustee.clone()).collect();
		trustees.sort();
		let mut want = vec!["S-1-5-18".to_string(), "S-1-5-32-544".to_string(), sid.clone()];
		want.sort();
		assert_eq!(trustees, want);
		assert_eq!(std::fs::read_to_string(outside.join("keep.txt")).unwrap(), "keep");
		// A folder already there, with an earlier lock in it, is made afresh.
		std::fs::write(parent.join(&sid).join("interaction.lock"), "old").unwrap();
		make_in(&parent, &sid).unwrap();
		assert!(std::fs::read_dir(parent.join(&sid)).unwrap().next().is_none());
		// Removing it removes it; a SID that isn't an account's is never made or removed.
		remove_in(&parent, &sid).unwrap();
		assert!(std::fs::symlink_metadata(parent.join(&sid)).is_err());
		assert!(make_in(&parent, "S-1-5-18").is_err());
		assert_eq!(remove_in(&parent, "..\\outside"), Ok(()));
		assert!(outside.join("keep.txt").exists());
		// With no parent, nothing is made or removed.
		let missing = scratch.0.join("missing");
		assert_eq!(make_in(&missing, &sid), Ok(()));
		assert!(std::fs::symlink_metadata(&missing).is_err());
	}

	#[test]
	fn the_sweep_removes_the_folders_of_ended_launch_accounts_and_keeps_live_ones_and_everyone_elses() {
		let scratch = Scratch::new("sweep");
		let parent = scratch.0.join("agent-desktop");
		std::fs::create_dir(&parent).unwrap();
		as_setup_makes_it(&parent, &[]);
		for name in ["S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-1002", "S-1-5-21-1-2-3-1003", "notes"] {
			std::fs::create_dir(parent.join(name)).unwrap();
		}
		// 1001 is live; 1002's account ended; 1003 is a person's.
		let removed = sweep_in(&parent, &["s-1-5-21-1-2-3-1001".to_string()], |sid| {
			sid.ends_with("-1002") || sid.ends_with("-1001")
		})
		.unwrap();
		assert_eq!(removed, ["S-1-5-21-1-2-3-1002"]);
		let mut left: Vec<String> = std::fs::read_dir(&parent)
			.unwrap()
			.flatten()
			.map(|e| e.file_name().to_string_lossy().to_string())
			.collect();
		left.sort();
		assert_eq!(left, ["S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-1003", "notes"]);
	}
}
