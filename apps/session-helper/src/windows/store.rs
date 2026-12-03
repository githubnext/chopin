//! The helper's own state, under `HKLM\SOFTWARE\Chopin\SessionHelper`, which only SYSTEM and
//! Administrators may change: the owner recorded at install, and a key per session it holds.

use windows::core::{HSTRING, PCWSTR};
use windows::Win32::Foundation::ERROR_SUCCESS;
use windows::Win32::System::Registry::{
	RegCloseKey, RegCreateKeyExW, RegDeleteTreeW, RegEnumKeyExW, RegGetValueW, RegOpenKeyExW, RegSetValueExW, HKEY,
	HKEY_LOCAL_MACHINE, KEY_ALL_ACCESS, KEY_READ, REG_OPTION_NON_VOLATILE, REG_SZ, RRF_RT_REG_SZ,
};

use super::STATE_KEY;
use crate::helper::{Group, Record, Store};
use crate::request::agent_name;

fn records_key() -> String {
	format!("{STATE_KEY}\\Records")
}

fn groups_key() -> String {
	format!("{STATE_KEY}\\Groups")
}

/// The names of the subkeys of `key`.
fn subkeys(key: &str) -> Vec<String> {
	let mut names = Vec::new();
	unsafe {
		let mut handle = HKEY::default();
		if RegOpenKeyExW(HKEY_LOCAL_MACHINE, &HSTRING::from(key), None, KEY_READ, &mut handle) != ERROR_SUCCESS {
			return names;
		}
		for index in 0.. {
			let mut name = [0u16; 128];
			let mut length = name.len() as u32;
			if RegEnumKeyExW(
				handle,
				index,
				Some(windows::core::PWSTR(name.as_mut_ptr())),
				&mut length,
				None,
				None,
				None,
				None,
			) != ERROR_SUCCESS
			{
				break;
			}
			names.push(String::from_utf16_lossy(&name[..length as usize]));
		}
		let _ = RegCloseKey(handle);
	}
	names
}

fn delete_key(key: &str) {
	unsafe {
		let _ = RegDeleteTreeW(HKEY_LOCAL_MACHINE, &HSTRING::from(key));
		let _ = windows::Win32::System::Registry::RegDeleteKeyW(HKEY_LOCAL_MACHINE, &HSTRING::from(key));
	}
}

fn text(key: &str, value: &str) -> Option<String> {
	let mut buffer = vec![0u16; 1024];
	let mut size = (buffer.len() * 2) as u32;
	let status = unsafe {
		RegGetValueW(
			HKEY_LOCAL_MACHINE,
			&HSTRING::from(key),
			&HSTRING::from(value),
			RRF_RT_REG_SZ,
			None,
			Some(buffer.as_mut_ptr().cast()),
			Some(&mut size),
		)
	};
	(status == ERROR_SUCCESS).then(|| String::from_utf16_lossy(&buffer[..(size as usize / 2).saturating_sub(1)]))
}

fn write(key: &str, values: &[(&str, String)]) -> Result<(), String> {
	let mut handle = HKEY::default();
	unsafe {
		let status = RegCreateKeyExW(
			HKEY_LOCAL_MACHINE,
			&HSTRING::from(key),
			None,
			PCWSTR::null(),
			REG_OPTION_NON_VOLATILE,
			KEY_ALL_ACCESS,
			None,
			&mut handle,
			None,
		);
		if status != ERROR_SUCCESS {
			return Err(format!("The helper couldn't write its state ({}).", status.0));
		}
		for (name, value) in values {
			let wide: Vec<u16> = value.encode_utf16().chain(std::iter::once(0)).collect();
			let bytes = std::slice::from_raw_parts(wide.as_ptr().cast::<u8>(), wide.len() * 2);
			let _ = RegSetValueExW(handle, &HSTRING::from(*name), None, REG_SZ, Some(bytes));
		}
		let _ = RegCloseKey(handle);
	}
	Ok(())
}

/// The SID of the person the helper was installed for.
pub fn owner() -> Option<String> {
	text(STATE_KEY, "Owner").filter(|sid| sid.starts_with("S-1-5-21-"))
}

pub fn set_owner(sid: &str) -> Result<(), String> {
	write(STATE_KEY, &[("Owner", sid.to_string())])
}

pub fn forget_all() {
	unsafe {
		let _ = RegDeleteTreeW(HKEY_LOCAL_MACHINE, &HSTRING::from(STATE_KEY));
		let _ = windows::Win32::System::Registry::RegDeleteKeyW(HKEY_LOCAL_MACHINE, &HSTRING::from(STATE_KEY));
	}
}

pub struct RegistryStore;

