//! The helper's own state, under `HKLM\SOFTWARE\Chopin\SessionHelper`, which only SYSTEM and
//! Administrators may change: the owner recorded at install, a key per session it holds, and a key
//! per Planner group it made. A session's values that mean nothing after a reboot, its relay's
//! secret among them, are in a volatile subkey of its record ([`THIS_BOOT`]): Windows never writes
//! that key to the registry's files on disk, so they aren't in a saved image of the system disk, and
//! a full restart clears them. Memory Windows saves itself (hibernation, Fast Startup's shutdown, the
//! page file) is outside that.
//!
//! All registry string reads resize dynamically on `ERROR_MORE_DATA` so arbitrarily large group
//! membership lists are never truncated or lost, and record updates open existing keys with
//! `RegOpenKeyExW` so a concurrent update can never resurrect a deleted record.

use windows::core::{HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
	ERROR_FILE_NOT_FOUND, ERROR_MORE_DATA, ERROR_NO_MORE_ITEMS, ERROR_PATH_NOT_FOUND, ERROR_SUCCESS,
};
use windows::Win32::System::Registry::{
	RegCloseKey, RegCreateKeyExW, RegDeleteKeyValueW, RegDeleteKeyW, RegDeleteTreeW, RegDeleteValueW, RegEnumKeyExW,
	RegGetValueW, RegOpenKeyExW, RegSetValueExW, HKEY, HKEY_LOCAL_MACHINE, KEY_ALL_ACCESS, KEY_CREATE_SUB_KEY,
	KEY_READ, KEY_SET_VALUE, REG_OPEN_CREATE_OPTIONS, REG_OPTION_NON_VOLATILE, REG_OPTION_VOLATILE, REG_SZ,
	RRF_RT_REG_SZ,
};

use super::STATE_KEY;
use crate::helper::{Group, Record, Store};
use crate::jobs::{is_job_name, Job, Kind, Pool, Share};
use crate::request::{agent_name, chopin_app_id};

struct OwnedKey(HKEY);
impl Drop for OwnedKey {
	fn drop(&mut self) {
		unsafe {
			let _ = RegCloseKey(self.0);
		}
	}
}

/// Reads a `REG_SZ` value of arbitrary length, growing the buffer on `ERROR_MORE_DATA` so no value
/// is ever silently truncated. Returns `Ok(None)` when the key or value does not exist.
pub fn read_registry_text(root: HKEY, key: &str, value: &str) -> Result<Option<String>, String> {
	let key_w = HSTRING::from(key);
	let val_w = HSTRING::from(value);
	let mut size = 0u32;
	let status = unsafe { RegGetValueW(root, &key_w, &val_w, RRF_RT_REG_SZ, None, None, Some(&mut size)) };
	if status == ERROR_FILE_NOT_FOUND || status == ERROR_PATH_NOT_FOUND {
		return Ok(None);
	}
	if status != ERROR_SUCCESS {
		return Err(format!("The helper couldn't read {key}\\{value} ({}).", status.0));
	}
	loop {
		let units = (size as usize).div_ceil(2).max(1);
		let mut buffer = vec![0u16; units];
		let mut out_size = (buffer.len() * 2) as u32;
		let status = unsafe {
			RegGetValueW(
				root,
				&key_w,
				&val_w,
				RRF_RT_REG_SZ,
				None,
				Some(buffer.as_mut_ptr().cast()),
				Some(&mut out_size),
			)
		};
		match status {
			ERROR_SUCCESS => {
				let mut len = (out_size as usize) / 2;
				while len > 0 && buffer[len - 1] == 0 {
					len -= 1;
				}
				return Ok(Some(String::from_utf16_lossy(&buffer[..len])));
			}
			ERROR_MORE_DATA => {
				size = out_size.max((buffer.len() * 4) as u32);
			}
			ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => return Ok(None),
			other => return Err(format!("The helper couldn't read {key}\\{value} ({}).", other.0)),
		}
	}
}

fn read_handle_text(handle: HKEY, value: &str) -> Result<Option<String>, String> {
	let val_w = HSTRING::from(value);
	let mut size = 0u32;
	let status = unsafe { RegGetValueW(handle, None, &val_w, RRF_RT_REG_SZ, None, None, Some(&mut size)) };
	if status == ERROR_FILE_NOT_FOUND || status == ERROR_PATH_NOT_FOUND {
		return Ok(None);
	}
	if status != ERROR_SUCCESS {
		return Err(format!("The helper couldn't read value {value} ({}).", status.0));
	}
	loop {
		let units = (size as usize).div_ceil(2).max(1);
		let mut buffer = vec![0u16; units];
		let mut out_size = (buffer.len() * 2) as u32;
		let status = unsafe {
			RegGetValueW(
				handle,
				None,
				&val_w,
				RRF_RT_REG_SZ,
				None,
				Some(buffer.as_mut_ptr().cast()),
				Some(&mut out_size),
			)
		};
		match status {
			ERROR_SUCCESS => {
				let mut len = (out_size as usize) / 2;
				while len > 0 && buffer[len - 1] == 0 {
					len -= 1;
				}
				return Ok(Some(String::from_utf16_lossy(&buffer[..len])));
			}
			ERROR_MORE_DATA => {
				size = out_size.max((buffer.len() * 4) as u32);
			}
			ERROR_FILE_NOT_FOUND | ERROR_PATH_NOT_FOUND => return Ok(None),
			other => return Err(format!("The helper couldn't read value {value} ({}).", other.0)),
		}
	}
}

