//! What the helper does to Windows, for `Helper`.

use std::sync::mpsc;
use std::time::Duration;

use windows::core::{GUID, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{LocalFree, ERROR_SUCCESS, HLOCAL};
use windows::Win32::NetworkManagement::IpHelper::{
	GetExtendedTcpTable, SetSessionCompartmentId, MIB_TCPROW_OWNER_PID, MIB_TCPTABLE_OWNER_PID, MIB_TCP_STATE_LISTEN,
	TCP_TABLE_OWNER_PID_LISTENER,
};
use windows::Win32::NetworkManagement::Ndis::NET_IF_COMPARTMENT_ID;
use windows::Win32::Networking::WinSock::AF_INET;
use windows::Win32::System::Com::CoCreateGuid;
use windows::Win32::System::HostComputeNetwork::{
	HcnCloseNamespace, HcnCreateNamespace, HcnDeleteNamespace, HcnQueryNamespaceProperties,
};
use windows::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_SZ};
use windows::Win32::System::RemoteDesktop::{
	WTSEnumerateSessionsW, WTSFreeMemory, WTSQuerySessionInformationW, WTSUserName, WTS_CURRENT_SERVER_HANDLE,
	WTS_SESSION_INFOW,
};

use super::relay::Relays;
use super::sid::process_user;
use super::store::RegistryStore;
use crate::helper::{Deleted, Marker, Platform, Record, Store};

/// Where Windows records, under the caller's SID, the agent accounts it made and for which app.
const AGENT_USERS: &str = "SYSTEM\\CurrentControlSet\\Services\\IsolationSession\\Data2\\Users";

/// How long a detach waits for a namespace's deletion before leaving it to the background: Windows
/// blocks it until every connection made in the namespace has left TIME_WAIT, minutes at most.
const DELETE_WAIT_MS: u64 = 2_000;

pub struct WindowsPlatform {
	relays: Relays,
	/// Namespaces being deleted in the background.
	deleting: std::sync::Arc<std::sync::Mutex<std::collections::HashSet<String>>>,
}

impl WindowsPlatform {
	pub fn new() -> WindowsPlatform {
		WindowsPlatform { relays: Relays::default(), deleting: Default::default() }
	}
}

fn registry_text(key: &str, value: &str) -> Option<String> {
	let mut buffer = vec![0u16; 512];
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
	if status != ERROR_SUCCESS {
		return None;
	}
	let length = (size as usize / 2).saturating_sub(1);
	Some(String::from_utf16_lossy(&buffer[..length.min(buffer.len())]))
}

fn guid(text: &str) -> Result<GUID, String> {
	let hex: String = text.chars().filter(|c| c.is_ascii_hexdigit()).collect();
	u128::from_str_radix(&hex, 16).map(GUID::from_u128).map_err(|_| format!("{text} isn't a namespace id."))
}

fn hcn_error(error: windows::core::Error, record: PWSTR) -> String {
	let said = unsafe { record.to_string().unwrap_or_default() };
	if !record.is_null() {
		unsafe {
			let _ = LocalFree(Some(HLOCAL(record.0.cast())));
		}
	}
	format!("{error} {said}").trim().to_string()
}

/// The user whose process listens on 127.0.0.1:`port` in the host's own compartment.
pub fn listener_user(port: u16) -> Option<String> {
	let mut size = 0u32;
	unsafe {
		let _ = GetExtendedTcpTable(None, &mut size, false, AF_INET.0 as u32, TCP_TABLE_OWNER_PID_LISTENER, 0);
		let mut buffer = vec![0u8; size as usize + 1024];
		size = buffer.len() as u32;
		if GetExtendedTcpTable(
			Some(buffer.as_mut_ptr().cast()),
			&mut size,
			false,
			AF_INET.0 as u32,
			TCP_TABLE_OWNER_PID_LISTENER,
			0,
		) != 0
		{
			return None;
		}
		let table = &*(buffer.as_ptr() as *const MIB_TCPTABLE_OWNER_PID);
		let rows: &[MIB_TCPROW_OWNER_PID] =
			std::slice::from_raw_parts(table.table.as_ptr(), table.dwNumEntries as usize);
		let loopback = u32::from_ne_bytes([127, 0, 0, 1]);
		let row = rows.iter().find(|row| {
			row.dwState == MIB_TCP_STATE_LISTEN.0 as u32
				&& u16::from_be(row.dwLocalPort as u16) == port
				&& row.dwLocalAddr == loopback
		})?;
		process_user(row.dwOwningPid)
	}
}

impl Platform for WindowsPlatform {
	fn marker(&self, owner: &str, agent: &str) -> Option<Marker> {
		let key = format!("{AGENT_USERS}\\{owner}\\AgentUsers\\{agent}");
		Some(Marker { registration_id: registry_text(&key, "RegistrationId")?, sid: registry_text(&key, "SID") })
	}

	fn sessions_of(&self, agent: &str) -> Vec<u32> {
		let mut found = Vec::new();
		unsafe {
			let mut info: *mut WTS_SESSION_INFOW = std::ptr::null_mut();
			let mut count = 0u32;
			if WTSEnumerateSessionsW(Some(WTS_CURRENT_SERVER_HANDLE), 0, 1, &mut info, &mut count).is_err() {
				return found;
			}
			for session in std::slice::from_raw_parts(info, count as usize) {
				let mut name = PWSTR::null();
				let mut bytes = 0u32;
				if WTSQuerySessionInformationW(
					Some(WTS_CURRENT_SERVER_HANDLE),
					session.SessionId,
					WTSUserName,
					&mut name,
					&mut bytes,
				)
				.is_ok()
				{
					if name.to_string().is_ok_and(|user| user.eq_ignore_ascii_case(agent)) {
						found.push(session.SessionId);
					}
					WTSFreeMemory(name.0.cast());
				}
			}
			WTSFreeMemory(info.cast());
		}
		found
	}