impl Store for RegistryStore {
	fn records(&self) -> Vec<Record> {
		let mut names = Vec::new();
		unsafe {
			let mut handle = HKEY::default();
			if RegOpenKeyExW(HKEY_LOCAL_MACHINE, &HSTRING::from(records_key()), None, KEY_READ, &mut handle)
				!= ERROR_SUCCESS
			{
				return Vec::new();
			}
			for index in 0.. {
				let mut name = [0u16; 64];
				let mut length = name.len() as u32;
				if RegEnumKeyExW(
					handle,
					index,
					Some(windows::core::PWSTR(name.as_mut_ptr())),
					&mut length,
					None,
					None,
					None,
					None,
				) != ERROR_SUCCESS
				{
					break;
				}
				names.push(String::from_utf16_lossy(&name[..length as usize]));
			}
			let _ = RegCloseKey(handle);
		}
		names
			.into_iter()
			.filter(|name| agent_name(name))
			.filter_map(|agent| {
				let key = format!("{}\\{agent}", records_key());
				let number = |value: &str| text(&key, value).and_then(|v| v.parse::<u32>().ok());
				Some(Record {
					owner: text(&key, "Owner")?,
					app_id: text(&key, "AppId")?,
					proxy_port: u16::try_from(number("ProxyPort")?).ok()?,
					secret: text(&key, "Secret")?,
					namespace: text(&key, "Namespace")?,
					session: number("Session")?,
					sid: text(&key, "Sid"),
					ended: text(&key, "Ended"),
					compartment: number("Compartment"),
					deleting: text(&key, "Deleting").is_some_and(|v| v == "1"),
					agent,
				})
			})
			.collect()
	}

	fn save(&self, record: &Record) {
		let key = format!("{}\\{}", records_key(), record.agent);
		let mut values = vec![
			("Owner", record.owner.clone()),
			("AppId", record.app_id.clone()),
			("ProxyPort", record.proxy_port.to_string()),
			("Secret", record.secret.clone()),
			("Namespace", record.namespace.clone()),
			("Session", record.session.to_string()),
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
		if record.deleting {
			values.push(("Deleting", "1".to_string()));
		}
		let _ = write(&key, &values);
	}

	fn groups(&self) -> Vec<Group> {
		subkeys(&groups_key())
			.into_iter()
			.filter(|name| name.starts_with("chopin-"))
			.filter_map(|name| {
				let key = format!("{}\\{name}", groups_key());
				let pairs = |value: &str| -> Vec<(String, String)> {
					text(&key, value)
						.unwrap_or_default()
						.split(';')
						.filter_map(|pair| pair.split_once('='))
						.map(|(agent, sid)| (agent.to_string(), sid.to_string()))
						.collect()
				};
				Some(Group { owner: text(&key, "Owner")?, members: pairs("Members"), leaving: pairs("Leaving"), name })
			})
			.collect()
	}

	fn save_group(&self, group: &Group) {
		let pairs = |list: &[(String, String)]| {
			list.iter().map(|(agent, sid)| format!("{agent}={sid}")).collect::<Vec<_>>().join(";")
		};
		let _ = write(
			&format!("{}\\{}", groups_key(), group.name),
			&[("Owner", group.owner.clone()), ("Members", pairs(&group.members)), ("Leaving", pairs(&group.leaving))],
		);
	}

	fn remove_group(&self, name: &str) {
		if name.starts_with("chopin-") {
			delete_key(&format!("{}\\{name}", groups_key()));
		}
	}

	fn remove(&self, agent: &str) {
		if agent_name(agent) {
			unsafe {
				let _ = RegDeleteTreeW(HKEY_LOCAL_MACHINE, &HSTRING::from(format!("{}\\{agent}", records_key())));
				let _ = windows::Win32::System::Registry::RegDeleteKeyW(
					HKEY_LOCAL_MACHINE,
					&HSTRING::from(format!("{}\\{agent}", records_key())),
				);
			}
		}
	}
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
		let mut descriptor = PSECURITY_DESCRIPTOR::default();
		let made = ConvertStringSecurityDescriptorToSecurityDescriptorW(
			&HSTRING::from("D:P(A;OICI;KA;;;SY)(A;OICI;KA;;;BA)"),
			SDDL_REVISION_1,
			&mut descriptor,
			None,
		);
		let status = if made.is_ok() {
			RegSetKeySecurity(handle, DACL_SECURITY_INFORMATION, descriptor)
		} else {
			windows::Win32::Foundation::ERROR_INVALID_PARAMETER
		};
		let _ = windows::Win32::Foundation::LocalFree(Some(windows::Win32::Foundation::HLOCAL(descriptor.0)));
		let _ = RegCloseKey(handle);
		if status != ERROR_SUCCESS {
			return Err(format!("The helper couldn't protect its state ({}).", status.0));
		}
	}
	Ok(())
}