/// The names of the subkeys of `key` under `root`.
fn subkeys(root: HKEY, key: &str) -> Vec<String> {
	let mut names = Vec::new();
	let mut handle = HKEY::default();
	if unsafe { RegOpenKeyExW(root, &HSTRING::from(key), None, KEY_READ, &mut handle) } != ERROR_SUCCESS {
		return names;
	}
	let handle = OwnedKey(handle);
	// Windows registry key names are at most 255 UTF-16 code units; start at 260 and grow if needed.
	let mut buf = vec![0u16; 260];
	let mut index = 0u32;
	loop {
		let mut length = buf.len() as u32;
		let status = unsafe {
			RegEnumKeyExW(handle.0, index, Some(PWSTR(buf.as_mut_ptr())), &mut length, None, None, None, None)
		};
		if status == ERROR_MORE_DATA {
			buf.resize(buf.len() * 2, 0);
			continue;
		}
		if status != ERROR_SUCCESS {
			break;
		}
		names.push(String::from_utf16_lossy(&buf[..length as usize]));
		index += 1;
	}
	names
}

fn delete_key(root: HKEY, key: &str) {
	unsafe {
		let _ = RegDeleteTreeW(root, &HSTRING::from(key));
		let _ = RegDeleteKeyW(root, &HSTRING::from(key));
	}
}

fn set_values(handle: HKEY, values: &[(&str, String)]) -> Result<(), String> {
	for (name, value) in values {
		let wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
		let bytes = unsafe { std::slice::from_raw_parts(wide.as_ptr().cast::<u8>(), wide.len() * 2) };
		let status = unsafe { RegSetValueExW(handle, &HSTRING::from(*name), None, REG_SZ, Some(bytes)) };
		if status != ERROR_SUCCESS {
			return Err(format!("The helper couldn't write value {name} ({}).", status.0));
		}
	}
	Ok(())
}

/// Makes `key` under `root`, or opens it if it is there: kept on disk with `REG_OPTION_NON_VOLATILE`,
/// in memory alone with `REG_OPTION_VOLATILE`.
fn create_key(root: HKEY, key: &str, options: REG_OPEN_CREATE_OPTIONS) -> Result<OwnedKey, String> {
	let mut handle = HKEY::default();
	let status = unsafe {
		RegCreateKeyExW(
			root,
			&HSTRING::from(key),
			None,
			PCWSTR::null(),
			options,
			KEY_ALL_ACCESS,
			None,
			&mut handle,
			None,
		)
	};
	if status != ERROR_SUCCESS {
		return Err(format!("The helper couldn't write its state ({}).", status.0));
	}
	Ok(OwnedKey(handle))
}

fn create_and_write(root: HKEY, key: &str, values: &[(&str, String)]) -> Result<(), String> {
	let handle = create_key(root, key, REG_OPTION_NON_VOLATILE)?;
	set_values(handle.0, values)
}

/// The volatile subkey of a session's record that holds what means nothing after a reboot: the
/// relay's secret, and whether the launch ends with the process that attached it. A record read
/// without it, as after a reboot, has no secret, and the helper only detaches it.
pub const THIS_BOOT: &str = "ThisBoot";

/// The volatile key of the accounts, by SID, whose launch ended this boot with the process that
/// attached it, none of which is attached again (`Store::owner_ended`).
const OWNER_ENDED: &str = "OwnerEndedThisBoot";

/// Writes `record`'s values that last one boot into the volatile subkey of its open record key
/// `handle`, made under that handle so a record removed meanwhile is never made again, and drops a
/// `Secret` an earlier helper kept in the record itself, on disk. A record whose secret couldn't be
/// read leaves both as they are.
fn write_this_boot(handle: HKEY, record: &Record) -> Result<(), String> {
	if record.secret_unreadable {
		return Ok(());
	}
	let mut values = Vec::new();
	if !record.secret.is_empty() {
		values.push(("Secret", record.secret.clone()));
	}
	if record.end_with_owner {
		values.push(("EndWithOwner", "1".to_string()));
	}
	if !values.is_empty() {
		let boot = create_key(handle, THIS_BOOT, REG_OPTION_VOLATILE)?;
		set_values(boot.0, &values)?;
	}
	let status = unsafe { RegDeleteValueW(handle, &HSTRING::from("Secret")) };
	if status != ERROR_SUCCESS && status != ERROR_FILE_NOT_FOUND {
		return Err(format!("The helper couldn't remove a secret kept on disk ({}).", status.0));
	}
	Ok(())
}

fn record_values(record: &Record) -> Vec<(&'static str, String)> {
	let flag = |b: bool| if b { "1".to_string() } else { "0".to_string() };
	let mut values = vec![
		("Owner", record.owner.clone()),
		("AppId", record.app_id.clone()),
		("ProxyPort", record.proxy_port.to_string()),
		("Namespace", record.namespace.clone()),
		("Session", record.session.to_string()),
		("Attached", flag(record.attached)),
		("Deleting", flag(record.deleting)),
		("EndpointsUndone", flag(record.endpoints_undone)),
		("NamespaceDeleted", flag(record.namespace_deleted)),
		("OutOfMemory", flag(record.out_of_memory)),
	];
	if let Some(compartment) = record.compartment {
		values.push(("Compartment", compartment.to_string()));
	}
	if let Some(sid) = &record.sid {
		values.push(("Sid", sid.clone()));
	}
	if let Some(reason) = &record.ended {
		values.push(("Ended", reason.clone()));
	}
	if let Some(job) = &record.job {
		values.push(("Job", job.name.clone()));
		values.push(("JobMemoryMib", job.share.memory_mib.to_string()));
		values.push(("JobCpus", job.share.cpus.to_string()));
		if let Some(kind) = job.kind {
			values.push(("JobKind", kind.name().to_string()));
		}
	}
	values
}

