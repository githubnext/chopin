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
use std::sync::Once;

use windows::core::{w, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
	CloseHandle, GetLastError, LocalFree, ERROR_NONE_MAPPED, ERROR_NOT_ALL_ASSIGNED, ERROR_SUCCESS, HANDLE, HLOCAL,
};
use windows::Win32::NetworkManagement::NetManagement::{
	NetApiBufferFree, NetLocalGroupGetMembers, LOCALGROUP_MEMBERS_INFO_0, MAX_PREFERRED_LENGTH,
};
use windows::Win32::Security::Authorization::{
	ConvertStringSecurityDescriptorToSecurityDescriptorW, ConvertStringSidToSidW, GetSecurityInfo, SDDL_REVISION_1,
	SE_FILE_OBJECT,
};
use windows::Win32::Security::{
	AclSizeInformation, AdjustTokenPrivileges, GetAce, GetAclInformation, ImpersonateSelf, IsValidAcl,
	LookupAccountSidW, LookupPrivilegeValueW, RevertToSelf, SecurityImpersonation, ACCESS_ALLOWED_ACE, ACE_HEADER, ACL,
	ACL_SIZE_INFORMATION, DACL_SECURITY_INFORMATION, LUID_AND_ATTRIBUTES, OWNER_SECURITY_INFORMATION,
	PSECURITY_DESCRIPTOR, PSID, SECURITY_ATTRIBUTES, SECURITY_MAX_SID_SIZE, SE_PRIVILEGE_ENABLED, SID_NAME_USE,
	TOKEN_ADJUST_PRIVILEGES, TOKEN_PRIVILEGES, TOKEN_QUERY,
};
use windows::Win32::Storage::FileSystem::{
	CreateDirectoryW, CreateFileW, GetFileInformationByHandle, GetFinalPathNameByHandleW, BY_HANDLE_FILE_INFORMATION,
	FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
	FILE_NAME_NORMALIZED, FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
	READ_CONTROL,
};
use windows::Win32::System::SystemInformation::{ComputerNameNetBIOS, GetComputerNameExW, GetSystemWindowsDirectoryW};
use windows::Win32::System::Threading::{GetCurrentThread, OpenThreadToken};

use super::sid::{sid_string, AGENT_USERS};

/// SYSTEM and the administrators: the only ones the parent folder may let add to it or change it.
const TRUSTED: [&str; 2] = ["S-1-5-18", "S-1-5-32-544"];

/// What lets a trustee add to, remove from or change a folder: `FILE_ADD_FILE`,
/// `FILE_ADD_SUBDIRECTORY`, `FILE_WRITE_EA`, `FILE_DELETE_CHILD`, `FILE_WRITE_ATTRIBUTES`, `DELETE`,
/// `WRITE_DAC`, `WRITE_OWNER`, `GENERIC_ALL` and `GENERIC_WRITE`.
const CHANGES: u32 = 0x2 | 0x4 | 0x10 | 0x40 | 0x100 | 0x1_0000 | 0x4_0000 | 0x8_0000 | 0x1000_0000 | 0x4000_0000;

/// What to tell an administrator when the parent folder can't be trusted.
const FIX: &str = "Run `chopin windows setup --for <the local user chopin runs as>` as an administrator to make it so.";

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

const _: () = {
	assert!(std::mem::size_of::<ACL>() == crate::agent_locks::ACL_HEADER_SIZE);
	assert!(std::mem::align_of::<u32>() == crate::agent_locks::ACL_ALIGN);
	assert!(std::mem::size_of::<ACE_HEADER>() == crate::agent_locks::ACE_HEADER_SIZE);
	assert!(std::mem::align_of::<ACE_HEADER>() == crate::agent_locks::ACE_HEADER_ALIGN);
	assert!(std::mem::size_of::<ACCESS_ALLOWED_ACE>() == crate::agent_locks::ACCESS_ALLOWED_ACE_MIN_SIZE);
	assert!(std::mem::align_of::<ACCESS_ALLOWED_ACE>() == crate::agent_locks::ACCESS_ALLOWED_ACE_ALIGN);
	assert!(std::mem::offset_of!(ACCESS_ALLOWED_ACE, SidStart) == crate::agent_locks::ACCESS_ALLOWED_SID_OFFSET);
	assert!(SECURITY_MAX_SID_SIZE as usize == crate::agent_locks::MAX_SID_SIZE);
};

