//! The local groups the helper makes, one per Planner, which that Planner's folder is granted to.

use windows::core::{HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{LocalFree, HLOCAL};
use windows::Win32::NetworkManagement::NetManagement::{
	NetLocalGroupAdd, NetLocalGroupAddMembers, NetLocalGroupDel, NetLocalGroupDelMembers, LOCALGROUP_INFO_1,
	LOCALGROUP_MEMBERS_INFO_0,
};
use windows::Win32::Security::Authorization::ConvertStringSidToSidW;
use windows::Win32::Security::{LookupAccountNameW, PSID, SID_NAME_USE};

use super::sid::sid_string;

/// NERR_Success, and ERROR_MEMBER_IN_ALIAS / ERROR_MEMBER_NOT_IN_ALIAS: already as asked.
const DONE: [u32; 3] = [0, 1378, 1377];

pub fn sid_of(name: &str) -> Option<String> {
	let mut sid = vec![0u8; 256];
	let mut sid_size = sid.len() as u32;
	let mut domain = vec![0u16; 256];
	let mut domain_size = domain.len() as u32;
	let mut kind = SID_NAME_USE::default();
	unsafe {
		LookupAccountNameW(
			PCWSTR::null(),
			&HSTRING::from(name),
			Some(PSID(sid.as_mut_ptr().cast())),
			&mut sid_size,
			Some(PWSTR(domain.as_mut_ptr())),
			&mut domain_size,
			&mut kind,
		)
		.ok()?;
	}
	sid_string(PSID(sid.as_mut_ptr().cast()))
}

pub fn create(name: &str) -> Result<String, String> {
	let wide_name = HSTRING::from(name);
	let comment = HSTRING::from("Chopin: the launches of one Planner");
	let info = LOCALGROUP_INFO_1 {
		lgrpi1_name: PWSTR(wide_name.as_ptr() as *mut u16),
		lgrpi1_comment: PWSTR(comment.as_ptr() as *mut u16),
	};
	let status = unsafe { NetLocalGroupAdd(PCWSTR::null(), 1, (&info as *const LOCALGROUP_INFO_1).cast(), None) };
	if status != 0 {
		return Err(format!("Windows couldn't make the group {name} ({status})."));
	}
	sid_of(name).ok_or_else(|| format!("The group {name} was made, but has no SID."))
}

fn with_sid<T>(member: &str, f: impl FnOnce(PSID) -> T) -> Option<T> {
	let mut sid = PSID::default();
	unsafe {
		ConvertStringSidToSidW(&HSTRING::from(member), &mut sid).ok()?;
		let result = f(sid);
		let _ = LocalFree(Some(HLOCAL(sid.0)));
		Some(result)
	}
}

pub fn add(group: &str, member: &str) -> Result<(), String> {
	let status = with_sid(member, |sid| {
		let info = LOCALGROUP_MEMBERS_INFO_0 { lgrmi0_sid: sid };
		unsafe {
			NetLocalGroupAddMembers(
				PCWSTR::null(),
				&HSTRING::from(group),
				0,
				(&info as *const LOCALGROUP_MEMBERS_INFO_0).cast(),
				1,
			)
		}
	})
	.ok_or_else(|| format!("{member} isn't a SID."))?;
	if DONE.contains(&status) {
		Ok(())
	} else {
		Err(format!("Windows couldn't add {member} to {group} ({status})."))
	}
}

/// Takes `member` out of `group`: done if it isn't a member, or the group is gone.
pub fn remove(group: &str, member: &str) -> Result<(), String> {
	let status = with_sid(member, |sid| {
		let info = LOCALGROUP_MEMBERS_INFO_0 { lgrmi0_sid: sid };
		unsafe {
			NetLocalGroupDelMembers(
				PCWSTR::null(),
				&HSTRING::from(group),
				0,
				(&info as *const LOCALGROUP_MEMBERS_INFO_0).cast(),
				1,
			)
		}
	})
	.ok_or_else(|| format!("{member} isn't a SID."))?;
	// NERR_GroupNotFound: the group, and so the membership, is gone.
	if DONE.contains(&status) || status == 2220 {
		Ok(())
	} else {
		Err(format!("Windows couldn't take {member} out of {group} ({status})."))
	}
}

pub fn delete(name: &str) -> Result<(), String> {
	match unsafe { NetLocalGroupDel(PCWSTR::null(), &HSTRING::from(name)) } {
		// NERR_GroupNotFound: gone already.
		0 | 2220 => Ok(()),
		status => Err(format!("Windows couldn't delete the group {name} ({status}).")),
	}
}