	fn listener_owner(&self, port: u16) -> Option<String> {
		listener_user(port)
	}

	fn new_namespace_id(&self) -> String {
		let id = unsafe { CoCreateGuid() }.unwrap_or_else(|_| GUID::from_u128(random_u128()));
		format!("{:032x}", id.to_u128())
	}

	fn create_compartment(&self, id: &str) -> Result<u32, String> {
		let id = guid(id)?;
		let settings = HSTRING::from(r#"{"SchemaVersion":{"Major":2,"Minor":0},"Type":"Host","ReadyOnCreate":true}"#);
		let mut namespace = std::ptr::null_mut();
		let mut record = PWSTR::null();
		unsafe {
			HcnCreateNamespace(&id, &settings, &mut namespace, Some(&mut record)).map_err(|e| hcn_error(e, record))?;
			let mut properties = PWSTR::null();
			let mut record = PWSTR::null();
			let queried = HcnQueryNamespaceProperties(namespace, PCWSTR::null(), &mut properties, Some(&mut record));
			let _ = HcnCloseNamespace(namespace);
			queried.map_err(|e| hcn_error(e, record))?;
			let text = properties.to_string().unwrap_or_default();
			let _ = LocalFree(Some(HLOCAL(properties.0.cast())));
			let value: serde_json::Value =
				serde_json::from_str(&text).map_err(|_| format!("Windows said of the namespace: {text}"))?;
			value["CompartmentId"]
				.as_u64()
				.map(|c| c as u32)
				.ok_or_else(|| format!("Windows gave the namespace no compartment: {text}"))
		}
	}

	fn delete_compartment(&self, record: &Record) -> Result<Deleted, String> {
		let id = guid(&record.namespace)?;
		{
			let Ok(mut deleting) = self.deleting.lock() else { return Err("The helper's lock is broken.".into()) };
			if !deleting.insert(record.namespace.clone()) {
				return Ok(Deleted::Later);
			}
		}
		let (done, waited) = mpsc::channel();
		let late = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
		let (record, deleting, gave_up) = (record.clone(), self.deleting.clone(), late.clone());
		std::thread::spawn(move || {
			let mut said = PWSTR::null();
			let result = unsafe { HcnDeleteNamespace(&id, Some(&mut said)) }.map_err(|e| hcn_error(e, said));
			// A namespace already gone is as good as deleted.
			let deleted = result
				.as_ref()
				.map_or_else(|e| e.contains("0x803B0011") || e.to_lowercase().contains("not found"), |()| true);
			if let Ok(mut deleting) = deleting.lock() {
				deleting.remove(&record.namespace);
			}
			let still_waited = done.send(result).is_ok() && !gave_up.load(std::sync::atomic::Ordering::SeqCst);
			if deleted && !still_waited {
				let current = RegistryStore.records().into_iter().find(|r| r.agent == record.agent);
				if current.is_some_and(|r| r.namespace == record.namespace) {
					RegistryStore.remove(&record.agent);
				}
			}
		});
		match waited.recv_timeout(Duration::from_millis(DELETE_WAIT_MS)) {
			Ok(Ok(())) => Ok(Deleted::Now),
			Ok(Err(error)) if error.contains("0x803B0011") || error.to_lowercase().contains("not found") => {
				Ok(Deleted::Now)
			}
			Ok(Err(error)) => Err(error),
			Err(_) => {
				late.store(true, std::sync::atomic::Ordering::SeqCst);
				Ok(Deleted::Later)
			}
		}
	}

	fn set_session_compartment(&self, session: u32, compartment: u32) -> Result<(), String> {
		let status = unsafe { SetSessionCompartmentId(session, NET_IF_COMPARTMENT_ID(compartment)) };
		if status == ERROR_SUCCESS {
			Ok(())
		} else {
			Err(format!("Windows couldn't set session {session}'s network ({}).", status.0))
		}
	}

	fn start_relay(&self, compartment: u32, port: u16, secret: &str, owner: &str) -> Result<(), String> {
		self.relays.start(compartment, port, secret, owner)
	}

	fn stop_relay(&self, compartment: u32) {
		self.relays.stop(compartment);
	}

	fn group_sid(&self, name: &str) -> Option<String> {
		super::groups::sid_of(name)
	}

	fn create_group(&self, name: &str) -> Result<String, String> {
		super::groups::create(name)
	}

	fn add_member(&self, group: &str, member: &str) -> Result<(), String> {
		super::groups::add(group, member)
	}

	fn remove_member(&self, group: &str, member: &str) -> Result<(), String> {
		super::groups::remove(group, member)
	}

	fn delete_group(&self, name: &str) -> Result<(), String> {
		super::groups::delete(name)
	}

	fn enforce_endpoints(&self, agents: &[crate::endpoints::Agent], gone: &[String]) -> Result<(), String> {
		super::endpoints::enforce(agents, gone)
	}
}

/// 128 random bits from the standard library's per-process random keys, if CoCreateGuid fails.
fn random_u128() -> u128 {
	use std::hash::{BuildHasher, RandomState};
	let half = || RandomState::new().hash_one(std::time::SystemTime::now()) as u128;
	(half() << 64) | half()
}