/// Who something is for: its owner, and each trustee its DACL allows something, with the mask.
type Access = (String, Vec<(String, u32)>);

/// Decodes one ACE pointer returned by `GetAce` against the enclosing `dacl` byte slice, without
/// dereferencing `ace` directly. Returns `Ok(None)` for `ACCESS_DENIED_ACE` entries and maps any
/// unrecognized ACE type to Everyone full access so callers fail closed.
fn decode_ace_entry(dacl: &[u8], dacl_start: usize, ace: *const c_void) -> Result<Option<(String, u32)>, String> {
	if ace.is_null() {
		return Err("Windows returned an empty access entry for a lock folder.".into());
	}
	match crate::agent_locks::decode_ace_at(dacl, dacl_start, ace.addr())? {
		crate::agent_locks::DecodedAce::Allowed { mask, sid } => {
			let mut aligned = [0u32; crate::agent_locks::MAX_SID_SIZE / 4];
			for (slot, chunk) in aligned.iter_mut().zip(sid.chunks_exact(4)) {
				*slot = u32::from_ne_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
			}
			let trustee = sid_string(PSID(aligned.as_mut_ptr().cast::<c_void>()))
				.ok_or("Windows named a trustee of a lock folder unreadably.")?;
			Ok(Some((trustee, mask)))
		}
		crate::agent_locks::DecodedAce::Denied => Ok(None),
		crate::agent_locks::DecodedAce::Other => Ok(Some(("S-1-1-0".into(), u32::MAX))),
	}
}

/// Reads each allowing ACE `(trustee SID, mask)` from a non-null Windows DACL.
///
/// # Safety
/// If `dacl` is non-null and DWORD-aligned (`align_of::<u32>()`), it must point to a readable
/// Windows `ACL` header of at least `size_of::<ACL>()` bytes whose initialized in-use portion
/// (`ACL_SIZE_INFORMATION.AclBytesInUse`, up to `(*dacl).AclSize`) is readable for the duration of
/// this call. Any trailing `AclBytesFree` capacity past `AclBytesInUse` need not be initialized.
unsafe fn dacl_aces(dacl: *const ACL) -> Result<Vec<(String, u32)>, String> {
	if dacl.is_null() {
		return Err("Windows returned an empty access list for a lock folder.".into());
	}
	let dacl_start = dacl.addr();
	if dacl_start % crate::agent_locks::ACL_ALIGN != 0 {
		return Err("Windows returned a misaligned access list for a lock folder.".into());
	}
	if !IsValidAcl(dacl).as_bool() {
		return Err("Windows returned an invalid access list for a lock folder.".into());
	}
	let mut size_info = ACL_SIZE_INFORMATION::default();
	GetAclInformation(
		dacl,
		(&mut size_info as *mut ACL_SIZE_INFORMATION).cast::<c_void>(),
		std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
		AclSizeInformation,
	)
	.map_err(|e| format!("Windows wouldn't measure a lock folder's access list ({e})."))?;
	let header = &*dacl;
	let ace_count = u32::from(header.AceCount);
	let in_use = crate::agent_locks::dacl_in_use_len(
		dacl_start,
		usize::from(header.AclSize),
		size_info.AclBytesInUse as usize,
		ace_count,
		size_info.AceCount,
	)?;
	let dacl_bytes = std::slice::from_raw_parts(dacl.cast::<u8>(), in_use);
	let mut aces = Vec::new();
	for index in 0..ace_count {
		let mut ace: *mut c_void = std::ptr::null_mut();
		GetAce(dacl, index, &mut ace).map_err(|e| format!("Windows wouldn't read a lock folder's access ({e})."))?;
		if ace.is_null() {
			return Err("Windows returned an empty access entry for a lock folder.".into());
		}
		if let Some(entry) = decode_ace_entry(dacl_bytes, dacl_start, ace)? {
			aces.push(entry);
		}
	}
	Ok(aces)
}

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
	if owner.is_invalid() {
		return Err("Windows named a lock folder's owner unreadably.".into());
	}
	let owner = sid_string(owner).ok_or("Windows named a lock folder's owner unreadably.")?;
	if dacl.is_null() {
		// A null DACL lets everyone do everything.
		return Ok((owner, vec![("S-1-1-0".into(), u32::MAX)]));
	}
	let aces = unsafe { dacl_aces(dacl) }?;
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