/// The SID of the person the helper was installed for.
pub fn owner() -> Option<String> {
	read_registry_text(HKEY_LOCAL_MACHINE, STATE_KEY, "Owner").ok().flatten().filter(|sid| sid.starts_with("S-1-5-21-"))
}

pub fn set_owner(sid: &str) -> Result<(), String> {
	create_and_write(HKEY_LOCAL_MACHINE, STATE_KEY, &[("Owner", sid.to_string())])
}

#[derive(Clone)]
pub struct RegistryStore {
	root: HKEY,
	base: String,
}

// HKEY is a Windows predefined or open registry key constant (`HKEY_LOCAL_MACHINE` / `HKEY_CURRENT_USER`).
unsafe impl Send for RegistryStore {}
unsafe impl Sync for RegistryStore {}

impl RegistryStore {
	pub fn new() -> Self {
		Self { root: HKEY_LOCAL_MACHINE, base: STATE_KEY.into() }
	}

	#[cfg(test)]
	pub fn at(root: HKEY, base: String) -> Self {
		Self { root, base }
	}

	fn records_key(&self) -> String {
		format!("{}\\Records", self.base)
	}

	fn pools_key(&self) -> String {
		format!("{}\\Pools", self.base)
	}

	fn groups_key(&self) -> String {
		format!("{}\\Groups", self.base)
	}

	fn leftovers_key(&self) -> String {
		format!("{}\\Leftovers", self.base)
	}
}

impl Store for RegistryStore {
	fn records(&self) -> Vec<Record> {
		subkeys(self.root, &self.records_key())
			.into_iter()
			.filter(|name| agent_name(name))
			.filter_map(|agent| {
				let key = format!("{}\\{agent}", self.records_key());
				let text = |value: &str| read_registry_text(self.root, &key, value).ok().flatten();
				let number = |value: &str| text(value).and_then(|v| v.parse::<u32>().ok());
				let compartment = number("Compartment");
				let sid = text("Sid");
				let deleting = text("Deleting").is_some_and(|v| v == "1");
				let attached = match text("Attached").as_deref() {
					Some("1") => true,
					Some("0") => false,
					// Legacy records written before `Attached` existed are live iff not deleting
					// and compartment was recorded.
					_ => !deleting && compartment.is_some(),
				};
				let endpoints_undone = match text("EndpointsUndone").as_deref() {
					Some("1") => true,
					Some("0") => false,
					// Fail closed for legacy records: assume endpoint undo is needed when SID exists.
					_ => sid.is_none(),
				};
				let namespace_deleted = text("NamespaceDeleted").is_some_and(|v| v == "1");
				// Its volatile subkey's; else, from a helper before that subkey, the record's own; else
				// none, as after a reboot. One that can't be read isn't none: the record is read all the
				// same, marked so, for everything else of it to stay in force.
				let this_boot = read_registry_text(self.root, &format!("{key}\\{THIS_BOOT}"), "Secret");
				let earlier = read_registry_text(self.root, &key, "Secret");
				// On disk while an earlier helper's value is there, or can't be shown gone, even beside
				// the volatile one, as a move cut short between its write and its delete leaves it.
				let secret_on_disk = !matches!(earlier, Ok(None));
				let (secret, secret_unreadable) = match (this_boot, earlier) {
					(Ok(Some(secret)), _) | (Ok(None), Ok(Some(secret))) => (secret, false),
					(Ok(None), Ok(None)) => (String::new(), false),
					_ => (String::new(), true),
				};
				let job = match (text("Job"), number("JobMemoryMib"), number("JobCpus")) {
					(Some(name), Some(memory_mib), Some(cpus)) if is_job_name(&name) => {
						// One of a kind the helper doesn't know is of none: never ended as a build.
						let kind = text("JobKind").as_deref().and_then(Kind::parse);
						Some(Job { name, share: Share { memory_mib, cpus }, kind })
					}
					_ => None,
				};
				Some(Record {
					owner: text("Owner")?,
					app_id: text("AppId")?,
					proxy_port: u16::try_from(number("ProxyPort")?).ok()?,
					secret,
					secret_unreadable,
					secret_on_disk,
					namespace: text("Namespace")?,
					session: number("Session")?,
					sid,
					ended: text("Ended"),
					out_of_memory: text("OutOfMemory").is_some_and(|v| v == "1"),
					compartment,
					attached,
					deleting,
					endpoints_undone,
					namespace_deleted,
					job,
					// Like the secret, for this boot only: a record read without its volatile subkey ended with
					// the boot, never with an owner the helper still knows.
					// One it can't read is taken as marked: ended, never relayed again unwatched.
					end_with_owner: match read_registry_text(self.root, &format!("{key}\\{THIS_BOOT}"), "EndWithOwner")
					{
						Ok(Some(v)) => v == "1",
						Ok(None) => false,
						Err(_) => true,
					},
					agent,
				})
			})
			.collect()
	}

	fn create(&self, record: &Record) -> Result<(), String> {
		let key = format!("{}\\{}", self.records_key(), record.agent);
		let handle = create_key(self.root, &key, REG_OPTION_NON_VOLATILE)?;
		set_values(handle.0, &record_values(record))?;
		write_this_boot(handle.0, record)
	}

	fn update_if_match(&self, agent: &str, namespace: &str, record: &Record) -> Result<bool, String> {
		let key = format!("{}\\{agent}", self.records_key());
		let mut handle = HKEY::default();
		let status = unsafe {
			RegOpenKeyExW(
				self.root,
				&HSTRING::from(&key),
				None,
				KEY_READ | KEY_SET_VALUE | KEY_CREATE_SUB_KEY,
				&mut handle,
			)
		};
		if status == ERROR_FILE_NOT_FOUND || status == ERROR_PATH_NOT_FOUND {
			return Ok(false);
		}
		if status != ERROR_SUCCESS {
			return Err(format!("The helper couldn't open {key} to update it ({}).", status.0));
		}
		let handle = OwnedKey(handle);
		if read_handle_text(handle.0, "Namespace")?.as_deref() != Some(namespace) {
			return Ok(false);
		}
		set_values(handle.0, &record_values(record))?;
		write_this_boot(handle.0, record)?;
		Ok(true)
	}

	fn remove(&self, agent: &str) {
		if agent_name(agent) {
			delete_key(self.root, &format!("{}\\{agent}", self.records_key()));
		}
	}

	fn groups(&self) -> Vec<Group> {
		subkeys(self.root, &self.groups_key())
			.into_iter()
			.filter(|name| name.starts_with("chopin-"))
			.filter_map(|name| {
				let key = format!("{}\\{name}", self.groups_key());
				let owner = read_registry_text(self.root, &key, "Owner").ok()??;
				let pairs = |value: &str| -> Option<Vec<(String, String)>> {
					let raw = read_registry_text(self.root, &key, value).ok()?.unwrap_or_default();
					Some(
						raw.split(';')
							.filter_map(|pair| pair.split_once('='))
							.map(|(agent, sid)| (agent.to_string(), sid.to_string()))
							.collect(),
					)
				};
				Some(Group { owner, members: pairs("Members")?, leaving: pairs("Leaving")?, name })
			})
			.collect()
	}

	fn save_group(&self, group: &Group) -> Result<(), String> {
		let pairs = |list: &[(String, String)]| {
			list.iter().map(|(agent, sid)| format!("{agent}={sid}")).collect::<Vec<_>>().join(";")
		};
		create_and_write(
			self.root,
			&format!("{}\\{}", self.groups_key(), group.name),
			&[("Owner", group.owner.clone()), ("Members", pairs(&group.members)), ("Leaving", pairs(&group.leaving))],
		)
	}

	fn remove_group(&self, name: &str) {
		if name.starts_with("chopin-") {
			delete_key(self.root, &format!("{}\\{name}", self.groups_key()));
		}
	}

	fn pools(&self) -> Vec<(String, Pool)> {
		subkeys(self.root, &self.pools_key())
			.into_iter()
			.filter(|app| chopin_app_id(app))
			.filter_map(|app| {
				let key = format!("{}\\{app}", self.pools_key());
				let number = |value: &str| {
					read_registry_text(self.root, &key, value).ok().flatten().and_then(|v| v.parse::<u32>().ok())
				};
				let shared = read_registry_text(self.root, &key, "Shared").ok().flatten().is_some_and(|v| v == "1");
				let pool = Pool { memory_mib: number("MemoryMib")?, cpus: number("Cpus"), shared };
				Some((app, pool))
			})
			.collect()
	}

	fn save_pool(&self, app_id: &str, pool: Pool) -> Result<(), String> {
		let key = format!("{}\\{app_id}", self.pools_key());
		// Changed in place, never gone for a moment: a pool's processors left out are the machine's, so
		// those of one told before go.
		let mut values = vec![
			("MemoryMib", pool.memory_mib.to_string()),
			("Shared", if pool.shared { "1" } else { "0" }.to_string()),
		];
		if let Some(cpus) = pool.cpus {
			values.push(("Cpus", cpus.to_string()));
		}
		create_and_write(self.root, &key, &values)?;
		if pool.cpus.is_none() {
			let status = unsafe { RegDeleteKeyValueW(self.root, &HSTRING::from(&key), &HSTRING::from("Cpus")) };
			if status != ERROR_SUCCESS && status != ERROR_FILE_NOT_FOUND {
				return Err(format!("The helper couldn't write {key} ({}).", status.0));
			}
		}
		Ok(())
	}

	fn leftovers(&self) -> Vec<(String, String)> {
		subkeys(self.root, &self.leftovers_key())
			.into_iter()
			.filter(|sid| launch_sid(sid))
			.filter_map(|sid| {
				let key = format!("{}\\{sid}", self.leftovers_key());
				let agent = read_registry_text(self.root, &key, "Agent").ok().flatten().filter(|a| agent_name(a))?;
				Some((sid, agent))
			})
			.collect()
	}

	fn keep_leftovers(&self, sid: &str, agent: &str) -> Result<(), String> {
		if !launch_sid(sid) || !agent_name(agent) {
			return Err(format!("{agent} ({sid}) isn't a launch's account."));
		}
		create_and_write(self.root, &format!("{}\\{sid}", self.leftovers_key()), &[("Agent", agent.into())])
	}