/// Ends the thread's impersonation of the helper itself when it goes. A thread that can't stop
/// impersonating would go on acting with the restore privilege on, so the helper stops instead, and
/// the service manager starts it again.
struct Reverting;
impl Drop for Reverting {
	fn drop(&mut self) {
		if unsafe { RevertToSelf() }.is_err() {
			eprintln!("The helper couldn't stop acting with the restore privilege, so it stops.");
			std::process::abort();
		}
	}
}

/// Runs `work` on this thread with the restore privilege on, which giving a folder to another
/// account needs: in a copy of the helper's token that this thread alone acts with, dropped when
/// `work` returns, so no other thread ever has it and the helper's own token never changes.
fn with_restore_privilege<T>(work: impl FnOnce() -> T) -> Result<T, String> {
	unsafe { ImpersonateSelf(SecurityImpersonation) }
		.map_err(|e| format!("The helper couldn't act for itself on one thread ({e})."))?;
	let _reverting = Reverting;
	let mut token = HANDLE::default();
	unsafe {
		OpenThreadToken(GetCurrentThread(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, true, &mut token)
			.map_err(|e| format!("The helper couldn't open its thread's token ({e})."))?;
		let token = Owned(token);
		let mut privileges = TOKEN_PRIVILEGES { PrivilegeCount: 1, Privileges: [LUID_AND_ATTRIBUTES::default()] };
		LookupPrivilegeValueW(None, w!("SeRestorePrivilege"), &mut privileges.Privileges[0].Luid)
			.map_err(|e| format!("Windows has no SeRestorePrivilege ({e})."))?;
		privileges.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
		AdjustTokenPrivileges(token.0, false, Some(&privileges), 0, None, None)
			.map_err(|e| format!("The helper couldn't turn on SeRestorePrivilege ({e})."))?;
		if GetLastError() == ERROR_NOT_ALL_ASSIGNED {
			return Err("The helper doesn't hold SeRestorePrivilege, which LocalSystem does.".into());
		}
	}
	Ok(work())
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
	let made =
		with_restore_privilege(|| unsafe { CreateDirectoryW(&HSTRING::from(path.as_os_str()), Some(&attributes)) })?;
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

/// The SID of this machine's own accounts' domain, which every local account's SID starts with:
/// `S-1-5-21-` and three numbers. A launch account is one of them.
fn machine_domain() -> Option<String> {
	let mut size = 0u32;
	let computer = unsafe {
		let _ = GetComputerNameExW(ComputerNameNetBIOS, None, &mut size);
		let mut name = vec![0u16; size.max(1) as usize];
		GetComputerNameExW(ComputerNameNetBIOS, Some(PWSTR(name.as_mut_ptr())), &mut size).ok()?;
		String::from_utf16_lossy(&name[..size as usize])
	};
	let domain = super::groups::sid_of(&computer)?;
	(domain.starts_with("S-1-5-21-") && domain.split('-').count() == 7).then_some(domain)
}

/// The SIDs of BUILTIN\Agent Users' members, which every account Windows makes for a launch is;
/// none when Windows won't list them all.
fn agent_users() -> Option<Vec<String>> {
	let group = account_name(AGENT_USERS).ok()??;
	let mut buffer: *mut u8 = std::ptr::null_mut();
	let (mut read, mut total) = (0u32, 0u32);
	let status = unsafe {
		NetLocalGroupGetMembers(
			PCWSTR::null(),
			&HSTRING::from(group),
			0,
			&mut buffer,
			MAX_PREFERRED_LENGTH,
			&mut read,
			&mut total,
			None,
		)
	};
	if status != 0 || buffer.is_null() {
		return None;
	}
	let members = unsafe { std::slice::from_raw_parts(buffer as *const LOCALGROUP_MEMBERS_INFO_0, read as usize) };
	let sids: Vec<String> = members.iter().filter_map(|m| sid_string(m.lgrmi0_sid)).collect();
	let _ = unsafe { NetApiBufferFree(Some(buffer as *const c_void)) };
	(read == total && sids.len() == read as usize).then_some(sids)
}

/// Removes the lock folder of every launch account but those `live` names (by SID), and of every
/// account that is gone: what a helper that died, or ran before this one, left. Answers the SIDs
/// whose folders went. Nothing while the parent folder isn't there.
pub fn sweep(live: &[String]) -> Result<Vec<String>, String> {
	// Only this machine's own accounts, by their exact SIDs: one of BUILTIN\Agent Users, or one
	// Windows says no account has any more. For this machine's own domain, Windows answers from its own
	// account database, never asking another machine. Any other SID, or one Windows won't say of, stays.
	let Some(domain) = machine_domain() else { return Ok(Vec::new()) };
	let launches = agent_users();
	sweep_in(&parent()?, live, &domain, |sid| {
		launches.as_ref().is_some_and(|members| members.iter().any(|m| m.eq_ignore_ascii_case(sid)))
			|| matches!(account_name(sid), Ok(None))
	})
}

/// `sweep` in `parent`, for the accounts of the machine domain `domain`, `ended` saying of a SID
/// whether its account is a launch's or gone.
fn sweep_in(parent: &Path, live: &[String], domain: &str, ended: impl Fn(&str) -> bool) -> Result<Vec<String>, String> {
	let Some(parent) = trusted(parent)? else { return Ok(Vec::new()) };
	let entries = std::fs::read_dir(&parent).map_err(|e| format!("{} couldn't be listed ({e}).", parent.display()))?;
	let mut removed = Vec::new();
	let mut failed = Vec::new();
	for entry in entries.flatten() {
		let name = entry.file_name().to_string_lossy().to_string();
		let local = name
			.strip_prefix(domain)
			.and_then(|rest| rest.strip_prefix('-'))
			.is_some_and(|rid| !rid.is_empty() && rid.bytes().all(|c| c.is_ascii_digit()));
		if !local || live.iter().any(|sid| sid.eq_ignore_ascii_case(&name)) || !ended(&name) {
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

	/// Makes `folder` as setup makes the parent: the Administrators', SYSTEM's and theirs alone, read by
	/// everyone, inheriting nothing.
	fn as_setup_makes_it(folder: &Path) {
		let at = folder.to_string_lossy().replace('\'', "''");
		// Windows' own PowerShell, with its own modules: a PSModulePath a newer PowerShell (a CI step's
		// shell) left would keep it from loading Microsoft.PowerShell.Security.
		let out = Command::new("powershell.exe")
			.env_remove("PSModulePath")
			.args([
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				&format!(
					"$a = Get-Acl -LiteralPath '{at}'; $a.SetSecurityDescriptorSddlForm('O:BAG:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1200a9;;;BU)'); Set-Acl -LiteralPath '{at}' -AclObject $a"
				),
			])
			.output()
			.unwrap();
		assert!(out.status.success(), "Set-Acl {at}: {}", String::from_utf8_lossy(&out.stderr));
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
		as_setup_makes_it(&parent);
		assert_eq!(trusted(&parent), Ok(Some(parent.clone())));
		// One that lets every account add a folder to it is refused, saying how to fix it.
		run("icacls.exe", &[&parent.to_string_lossy(), "/grant", "*S-1-5-32-545:(AD)", "/q"]);
		let refused = trusted(&parent).unwrap_err();
		assert!(refused.contains("S-1-5-32-545") && refused.contains("chopin windows setup"), "{refused}");
		// So is a junction in its place, however its target is made.
		let target = scratch.0.join("target");
		std::fs::create_dir(&target).unwrap();
		as_setup_makes_it(&target);
		run("cmd.exe", &["/c", "rmdir", "/s", "/q", &parent.to_string_lossy()]);
		junction(&parent, &target);
		assert!(trusted(&parent).unwrap_err().contains("is a link"));
	}

	#[test]
	fn an_accounts_lock_folder_is_made_afresh_its_alone_whatever_was_at_its_name() {
		let scratch = Scratch::new("make");
		let parent = scratch.0.join("agent-desktop");
		std::fs::create_dir(&parent).unwrap();
		as_setup_makes_it(&parent);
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
	fn dacl_aces_reads_real_windows_dacls_and_handles_empty_deny_and_unknown_aces() {
		use windows::Win32::Security::GetSecurityDescriptorDacl;

		let from_sddl = |sddl: &str| -> Vec<(String, u32)> {
			let mut descriptor = PSECURITY_DESCRIPTOR::default();
			unsafe {
				ConvertStringSecurityDescriptorToSecurityDescriptorW(
					&HSTRING::from(sddl),
					SDDL_REVISION_1,
					&mut descriptor,
					None,
				)
			}
			.unwrap();
			let _descriptor = Local(descriptor.0);
			let mut present = windows::core::BOOL(0);
			let mut defaulted = windows::core::BOOL(0);
			let mut dacl: *mut ACL = std::ptr::null_mut();
			unsafe { GetSecurityDescriptorDacl(descriptor, &mut present, &mut dacl, &mut defaulted) }.unwrap();
			assert!(present.as_bool());
			assert!(!dacl.is_null());
			unsafe { dacl_aces(dacl) }.unwrap()
		};

		// Multi-subauthority SID extends well past SidStart; deny ACE is skipped.
		let aces = from_sddl("D:P(A;;FA;;;SY)(A;;0x1200a9;;;S-1-5-21-1-2-3-1001)(D;;FA;;;WD)");
		assert_eq!(aces, vec![("S-1-5-18".into(), 0x001f_01ff), ("S-1-5-21-1-2-3-1001".into(), 0x0012_00a9)]);

		// Empty DACL (AceCount == 0) produces no entries.
		assert_eq!(from_sddl("D:P"), Vec::<(String, u32)>::new());

		// Object allow ACE (AceType == 5) fails closed as Everyone full access.
		let object_aces = from_sddl("D:P(OA;;FA;bf967a86-0de6-11d0-a285-00aa003049e2;;BA)");
		assert_eq!(object_aces, vec![("S-1-1-0".into(), u32::MAX)]);
	}

	#[test]
	fn decode_ace_entry_and_dacl_aces_reject_null_malformed_and_truncated_entries_and_preserve_full_sids() {
		fn sid_bytes(authority: u8, subs: &[u32]) -> Vec<u8> {
			let mut out = vec![1u8, subs.len() as u8, 0, 0, 0, 0, 0, authority];
			for &sub in subs {
				out.extend_from_slice(&sub.to_le_bytes());
			}
			out
		}

		fn build_aligned_dacl(ace_count: u16, body: &[u8]) -> Vec<u32> {
			assert_eq!(body.len() % 4, 0);
			let acl_size = 8 + body.len();
			let mut bytes = Vec::with_capacity(acl_size);
			bytes.push(2); // ACL_REVISION
			bytes.push(0);
			bytes.extend_from_slice(&(acl_size as u16).to_le_bytes());
			bytes.extend_from_slice(&ace_count.to_le_bytes());
			bytes.extend_from_slice(&0u16.to_le_bytes());
			bytes.extend_from_slice(body);
			bytes.chunks_exact(4).map(|c| u32::from_ne_bytes([c[0], c[1], c[2], c[3]])).collect()
		}

		// Null, 1-byte-aligned, and 2-byte-only-aligned (non-DWORD) DACL pointers are rejected.
		assert!(unsafe { dacl_aces(std::ptr::null()) }.is_err());
		let empty = build_aligned_dacl(0, &[]);
		assert_eq!(unsafe { dacl_aces(empty.as_ptr().cast::<ACL>()) }, Ok(Vec::new()));
		let misaligned_1 = unsafe { empty.as_ptr().cast::<u8>().add(1) }.cast::<ACL>();
		assert!(unsafe { dacl_aces(misaligned_1) }.is_err());
		let misaligned_2 = unsafe { empty.as_ptr().cast::<u8>().add(2) }.cast::<ACL>();
		assert_eq!(misaligned_2.addr() % 4, 2);
		assert!(unsafe { dacl_aces(misaligned_2) }.is_err());

		// Sparse ACL with unused trailing capacity (AclSize = 128, AclBytesFree > 0): the tail
		// remains uninitialized, and dacl_aces slices only AclBytesInUse.
		{
			use windows::Win32::Security::{AddAccessAllowedAce, InitializeAcl, ACL_REVISION};
			let mut raw = [std::mem::MaybeUninit::<u32>::uninit(); 32];
			let capacity = raw.len() * std::mem::size_of::<u32>();
			let sparse_dacl = raw.as_mut_ptr().cast::<ACL>();
			unsafe { InitializeAcl(sparse_dacl, capacity as u32, ACL_REVISION) }.unwrap();
			let mut sys_sid = PSID::default();
			unsafe { ConvertStringSidToSidW(&HSTRING::from("S-1-5-18"), &mut sys_sid) }.unwrap();
			let _sys_sid = Local(sys_sid.0);
			unsafe { AddAccessAllowedAce(sparse_dacl, ACL_REVISION, 0x001f_01ff, sys_sid) }.unwrap();
			let mut info = ACL_SIZE_INFORMATION::default();
			unsafe {
				GetAclInformation(
					sparse_dacl,
					(&mut info as *mut ACL_SIZE_INFORMATION).cast::<c_void>(),
					std::mem::size_of::<ACL_SIZE_INFORMATION>() as u32,
					AclSizeInformation,
				)
			}
			.unwrap();
			assert!(info.AclBytesFree > 0);
			assert!((info.AclBytesInUse as usize) < capacity);
			assert_eq!(unsafe { dacl_aces(sparse_dacl) }, Ok(vec![("S-1-5-18".into(), 0x001f_01ff)]));
		}

		// Truncated AclSize (< 8) is rejected.
		let mut truncated_acl = [0u32; 4];
		truncated_acl[0] = u32::from_le_bytes([2, 0, 4, 0]);
		assert!(unsafe { dacl_aces(truncated_acl.as_ptr().cast::<ACL>()) }.is_err());

		// Truncated ACCESS_ALLOWED_ACE (AceSize = 12) with valid S-1-5-18 bytes right behind it
		// must be rejected by both dacl_aces and decode_ace_entry.
		let system_sid = sid_bytes(5, &[18]);
		let mut truncated_ace = vec![0u8, 0, 12, 0];
		truncated_ace.extend_from_slice(&0x001f_01ffu32.to_le_bytes());
		truncated_ace.extend_from_slice(&system_sid);
		let bad_dacl = build_aligned_dacl(1, &truncated_ace);
		let bad_bytes = unsafe { std::slice::from_raw_parts(bad_dacl.as_ptr().cast::<u8>(), 8 + truncated_ace.len()) };
		let bad_start = bad_bytes.as_ptr().addr();
		assert!(unsafe { dacl_aces(bad_dacl.as_ptr().cast::<ACL>()) }.is_err());
		assert!(decode_ace_entry(bad_bytes, bad_start, std::ptr::null()).is_err());
		assert!(decode_ace_entry(bad_bytes, bad_start, unsafe { bad_bytes.as_ptr().add(8) }.cast()).is_err());
		assert!(decode_ace_entry(bad_bytes, bad_start, bad_bytes.as_ptr().cast()).is_err());
		assert!(decode_ace_entry(bad_bytes, bad_start, unsafe { bad_bytes.as_ptr().add(9) }.cast()).is_err());

		// Truncated SID inside ACCESS_ALLOWED_ACE (AceSize = 16, SubAuthorityCount = 5) is rejected.
		let local_sid = sid_bytes(5, &[21, 1, 2, 3, 1001]);
		let mut truncated_sid_ace = vec![0u8, 0, 16, 0];
		truncated_sid_ace.extend_from_slice(&0x0012_00a9u32.to_le_bytes());
		truncated_sid_ace.extend_from_slice(&local_sid);
		let bad_sid_dacl = build_aligned_dacl(1, &truncated_sid_ace);
		let bad_sid_bytes =
			unsafe { std::slice::from_raw_parts(bad_sid_dacl.as_ptr().cast::<u8>(), 8 + truncated_sid_ace.len()) };
		assert!(decode_ace_entry(
			bad_sid_bytes,
			bad_sid_bytes.as_ptr().addr(),
			unsafe { bad_sid_bytes.as_ptr().add(8) }.cast()
		)
		.is_err());

		// Valid multi-subauthority SID (28 bytes) and max-length 15-subauthority SID (68 bytes)
		// decode whole via ConvertSidToStringSidW without truncation at SidStart.
		for (subs, expected) in [
			(vec![21u32, 1, 2, 3, 1001], "S-1-5-21-1-2-3-1001"),
			((1u32..=15).collect(), "S-1-5-1-2-3-4-5-6-7-8-9-10-11-12-13-14-15"),
		] {
			let sid = sid_bytes(5, &subs);
			let ace_size = (8 + sid.len()) as u16;
			let mut ace = vec![0u8, 0, ace_size as u8, (ace_size >> 8) as u8];
			ace.extend_from_slice(&0x001f_01ffu32.to_le_bytes());
			ace.extend_from_slice(&sid);
			let dacl = build_aligned_dacl(1, &ace);
			let bytes = unsafe { std::slice::from_raw_parts(dacl.as_ptr().cast::<u8>(), 8 + ace.len()) };
			assert_eq!(
				decode_ace_entry(bytes, bytes.as_ptr().addr(), unsafe { bytes.as_ptr().add(8) }.cast()),
				Ok(Some((expected.into(), 0x001f_01ff)))
			);
		}
	}

	#[test]
	fn the_sweep_removes_the_folders_of_ended_launch_accounts_and_keeps_live_ones_and_everyone_elses() {
		let scratch = Scratch::new("sweep");
		let parent = scratch.0.join("agent-desktop");
		std::fs::create_dir(&parent).unwrap();
		as_setup_makes_it(&parent);
		for name in
			["S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-1002", "S-1-5-21-1-2-3-1003", "S-1-5-21-9-9-9-1002", "notes"]
		{
			std::fs::create_dir(parent.join(name)).unwrap();
		}
		// 1001 is live; 1002's account ended; 1003 is a person's; another domain's 1002 is never this
		// machine's, whatever is said of it.
		let removed = sweep_in(&parent, &["s-1-5-21-1-2-3-1001".to_string()], "S-1-5-21-1-2-3", |sid| {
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
		assert_eq!(left, ["S-1-5-21-1-2-3-1001", "S-1-5-21-1-2-3-1003", "S-1-5-21-9-9-9-1002", "notes"]);
	}
}