	fn forget_leftovers(&self, sid: &str) {
		if launch_sid(sid) {
			delete_key(self.root, &format!("{}\\{sid}", self.leftovers_key()));
		}
	}

	fn owner_ended(&self) -> Result<Vec<String>, String> {
		let key = format!("{}\\{OWNER_ENDED}", self.base);
		// None yet is none ended; a key that can't be read is an error, never none.
		let mut handle = HKEY::default();
		let status = unsafe { RegOpenKeyExW(self.root, &HSTRING::from(&key), None, KEY_READ, &mut handle) };
		if status == ERROR_FILE_NOT_FOUND || status == ERROR_PATH_NOT_FOUND {
			return Ok(Vec::new());
		}
		if status != ERROR_SUCCESS {
			return Err(format!("The helper couldn't read {key} ({}).", status.0));
		}
		let handle = OwnedKey(handle);
		let mut names = Vec::new();
		let mut buf = vec![0u16; 260];
		loop {
			let mut length = buf.len() as u32;
			let status = unsafe {
				RegEnumKeyExW(
					handle.0,
					names.len() as u32,
					Some(PWSTR(buf.as_mut_ptr())),
					&mut length,
					None,
					None,
					None,
					None,
				)
			};
			if status == ERROR_NO_MORE_ITEMS {
				break;
			}
			if status != ERROR_SUCCESS {
				return Err(format!("The helper couldn't read {key} ({}).", status.0));
			}
			names.push(String::from_utf16_lossy(&buf[..length as usize]));
		}
		Ok(names.into_iter().filter(|sid| launch_sid(sid)).collect())
	}

	fn has_record(&self, agent: &str, namespace: &str) -> Result<bool, String> {
		if !agent_name(agent) {
			return Ok(false);
		}
		let key = format!("{}\\{agent}", self.records_key());
		let mut handle = HKEY::default();
		let status = unsafe { RegOpenKeyExW(self.root, &HSTRING::from(&key), None, KEY_READ, &mut handle) };
		if status == ERROR_FILE_NOT_FOUND || status == ERROR_PATH_NOT_FOUND {
			return Ok(false);
		}
		if status != ERROR_SUCCESS {
			return Err(format!("The helper couldn't read {key} ({}).", status.0));
		}
		let handle = OwnedKey(handle);
		// A record without its namespace is one that can't be told: never taken for gone.
		match read_handle_text(handle.0, "Namespace")? {
			Some(found) => Ok(found == namespace),
			None => Err(format!("{key} has no namespace.")),
		}
	}

	fn keep_owner_ended(&self, sid: &str) -> Result<(), String> {
		if !launch_sid(sid) {
			return Err(format!("{sid} isn't a launch's account."));
		}
		// Volatile, the key and each account's under it: gone with the boot, as the sessions are.
		create_key(self.root, &format!("{}\\{OWNER_ENDED}", self.base), REG_OPTION_VOLATILE)?;
		create_key(self.root, &format!("{}\\{OWNER_ENDED}\\{sid}", self.base), REG_OPTION_VOLATILE).map(drop)
	}
}

/// Whether `sid` is an account's, as a launch's is: `S-1-5-21-` and its numbers.
fn launch_sid(sid: &str) -> bool {
	sid.strip_prefix("S-1-5-21-")
		.is_some_and(|rest| rest.split('-').all(|part| !part.is_empty() && part.bytes().all(|c| c.is_ascii_digit())))
}

/// Lets only SYSTEM and Administrators read or change the helper's state, which holds the secrets
/// of the launches it relays for. Nothing of it is inherited from SOFTWARE, which every user reads.
pub fn protect() -> Result<(), String> {
	use windows::Win32::Security::Authorization::{
		ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1,
	};
	use windows::Win32::Security::{DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR};
	use windows::Win32::System::Registry::RegSetKeySecurity;
	let mut handle = HKEY::default();
	unsafe {
		if RegOpenKeyExW(HKEY_LOCAL_MACHINE, &HSTRING::from(STATE_KEY), None, KEY_ALL_ACCESS, &mut handle)
			!= ERROR_SUCCESS
		{
			return Err("The helper couldn't open its state to protect it.".into());
		}
		let handle = OwnedKey(handle);
		let mut descriptor = PSECURITY_DESCRIPTOR::default();
		let made = ConvertStringSecurityDescriptorToSecurityDescriptorW(
			&HSTRING::from("D:P(A;OICI;KA;;;SY)(A;OICI;KA;;;BA)"),
			SDDL_REVISION_1,
			&mut descriptor,
			None,
		);
		let status = if made.is_ok() {
			RegSetKeySecurity(handle.0, DACL_SECURITY_INFORMATION, descriptor)
		} else {
			windows::Win32::Foundation::ERROR_INVALID_PARAMETER
		};
		let _ = windows::Win32::Foundation::LocalFree(Some(windows::Win32::Foundation::HLOCAL(descriptor.0)));
		if status != ERROR_SUCCESS {
			return Err(format!("The helper couldn't protect its state ({}).", status.0));
		}
	}
	Ok(())
}

#[cfg(test)]
mod tests {
	use super::*;
	use windows::Win32::Foundation::ERROR_CHILD_MUST_BE_VOLATILE;
	use windows::Win32::System::Registry::{HKEY_CURRENT_USER, REG_DWORD};

	struct TestKey(String);
	impl Drop for TestKey {
		fn drop(&mut self) {
			delete_key(HKEY_CURRENT_USER, &self.0);
		}
	}

	fn test_store(name: &str) -> (TestKey, RegistryStore) {
		let path = format!("Software\\ChopinSessionHelperTest\\{name}-{}", std::process::id());
		delete_key(HKEY_CURRENT_USER, &path);
		(TestKey(path.clone()), RegistryStore::at(HKEY_CURRENT_USER, path))
	}

	#[test]
	fn registry_reads_large_group_member_and_leaving_lists_without_truncation() {
		let (_guard, store) = test_store("large-group");
		// 100 members + 100 leaving (~5,500 UTF-16 chars each, far exceeding 1024).
		let members: Vec<(String, String)> = (0..100)
			.map(|i| (format!("A{i:02}-B{i:02}"), format!("S-1-5-21-1234567890-1234567890-1234567890-{}", 1000 + i)))
			.collect();
		let leaving: Vec<(String, String)> = (0..100)
			.map(|i| (format!("C{i:02}-D{i:02}"), format!("S-1-5-21-1234567890-1234567890-1234567890-{}", 2000 + i)))
			.collect();
		let group = Group {
			name: "chopin-0a1b2c3d-00112233445566ff".into(),
			owner: "S-1-5-21-1-2-3-1001".into(),
			members: members.clone(),
			leaving: leaving.clone(),
		};
		store.save_group(&group).unwrap();
		let loaded = store.groups();
		assert_eq!(loaded.len(), 1);
		assert_eq!(loaded[0].members, members);
		assert_eq!(loaded[0].leaving, leaving);
	}

	#[test]
	fn registry_update_if_match_never_resurrects_removed_record_and_roundtrips_flags() {
		let (_guard, store) = test_store("no-resurrect");
		let mut record = Record {
			agent: "E3-M6".into(),
			owner: "S-1-5-21-1-2-3-1001".into(),
			app_id: "chopin-0a1b2c3d".into(),
			proxy_port: 53129,
			secret: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO_-".into(),
			secret_unreadable: false,
			secret_on_disk: false,
			namespace: "ns-alpha".into(),
			session: 4,
			sid: Some("S-1-5-21-1-2-3-1006".into()),
			compartment: Some(2),
			ended: None,
			out_of_memory: false,
			attached: false,
			deleting: false,
			endpoints_undone: true,
			namespace_deleted: false,
			job: None,
			end_with_owner: false,
		};
		store.create(&record).unwrap();
		// Mismatched namespace must not update.
		assert!(!store.update_if_match("E3-M6", "ns-other", &record).unwrap());

		// Flag transitions both true->false and false->true must persist cleanly.
		record.attached = true;
		record.endpoints_undone = false;
		assert!(store.update_if_match("E3-M6", "ns-alpha", &record).unwrap());
		let loaded = store.records();
		assert_eq!(loaded, vec![record.clone()]);

		record.attached = false;
		record.deleting = true;
		record.namespace_deleted = true;
		record.ended = Some("DNS restarted".into());
		assert!(store.update_if_match("E3-M6", "ns-alpha", &record).unwrap());
		assert_eq!(store.records(), vec![record.clone()]);

		// A launch's job, what it is, and its end for memory are read back as written.
		record.job = Some(Job {
			name: "Global\\chopin-launch-0123456789abcdef0011223344556677".into(),
			share: Share { memory_mib: 4096, cpus: 2 },
			kind: Some(Kind::Build),
		});
		record.out_of_memory = true;
		assert!(store.update_if_match("E3-M6", "ns-alpha", &record).unwrap());
		assert_eq!(store.records(), vec![record.clone()]);

		// After removal, update_if_match must return false and NEVER recreate the key.
		store.remove("E3-M6");
		assert!(store.records().is_empty());
		assert!(!store.update_if_match("E3-M6", "ns-alpha", &record).unwrap());
		assert!(store.records().is_empty());
	}

	fn live_record(agent: &str) -> Record {
		Record {
			agent: agent.into(),
			owner: "S-1-5-21-1-2-3-1001".into(),
			app_id: "chopin-0a1b2c3d".into(),
			proxy_port: 53129,
			secret: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO_-".into(),
			secret_unreadable: false,
			secret_on_disk: false,
			namespace: "ns-alpha".into(),
			session: 4,
			sid: Some("S-1-5-21-1-2-3-1006".into()),
			compartment: Some(2),
			ended: None,
			out_of_memory: false,
			attached: true,
			deleting: false,
			endpoints_undone: false,
			namespace_deleted: false,
			job: None,
			end_with_owner: false,
		}
	}

	/// Whether Windows keeps `key` in memory alone: it refuses a key kept on disk under such a key.
	fn volatile(key: &str) -> bool {
		let mut child = HKEY::default();
		let status = unsafe {
			RegCreateKeyExW(
				HKEY_CURRENT_USER,
				&HSTRING::from(format!("{key}\\probe")),
				None,
				PCWSTR::null(),
				REG_OPTION_NON_VOLATILE,
				KEY_ALL_ACCESS,
				None,
				&mut child,
				None,
			)
		};
		if status == ERROR_SUCCESS {
			let _ = OwnedKey(child);
		}
		status == ERROR_CHILD_MUST_BE_VOLATILE
	}

	#[test]
	fn a_launch_that_ends_with_its_owner_is_marked_so_for_this_boot_alone() {
		let (_guard, store) = test_store("end-with-owner");
		let mut record = live_record("E3-M6");
		record.end_with_owner = true;
		store.create(&record).unwrap();
		let key = format!("{}\\Records\\E3-M6", store.base);
		let boot = format!("{key}\\{THIS_BOOT}");
		assert_eq!(read_registry_text(HKEY_CURRENT_USER, &key, "EndWithOwner").unwrap(), None, "not on disk");
		assert_eq!(read_registry_text(HKEY_CURRENT_USER, &boot, "EndWithOwner").unwrap().as_deref(), Some("1"));
		assert!(volatile(&boot));
		assert_eq!(store.records(), vec![record.clone()]);
		// A reboot takes the mark with the secret: the record is read as one to detach, ended with the boot.
		delete_key(HKEY_CURRENT_USER, &boot);
		assert!(!store.records()[0].end_with_owner);
		// The accounts whose launch ended with its owner: kept for this boot alone, as launch accounts only.
		assert!(store.owner_ended().unwrap().is_empty());
		store.keep_owner_ended("S-1-5-21-1-2-3-1006").unwrap();
		store.keep_owner_ended("S-1-5-21-1-2-3-1006").unwrap();
		assert_eq!(store.owner_ended().unwrap(), vec!["S-1-5-21-1-2-3-1006".to_string()]);
		assert!(volatile(&format!("{}\\{OWNER_ENDED}", store.base)));
		assert!(store.keep_owner_ended("..\\x").is_err());
	}

	#[test]
	fn a_records_secret_is_kept_in_its_volatile_subkey_alone_and_a_record_without_it_is_still_read() {
		let (_guard, store) = test_store("this-boot");
		let record = live_record("E3-M6");
		store.create(&record).unwrap();
		let key = format!("{}\\Records\\E3-M6", store.base);
		let boot = format!("{key}\\{THIS_BOOT}");
		assert_eq!(
			read_registry_text(HKEY_CURRENT_USER, &key, "Secret").unwrap(),
			None,
			"none of it in the record on disk"
		);
		assert_eq!(
			read_registry_text(HKEY_CURRENT_USER, &boot, "Secret").unwrap().as_deref(),
			Some(record.secret.as_str())
		);
		assert_eq!(store.records(), vec![record.clone()]);
		// Windows keeps the subkey in memory alone: it refuses a key kept on disk under it.
		let mut child = HKEY::default();
		let status = unsafe {
			RegCreateKeyExW(
				HKEY_CURRENT_USER,
				&HSTRING::from(format!("{boot}\\probe")),
				None,
				PCWSTR::null(),
				REG_OPTION_NON_VOLATILE,
				KEY_ALL_ACCESS,
				None,
				&mut child,
				None,
			)
		};
		assert_eq!(status, ERROR_CHILD_MUST_BE_VOLATILE);
		// An update keeps it there.
		let mut updated = record.clone();
		updated.endpoints_undone = true;
		assert!(store.update_if_match("E3-M6", "ns-alpha", &updated).unwrap());
		assert_eq!(read_registry_text(HKEY_CURRENT_USER, &key, "Secret").unwrap(), None);
		assert_eq!(store.records(), vec![updated.clone()]);
		// A reboot takes the subkey: the record is still read, for the helper to detach, with no secret.
		delete_key(HKEY_CURRENT_USER, &boot);
		let read = store.records();
		assert_eq!(read.len(), 1);
		assert_eq!(read[0].secret, "");
		assert_eq!(read[0].namespace, "ns-alpha");
		// Detaching it writes no secret back, and puts nothing of one on disk.
		let mut detached = read[0].clone();
		detached.deleting = true;
		assert!(store.update_if_match("E3-M6", "ns-alpha", &detached).unwrap());
		assert_eq!(read_registry_text(HKEY_CURRENT_USER, &key, "Secret").unwrap(), None);
		assert_eq!(read_registry_text(HKEY_CURRENT_USER, &boot, "Secret").unwrap(), None);
	}

	#[test]
	fn a_record_is_there_or_not_by_its_namespace_and_one_without_it_cant_be_told() {
		let (_guard, store) = test_store("has-record");
		assert_eq!(store.has_record("E3-M6", "ns-alpha"), Ok(false));
		store.create(&live_record("E3-M6")).unwrap();
		assert_eq!(store.has_record("E3-M6", "ns-alpha"), Ok(true));
		assert_eq!(store.has_record("E3-M6", "ns-other"), Ok(false));
		// Its key there without its namespace: never taken for gone.
		let key = format!("{}\\Records\\E3-M6", store.base);
		let status =
			unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, &HSTRING::from(&key), &HSTRING::from("Namespace")) };
		assert_eq!(status, ERROR_SUCCESS);
		assert!(store.has_record("E3-M6", "ns-alpha").is_err());
	}

	#[test]
	fn a_mark_that_cant_be_read_is_taken_for_one_that_ends_the_launch() {
		let (_guard, store) = test_store("unreadable-mark");
		let record = live_record("E3-M6");
		store.create(&record).unwrap();
		assert!(!store.records()[0].end_with_owner);
		// A value of another type fails the read, as a read error would: never read as no mark.
		let boot = format!("{}\\Records\\E3-M6\\{THIS_BOOT}", store.base);
		let handle = create_key(HKEY_CURRENT_USER, &boot, REG_OPTION_VOLATILE).unwrap();
		let status = unsafe {
			RegSetValueExW(handle.0, &HSTRING::from("EndWithOwner"), None, REG_DWORD, Some(&1u32.to_le_bytes()))
		};
		assert_eq!(status, ERROR_SUCCESS);
		drop(handle);
		assert!(store.records()[0].end_with_owner);
	}

	#[test]
	fn a_secret_that_cant_be_read_isnt_taken_for_none_and_its_record_stays_in_force() {
		let (_guard, store) = test_store("unreadable-secret");
		let record = live_record("E3-M6");
		store.create(&record).unwrap();
		let boot = format!("{}\\Records\\E3-M6\\{THIS_BOOT}", store.base);
		// A value of another type fails the read, as a read error would.
		let handle = create_key(HKEY_CURRENT_USER, &boot, REG_OPTION_VOLATILE).unwrap();
		let status =
			unsafe { RegSetValueExW(handle.0, &HSTRING::from("Secret"), None, REG_DWORD, Some(&7u32.to_le_bytes())) };
		assert_eq!(status, ERROR_SUCCESS);
		drop(handle);
		let read = store.records();
		assert_eq!(read.len(), 1, "still read, with its account and session");
		assert!(read[0].secret_unreadable);
		assert_eq!(read[0].secret, "");
		assert_eq!(read[0].sid, record.sid);
		// Written again, as when it is ended, it writes no secret and leaves the unreadable one alone.
		let mut ended = read[0].clone();
		ended.ended = Some("ended".into());
		assert!(store.update_if_match("E3-M6", "ns-alpha", &ended).unwrap());
		let read = store.records();
		assert_eq!(read[0].ended.as_deref(), Some("ended"));
		assert!(read[0].secret_unreadable, "its value is still the one that couldn't be read");
	}

	#[test]
	fn a_secret_an_earlier_helper_kept_in_the_record_is_read_and_moved_into_the_volatile_subkey_at_the_next_update() {
		let (_guard, store) = test_store("legacy-secret");
		let record = live_record("E3-M6");
		let key = format!("{}\\Records\\E3-M6", store.base);
		let mut values = record_values(&record);
		values.push(("Secret", record.secret.clone()));
		create_and_write(HKEY_CURRENT_USER, &key, &values).unwrap();
		let mut on_disk = record.clone();
		on_disk.secret_on_disk = true;
		assert_eq!(store.records(), vec![on_disk], "an earlier helper's record is read, its secret marked as on disk");
		assert!(store.update_if_match("E3-M6", "ns-alpha", &record).unwrap());
		assert_eq!(read_registry_text(HKEY_CURRENT_USER, &key, "Secret").unwrap(), None, "gone from the disk");
		assert_eq!(
			read_registry_text(HKEY_CURRENT_USER, &format!("{key}\\{THIS_BOOT}"), "Secret").unwrap().as_deref(),
			Some(record.secret.as_str())
		);
		assert_eq!(store.records(), vec![record]);
	}

	#[test]
	fn a_secret_left_on_disk_beside_the_volatile_one_is_still_marked_on_disk_until_it_is_gone() {
		let (_guard, store) = test_store("both-secrets");
		let record = live_record("E3-M6");
		store.create(&record).unwrap();
		let key = format!("{}\\Records\\E3-M6", store.base);
		// A move cut short after its write and before its delete leaves both.
		create_and_write(HKEY_CURRENT_USER, &key, &[("Secret", record.secret.clone())]).unwrap();
		let read = store.records();
		assert_eq!(read[0].secret, record.secret);
		assert!(read[0].secret_on_disk, "the volatile value doesn't hide the one on disk");
		assert!(store.update_if_match("E3-M6", "ns-alpha", &read[0]).unwrap());
		assert_eq!(read_registry_text(HKEY_CURRENT_USER, &key, "Secret").unwrap(), None);
		assert_eq!(store.records(), vec![record]);
	}

	#[test]
	fn a_pool_is_kept_and_changed_in_place_its_processors_gone_when_it_names_none() {
		let (_guard, store) = test_store("pools");
		let app = "chopin-0a1b2c3d";
		let pool = |memory_mib, cpus, shared| Pool { memory_mib, cpus, shared };
		store.save_pool(app, pool(6144, Some(4), false)).unwrap();
		assert_eq!(store.pools(), [(app.to_string(), pool(6144, Some(4), false))]);
		store.save_pool(app, pool(8192, None, true)).unwrap();
		assert_eq!(store.pools(), [(app.to_string(), pool(8192, None, true))]);
		// A pool kept by a helper that didn't know of a shared budget doesn't share one.
		let key = HSTRING::from(format!("{}\\Pools\\{app}", store.base));
		assert_eq!(unsafe { RegDeleteKeyValueW(HKEY_CURRENT_USER, &key, &HSTRING::from("Shared")) }, ERROR_SUCCESS);
		assert_eq!(store.pools(), [(app.to_string(), pool(8192, None, false))]);
		// Only a Chopin's app id is read back as a pool.
		create_and_write(HKEY_CURRENT_USER, &format!("{}\\Pools\\other", store.base), &[("MemoryMib", "1".into())])
			.unwrap();
		assert_eq!(store.pools().len(), 1);
	}
}
