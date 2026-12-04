//! What a launch's account may register on the machine that would outlive it, and the logons that
//! would let any of it run as that account.
//!
//! - Prevented: every agent account Windows makes for a launch is in BUILTIN\Agent Users, which is
//!   refused the batch and service logons (`deny_logons`), so no scheduled task with stored or S4U
//!   credentials, and no service, runs as one. A task that runs only while its account is signed in
//!   uses the launch's own session: its programs are the launch's, which its job holds or ends. The
//!   refusal stays when the helper is uninstalled: taking it back would only weaken the machine.
//! - Swept: once a launch has ended, every scheduled task its account owns or runs as, and every
//!   task folder it owns that is empty then, every WMI event subscription it created (filters,
//!   consumers and their bindings), every service that runs as it, and every firewall rule it owns,
//!   go (`remove`). Its account is usually gone by then: Windows keeps an owner as its SID, which
//!   never names another account, and a service's account, or a task's, as its name, which is
//!   matched only while no other account has it (`is_launch`). Its Run keys and startup folder go
//!   with its profile, which Windows deletes with the account.

use std::mem::size_of;

use windows::core::{w, Interface, BSTR, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
	LocalFree, ERROR_INSUFFICIENT_BUFFER, ERROR_MORE_DATA, ERROR_SERVICE_DOES_NOT_EXIST,
	ERROR_SERVICE_MARKED_FOR_DELETE, HLOCAL,
};
use windows::Win32::NetworkManagement::WindowsFirewall::{INetFwPolicy2, INetFwRule3, NetFwPolicy2};
use windows::Win32::Security::Authentication::Identity::{
	LsaAddAccountRights, LsaClose, LsaNtStatusToWinError, LsaOpenPolicy, LsaRemoveAccountRights, LSA_HANDLE,
	LSA_OBJECT_ATTRIBUTES, LSA_UNICODE_STRING, POLICY_CREATE_ACCOUNT, POLICY_LOOKUP_NAMES,
};
use windows::Win32::Security::Authorization::{ConvertSidToStringSidW, ConvertStringSidToSidW};
use windows::Win32::Security::{
	GetLengthSid, IsValidSid, LookupAccountNameW, PSID, SECURITY_MAX_SID_SIZE, SID_NAME_USE,
};
use windows::Win32::System::Com::{
	CoCreateInstance, CoInitializeEx, CoSetProxyBlanket, CoUninitialize, IDispatch, CLSCTX_INPROC_SERVER,
	COINIT_MULTITHREADED, EOAC_NONE, RPC_C_AUTHN_LEVEL_CALL, RPC_C_IMP_LEVEL_IMPERSONATE, SAFEARRAY,
};
use windows::Win32::System::Ole::{
	IEnumVARIANT, SafeArrayAccessData, SafeArrayGetLBound, SafeArrayGetUBound, SafeArrayUnaccessData,
};
use windows::Win32::System::Rpc::{RPC_C_AUTHN_WINNT, RPC_C_AUTHZ_NONE};
use windows::Win32::System::Services::{
	CloseServiceHandle, ControlService, DeleteService, EnumServicesStatusExW, OpenSCManagerW, OpenServiceW,
	QueryServiceConfigW, ENUM_SERVICE_STATUS_PROCESSW, QUERY_SERVICE_CONFIGW, SC_ENUM_PROCESS_INFO, SC_HANDLE,
	SC_MANAGER_ENUMERATE_SERVICE, SERVICE_CONTROL_STOP, SERVICE_QUERY_CONFIG, SERVICE_STATE_ALL, SERVICE_STATUS,
	SERVICE_STOP, SERVICE_WIN32,
};
use windows::Win32::System::SystemInformation::{ComputerNameNetBIOS, GetComputerNameExW};
use windows::Win32::System::TaskScheduler::{ITaskFolder, ITaskService, TaskScheduler, TASK_ENUM_HIDDEN};
use windows::Win32::System::Variant::{VARENUM, VARIANT, VT_ARRAY, VT_BSTR, VT_DISPATCH, VT_UI1};
use windows::Win32::System::Wmi::{
	IWbemLocator, IWbemServices, WbemLocator, WBEM_FLAG_FORWARD_ONLY, WBEM_FLAG_RETURN_IMMEDIATELY, WBEM_S_TIMEDOUT,
};

/// The logons refused to launch accounts: as a batch job, which a scheduled task with stored or S4U
/// credentials needs, and as a service.
pub const DENIED: [&str; 2] = ["SeDenyBatchLogonRight", "SeDenyServiceLogonRight"];

/// `DELETE`, which deleting a service needs.
const DELETE: u32 = 0x0001_0000;

/// `OWNER_SECURITY_INFORMATION`, for a task's or a folder's owner.
const OWNER: i32 = 0x1;

/// How long WMI may take to answer for each subscription it lists, so a stalled WMI never holds the
/// helper's shutdown.
const WMI_WAIT_MS: i32 = 30_000;

/// What Windows writes into memory it asks for: a string a pointer may hold, and structs out of a
/// buffer it filled. Every Win32 answer here is read through these.
mod read {
	use std::mem::size_of;

	use windows::core::PWSTR;

	/// The text a Win32 string pointer holds; none for a null one.
	pub fn text(at: PWSTR) -> Option<String> {
		if at.is_null() {
			None
		} else {
			unsafe { at.to_string() }.ok()
		}
	}

	/// Memory for Windows to fill, aligned for any struct it writes there.
	pub struct Buffer(Vec<u64>);

	impl Buffer {
		pub fn new(bytes: usize) -> Buffer {
			Buffer(vec![0; bytes.div_ceil(size_of::<u64>()).max(1)])
		}

		pub fn len(&self) -> usize {
			self.0.len() * size_of::<u64>()
		}

		pub fn bytes(&mut self) -> &mut [u8] {
			let len = self.len();
			unsafe { std::slice::from_raw_parts_mut(self.0.as_mut_ptr().cast(), len) }
		}

		pub fn as_mut_ptr<T>(&mut self) -> *mut T {
			self.0.as_mut_ptr().cast()
		}

		/// The first `count` structs of `T` Windows wrote, where it holds that many.
		pub fn entries<T>(&self, count: usize) -> Option<&[T]> {
			(count.checked_mul(size_of::<T>())? <= self.len())
				.then(|| unsafe { std::slice::from_raw_parts(self.0.as_ptr().cast(), count) })
		}

		/// The struct of `T` Windows wrote at its start, where it holds one.
		pub fn first<T>(&self) -> Option<&T> {
			self.entries(1).map(|all| &all[0])
		}
	}
}

/// Refuses the account or group `sid` every logon in `DENIED`. Done already is done.
pub fn deny_logons(sid: &str) -> Result<(), String> {
	rights(sid, &DENIED, true)
}

/// Gives the account or group `sid` back the logons `deny_logons` refused it.
#[cfg(test)]
pub fn allow_logons(sid: &str) -> Result<(), String> {
	rights(sid, &DENIED, false)
}

/// Gives the account or group `sid` the rights `names`, or, without `add`, takes them back.
fn rights(sid: &str, names: &[&str], add: bool) -> Result<(), String> {
	let names_said = names.join(", ");
	let mut psid = PSID::default();
	unsafe { ConvertStringSidToSidW(&HSTRING::from(sid), &mut psid) }.map_err(|e| format!("{sid} isn't a SID: {e}"))?;
	let wide: Vec<Vec<u16>> = names.iter().map(|name| name.encode_utf16().collect()).collect();
	let strings: Vec<LSA_UNICODE_STRING> = wide
		.iter()
		.map(|name| LSA_UNICODE_STRING {
			Length: (name.len() * 2) as u16,
			MaximumLength: (name.len() * 2) as u16,
			Buffer: PWSTR(name.as_ptr() as *mut u16),
		})
		.collect();
	let mut policy = LSA_HANDLE::default();
	let attributes = LSA_OBJECT_ATTRIBUTES::default();
	let result = unsafe {
		let opened =
			LsaOpenPolicy(None, &attributes, (POLICY_CREATE_ACCOUNT | POLICY_LOOKUP_NAMES) as u32, &mut policy);
		if opened.is_err() {
			let _ = LocalFree(Some(HLOCAL(psid.0)));
			return Err(format!("Windows wouldn't open its logon policy ({}).", LsaNtStatusToWinError(opened)));
		}
		let changed = if add {
			LsaAddAccountRights(policy, psid, &strings)
		} else {
			LsaRemoveAccountRights(policy, psid, false, Some(&strings))
		};
		let _ = LsaClose(policy);
		let _ = LocalFree(Some(HLOCAL(psid.0)));
		changed
	};
	if result.is_err() {
		return Err(format!(
			"Windows wouldn't {} {sid} {names_said} ({}).",
			if add { "give" } else { "take back from" },
			unsafe { LsaNtStatusToWinError(result) }
		));
	}
	Ok(())
}

/// Removes everything of the account `sid`, named `agent`, a launch's, that this module sweeps, on a
/// thread of its own in COM's multithreaded apartment. Every kind is tried; the failures, if any,
/// are said together.
pub fn remove(sid: &str, agent: &str) -> Result<(), String> {
	let launch = Launch { sid: sid.to_string(), agent: agent.to_string(), computer: computer() };
	std::thread::Builder::new()
		.name("launch-leftovers".into())
		.spawn(move || {
			let initialized = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
			let mut failed = Vec::new();
			for (what, result) in [
				("scheduled tasks", tasks(&launch)),
				("WMI event subscriptions", subscriptions(&launch)),
				("services", services(&launch)),
				("firewall rules", firewall_rules(&launch)),
			] {
				if let Err(error) = result {
					failed.push(format!("{what}: {error}"));
				}
			}
			if initialized {
				unsafe { CoUninitialize() };
			}
			if failed.is_empty() {
				Ok(())
			} else {
				Err(format!(
					"Windows wouldn't remove all {} ({}) left: {}",
					launch.agent,
					launch.sid,
					failed.join("; ")
				))
			}
		})
		.map_err(|e| format!("The helper couldn't start removing what a launch left: {e}"))?
		.join()
		.map_err(|_| "Removing what a launch left stopped unexpectedly.".to_string())?
}

/// The launch account a sweep is for: its SID, its name, and this computer's name, which a local
/// account's full name starts with.
struct Launch {
	sid: String,
	agent: String,
	computer: Option<String>,
}

/// This computer's NetBIOS name, as `<computer>\<account>` names a local account.
fn computer() -> Option<String> {
	let mut size = 0u32;
	unsafe {
		let _ = GetComputerNameExW(ComputerNameNetBIOS, None, &mut size);
		let mut name = vec![0u16; size.max(1) as usize];
		GetComputerNameExW(ComputerNameNetBIOS, Some(PWSTR(name.as_mut_ptr())), &mut size).ok()?;
		Some(String::from_utf16_lossy(&name[..size as usize]))
	}
}

/// Whether `account`, as Windows names a principal (a SID, `<computer>\name`, `.\name` or a name),
/// is the launch's: its SID; or its name as a local account's, where that name names no account any
/// more, the launch's having gone, or still names it. Never another account of the same name.
fn is_launch(account: &str, launch: &Launch) -> bool {
	let account = account.trim();
	if account.is_empty() {
		return false;
	}
	if account.starts_with("S-1-") {
		return account.eq_ignore_ascii_case(&launch.sid);
	}
	let (place, name) = match account.split_once('\\') {
		Some((place, name)) => (Some(place), name),
		None => (None, account),
	};
	let local = place.is_none_or(|place| {
		place == "." || launch.computer.as_deref().is_some_and(|computer| place.eq_ignore_ascii_case(computer))
	});
	if !local || !name.eq_ignore_ascii_case(&launch.agent) {
		return false;
	}
	// The local account of that name, never a domain's.
	let local_name = match &launch.computer {
		Some(computer) => format!("{computer}\\{name}"),
		None => name.to_string(),
	};
	match sid_of(&local_name) {
		None => true,
		Some(found) => found.eq_ignore_ascii_case(&launch.sid),
	}
}

/// The SID Windows gives the account `name`, if any account has it.
fn sid_of(name: &str) -> Option<String> {
	let name = HSTRING::from(name);
	let mut size = 0u32;
	let mut domain_size = 0u32;
	let mut kind = SID_NAME_USE::default();
	unsafe {
		let _ = LookupAccountNameW(PCWSTR::null(), &name, None, &mut size, None, &mut domain_size, &mut kind);
		if size == 0 {
			return None;
		}
		let mut sid = read::Buffer::new(size as usize);
		let mut domain = vec![0u16; domain_size.max(1) as usize];
		LookupAccountNameW(
			PCWSTR::null(),
			&name,
			Some(PSID(sid.as_mut_ptr())),
			&mut size,
			Some(PWSTR(domain.as_mut_ptr())),
			&mut domain_size,
			&mut kind,
		)
		.ok()?;
		sid_text(sid.bytes())
	}
}

/// The text of a SID held in `bytes`, where they hold a whole, valid one.
fn sid_text(bytes: &mut [u8]) -> Option<String> {
	// Revision 1, then the count of sub-authorities, the authority's six bytes, and four for each.
	if bytes.len() < 8 || bytes[0] != 1 || bytes.len() < 8 + 4 * usize::from(bytes[1]) {
		return None;
	}
	let sid = PSID(bytes.as_mut_ptr().cast());
	unsafe {
		if !IsValidSid(sid).as_bool() || GetLengthSid(sid) as usize > bytes.len() {
			return None;
		}
		let mut text = PWSTR::null();
		ConvertSidToStringSidW(sid, &mut text).ok()?;
		let value = read::text(text);
		if !text.is_null() {
			let _ = LocalFree(Some(HLOCAL(text.0.cast())));
		}
		value
	}
}

/// The owner an SDDL security descriptor names (`O:<sid>`), as its SID or alias.
fn owner_of(sddl: &str) -> Option<&str> {
	let owner = sddl.strip_prefix("O:")?;
	let end = ["G:", "D:", "S:"].iter().filter_map(|next| owner.find(next)).min().unwrap_or(owner.len());
	Some(&owner[..end])
}

/// The text of the BSTR a VARIANT holds, if it holds one.
fn variant_text(value: &VARIANT) -> Option<String> {
	unsafe {
		let inner = &value.Anonymous.Anonymous;
		// The VARIANT keeps its BSTR: read here, freed with it.
		(inner.vt == VT_BSTR).then(|| inner.Anonymous.bstrVal.to_string())
	}
}

/// Deletes every scheduled task, in every folder, that the launch owns or runs as, and every
/// folder it owns that holds nothing then.
fn tasks(launch: &Launch) -> Result<(), String> {
	unsafe {
		let service: ITaskService =
			CoCreateInstance(&TaskScheduler, None, CLSCTX_INPROC_SERVER).map_err(|e| e.to_string())?;
		let none = VARIANT::default();
		service.Connect(&none, &none, &none, &none).map_err(|e| e.to_string())?;
		let root = service.GetFolder(&BSTR::from("\\")).map_err(|e| e.to_string())?;
		tasks_in(&root, launch).map(|_| ())
	}
}

/// `tasks`, in `folder`; answers whether it holds nothing now.
unsafe fn tasks_in(folder: &ITaskFolder, launch: &Launch) -> Result<bool, String> {
	unsafe {
		let tasks = folder.GetTasks(TASK_ENUM_HIDDEN.0).map_err(|e| e.to_string())?;
		let count = tasks.Count().map_err(|e| e.to_string())?;
		let mut theirs = Vec::new();
		for index in 1..=count {
			// A task Windows can't read, its image corrupt, runs as no one.
			let Ok(task) = tasks.get_Item(&VARIANT::from(index)) else { continue };
			let Ok(name) = task.Name() else { continue };
			// Its owner, kept as a SID, which outlives the account; else whom it runs as.
			let owned = task
				.GetSecurityDescriptor(OWNER)
				.ok()
				.is_some_and(|sddl| owner_of(&sddl.to_string()).is_some_and(|owner| is_launch(owner, launch)));
			let runs_as = || -> Option<bool> {
				let principal = task.Definition().ok()?.Principal().ok()?;
				let mut user = BSTR::new();
				principal.UserId(&mut user).ok()?;
				Some(is_launch(&user.to_string(), launch))
			};
			if owned || runs_as().unwrap_or(false) {
				theirs.push(name);
			}
		}
		for name in &theirs {
			folder.DeleteTask(name, 0).map_err(|e| format!("{name}: {e}"))?;
		}
		let folders = folder.GetFolders(0).map_err(|e| e.to_string())?;
		let mut kept = (count as usize) - theirs.len();
		for index in 1..=folders.Count().map_err(|e| e.to_string())? {
			let inner = folders.get_Item(&VARIANT::from(index)).map_err(|e| e.to_string())?;
			let empty = tasks_in(&inner, launch)?;
			let owned = inner
				.GetSecurityDescriptor(OWNER)
				.ok()
				.is_some_and(|sddl| owner_of(&sddl.to_string()).is_some_and(|owner| is_launch(owner, launch)));
			if empty && owned {
				let name = inner.Name().map_err(|e| e.to_string())?;
				folder.DeleteFolder(&name, 0).map_err(|e| format!("{name}: {e}"))?;
			} else {
				kept += 1;
			}
		}
		Ok(kept == 0)
	}
}

/// Deletes every WMI event subscription the launch created: the bindings first, then the consumers
/// and filters they bound.
fn subscriptions(launch: &Launch) -> Result<(), String> {
	unsafe {
		let locator: IWbemLocator =
			CoCreateInstance(&WbemLocator, None, CLSCTX_INPROC_SERVER).map_err(|e| e.to_string())?;
		let services: IWbemServices = locator
			.ConnectServer(
				&BSTR::from("ROOT\\subscription"),
				&BSTR::new(),
				&BSTR::new(),
				&BSTR::new(),
				0,
				&BSTR::new(),
				None,
			)
			.map_err(|e| e.to_string())?;
		CoSetProxyBlanket(
			&services,
			RPC_C_AUTHN_WINNT,
			RPC_C_AUTHZ_NONE,
			PCWSTR::null(),
			RPC_C_AUTHN_LEVEL_CALL,
			RPC_C_IMP_LEVEL_IMPERSONATE,
			None,
			EOAC_NONE,
		)
		.map_err(|e| e.to_string())?;
		for class in ["__FilterToConsumerBinding", "__EventConsumer", "__EventFilter"] {
			let found = services
				.ExecQuery(
					&BSTR::from("WQL"),
					&BSTR::from(format!("SELECT * FROM {class}")),
					WBEM_FLAG_FORWARD_ONLY | WBEM_FLAG_RETURN_IMMEDIATELY,
					None,
				)
				.map_err(|e| e.to_string())?;
			let mut theirs = Vec::new();
			loop {
				let mut objects = [None];
				let mut returned = 0u32;
				let status = found.Next(WMI_WAIT_MS, &mut objects, &mut returned);
				if status.is_err() {
					return Err(windows::core::Error::from_hresult(status).to_string());
				}
				let Some(object) = objects[0].take().filter(|_| returned > 0) else {
					// No answer within the wait is no answer at all.
					if status.0 == WBEM_S_TIMEDOUT.0 {
						return Err(format!("WMI didn't list {class} within {} s.", WMI_WAIT_MS / 1000));
					}
					break;
				};
				let mut creator = VARIANT::default();
				if object.Get(w!("CreatorSID"), 0, &mut creator, None, None).is_err() {
					continue;
				}
				if creator_sid(&creator).is_some_and(|found| found.eq_ignore_ascii_case(&launch.sid)) {
					let mut path = VARIANT::default();
					object.Get(w!("__PATH"), 0, &mut path, None, None).map_err(|e| e.to_string())?;
					theirs.push(variant_text(&path).ok_or_else(|| format!("a {class} of its has no path"))?);
				}
			}
			for path in theirs {
				services
					.DeleteInstance(&BSTR::from(path.as_str()), Default::default(), None, None)
					.map_err(|e| format!("{path}: {e}"))?;
			}
		}
		Ok(())
	}
}

/// The SID WMI keeps as `CreatorSID`, an array of its bytes, where it holds a whole, valid one.
fn creator_sid(value: &VARIANT) -> Option<String> {
	unsafe {
		let inner = &value.Anonymous.Anonymous;
		if inner.vt != VARENUM(VT_ARRAY.0 | VT_UI1.0) {
			return None;
		}
		let array = inner.Anonymous.parray as *const SAFEARRAY;
		if array.is_null() {
			return None;
		}
		let lower = SafeArrayGetLBound(array, 1).ok()?;
		let upper = SafeArrayGetUBound(array, 1).ok()?;
		let count = usize::try_from(i64::from(upper) - i64::from(lower) + 1)
			.ok()
			.filter(|&n| n > 0 && n <= SECURITY_MAX_SID_SIZE as usize)?;
		let mut data = std::ptr::null_mut();
		SafeArrayAccessData(array, &mut data).ok()?;
		if data.is_null() {
			let _ = SafeArrayUnaccessData(array);
			return None;
		}
		let mut bytes = read::Buffer::new(count);
		bytes.bytes()[..count].copy_from_slice(std::slice::from_raw_parts(data as *const u8, count));
		let _ = SafeArrayUnaccessData(array);
		sid_text(&mut bytes.bytes()[..count])
	}
}

struct Sc(SC_HANDLE);
impl Drop for Sc {
	fn drop(&mut self) {
		let _ = unsafe { CloseServiceHandle(self.0) };
	}
}

/// Every service's name Windows lists.
unsafe fn service_names(manager: SC_HANDLE) -> Result<Vec<String>, String> {
	let mut names = Vec::new();
	let mut resume = 0u32;
	let mut buffer = read::Buffer::new(64 * 1024);
	loop {
		let mut needed = 0u32;
		let mut count = 0u32;
		let listed = unsafe {
			EnumServicesStatusExW(
				manager,
				SC_ENUM_PROCESS_INFO,
				SERVICE_WIN32,
				SERVICE_STATE_ALL,
				Some(buffer.bytes()),
				&mut needed,
				&mut count,
				Some(&mut resume),
				PCWSTR::null(),
			)
		};
		let more = match &listed {
			Ok(()) => false,
			Err(error) if error.code() == ERROR_MORE_DATA.to_hresult() => true,
			Err(error) if error.code() == ERROR_INSUFFICIENT_BUFFER.to_hresult() && count == 0 => {
				buffer = read::Buffer::new((needed as usize).max(buffer.len() * 2));
				continue;
			}
			Err(error) => return Err(error.to_string()),
		};
		let entries = buffer
			.entries::<ENUM_SERVICE_STATUS_PROCESSW>(count as usize)
			.ok_or("Windows listed more services than it had room for.")?;
		names.extend(entries.iter().filter_map(|entry| read::text(entry.lpServiceName)));
		if !more {
			return Ok(names);
		}
		if needed as usize > buffer.len() {
			buffer = read::Buffer::new(needed as usize);
		}
	}
}

/// The account the service `service` runs as, if Windows says one.
unsafe fn service_account(service: SC_HANDLE) -> Result<Option<String>, String> {
	let mut size = 0u32;
	let _ = unsafe { QueryServiceConfigW(service, None, 0, &mut size) };
	if (size as usize) < size_of::<QUERY_SERVICE_CONFIGW>() {
		return Err("Windows didn't say how a service runs.".into());
	}
	let mut config = read::Buffer::new(size as usize);
	unsafe { QueryServiceConfigW(service, Some(config.as_mut_ptr()), size, &mut size) }.map_err(|e| e.to_string())?;
	let config = config.first::<QUERY_SERVICE_CONFIGW>().ok_or("Windows's answer about a service was short.")?;
	Ok(read::text(config.lpServiceStartName))
}

/// Stops and deletes every service that runs as the launch.
fn services(launch: &Launch) -> Result<(), String> {
	unsafe {
		let manager = Sc(OpenSCManagerW(None, None, SC_MANAGER_ENUMERATE_SERVICE).map_err(|e| e.to_string())?);
		for name in service_names(manager.0)? {
			let wide = HSTRING::from(name.as_str());
			// Read first, as any service may be; changed only once it is the launch's. One that went
			// since Windows listed it is no one's.
			let service = match OpenServiceW(manager.0, &wide, SERVICE_QUERY_CONFIG) {
				Ok(service) => Sc(service),
				Err(error) if error.code() == ERROR_SERVICE_DOES_NOT_EXIST.to_hresult() => continue,
				Err(error) => return Err(format!("{name}: {error}")),
			};
			let account = service_account(service.0).map_err(|e| format!("{name}: {e}"))?;
			if !account.is_some_and(|account| is_launch(&account, launch)) {
				continue;
			}
			let service =
				Sc(OpenServiceW(manager.0, &wide, SERVICE_STOP | DELETE).map_err(|e| format!("{name}: {e}"))?);
			let mut status = SERVICE_STATUS::default();
			let _ = ControlService(service.0, SERVICE_CONTROL_STOP, &mut status);
			// Deleted already, and going once it stops, is done.
			match DeleteService(service.0) {
				Err(error) if error.code() != ERROR_SERVICE_MARKED_FOR_DELETE.to_hresult() => {
					return Err(format!("{name}: {error}"));
				}
				_ => {}
			}
		}
		Ok(())
	}
}

/// Removes every firewall rule the launch owns. A rule is removed by its name, which others may
/// share, so each is given a name of its own first.
fn firewall_rules(launch: &Launch) -> Result<(), String> {
	unsafe {
		let policy: INetFwPolicy2 =
			CoCreateInstance(&NetFwPolicy2, None, CLSCTX_INPROC_SERVER).map_err(|e| e.to_string())?;
		let rules = policy.Rules().map_err(|e| e.to_string())?;
		let all: IEnumVARIANT = rules._NewEnum().map_err(|e| e.to_string())?.cast().map_err(|e| e.to_string())?;
		let mut theirs = Vec::new();
		loop {
			let mut items = [VARIANT::default()];
			let mut fetched = 0u32;
			let status = all.Next(&mut items, &mut fetched);
			if status.is_err() {
				return Err(windows::core::Error::from_hresult(status).to_string());
			}
			if fetched == 0 {
				break;
			}
			if items[0].Anonymous.Anonymous.vt != VT_DISPATCH {
				continue;
			}
			let Ok(dispatch) = IDispatch::try_from(&items[0]) else { continue };
			let Ok(rule) = dispatch.cast::<INetFwRule3>() else { continue };
			let Ok(owner) = rule.LocalUserOwner() else { continue };
			if is_launch(&owner.to_string(), launch) {
				theirs.push(rule);
			}
		}
		for rule in theirs {
			let unique = BSTR::from(format!("chopin-leftover-{:032x}", random()));
			rule.SetName(&unique).map_err(|e| e.to_string())?;
			rules.Remove(&unique).map_err(|e| e.to_string())?;
		}
		Ok(())
	}
}

fn random() -> u128 {
	use std::hash::{BuildHasher, RandomState};
	let half = || RandomState::new().hash_one(std::time::SystemTime::now()) as u128;
	(half() << 64) | half()
}

#[cfg(test)]
mod tests {
	use std::process::Command;

	use super::*;

	/// These run as an administrator, as CI's Windows runner does: they make local accounts, tasks,
	/// services and firewall rules, and change the logon rights.
	fn admin() -> bool {
		std::env::var_os("CHOPIN_TEST_WINDOWS_ADMIN").is_some()
	}

	fn powershell(script: &str) -> String {
		let ran = Command::new("powershell.exe")
			.args(["-NoProfile", "-NonInteractive", "-Command", script])
			.output()
			.unwrap();
		String::from_utf8_lossy(&ran.stdout).trim().to_string()
	}

	fn run(program: &str, args: &[&str]) -> (bool, String) {
		let ran = Command::new(program).args(args).output().unwrap();
		(
			ran.status.success(),
			format!("{}{}", String::from_utf8_lossy(&ran.stdout), String::from_utf8_lossy(&ran.stderr)),
		)
	}

	/// A local account standing for a launch's, made for the test and deleted after it.
	struct Account {
		name: String,
		sid: String,
		password: String,
	}

	impl Account {
		fn new(name: &str) -> Account {
			let password = format!("Aa1!{:x}", random());
			let _ = run("net.exe", &["user", name, "/delete", "/y"]);
			let (made, said) = run("net.exe", &["user", name, &password, "/add", "/y"]);
			assert!(made, "{said}");
			let sid = powershell(&format!(
				"(New-Object Security.Principal.NTAccount('{name}')).Translate([Security.Principal.SecurityIdentifier]).Value"
			));
			assert!(sid.starts_with("S-1-5-21-"), "{name} has no SID: {sid}");
			Account { name: name.into(), sid, password }
		}

		/// Registers task `task` to run as this account with its password, as a batch logon does.
		fn task(&self, task: &str) -> (bool, String) {
			run(
				"schtasks.exe",
				&[
					"/create",
					"/tn",
					task,
					"/tr",
					"cmd.exe /c exit 0",
					"/sc",
					"once",
					"/st",
					"23:59",
					"/ru",
					&self.name,
					"/rp",
					&self.password,
					"/f",
				],
			)
		}
	}

	impl Drop for Account {
		fn drop(&mut self) {
			let _ = run("net.exe", &["user", &self.name, "/delete", "/y"]);
		}
	}

	fn task_exists(task: &str) -> bool {
		run("schtasks.exe", &["/query", "/tn", task]).0
	}

	#[test]
	fn what_a_launch_account_registered_goes_once_it_has_ended_and_nothing_of_anyone_elses() {
		if !admin() {
			return;
		}
		let launch = Account::new("chopin-left-a");
		let other = Account::new("chopin-left-b");
		let tag = format!("{:x}", random() as u32);
		let (theirs, mine) = (format!("\\chopin-left-{tag}"), format!("\\chopin-kept-{tag}"));
		let folder_task = format!("\\chopin-leftf-{tag}\\inner");
		for (account, task) in [(&launch, &theirs), (&other, &mine)] {
			let (made, said) = account.task(task);
			assert!(made, "{said}");
		}
		// One in a folder of its own, which schtasks doesn't make.
		powershell(&format!(
			"Register-ScheduledTask -TaskPath '\\chopin-leftf-{tag}\\' -TaskName inner -Principal (New-ScheduledTaskPrincipal -UserId '{}' -LogonType Interactive) -Action (New-ScheduledTaskAction -Execute cmd.exe -Argument '/c exit 0') -Trigger (New-ScheduledTaskTrigger -Once -At 23:59) | Out-Null",
			launch.name
		));
		assert!(task_exists(&folder_task), "the task in a folder wasn't made");
		let service = format!("chopin-left-{tag}");
		let (made, said) = run(
			"sc.exe",
			&[
				"create",
				&service,
				"binPath=",
				"C:\\Windows\\System32\\cmd.exe /c exit 0",
				"obj=",
				&format!(".\\{}", launch.name),
				"password=",
				&launch.password,
			],
		);
		assert!(made, "{said}");
		// Another account's rule has the same display name, which is what the firewall removes rules by.
		let (rule, kept) = (format!("chopin-left-{tag}"), format!("chopin-kept-{tag}"));
		for (id, owner) in [(&rule, &launch.sid), (&kept, &other.sid)] {
			powershell(&format!(
				"New-NetFirewallRule -DisplayName '{rule}' -Name '{id}' -Direction Outbound -Action Block -Owner '{owner}' | Out-Null"
			));
		}
		let ruled = |id: &str, owner: &str| {
			powershell(&format!(
				"@(Get-NetFirewallRule -Name '{id}' -ErrorAction SilentlyContinue | Where-Object Owner -eq '{owner}').Count"
			))
		};
		assert_eq!(ruled(&rule, &launch.sid), "1");
		assert_eq!(ruled(&kept, &other.sid), "1");

		// Its account is gone first, as `wxc-exec deprovision` deletes it when its launch ends.
		let (sid, agent) = (launch.sid.clone(), launch.name.clone());
		drop(launch);
		assert_eq!(remove(&sid, &agent), Ok(()));
		assert!(!task_exists(&theirs) && !task_exists(&folder_task), "the launch's tasks are left");
		assert!(task_exists(&mine), "another account's task went");
		assert!(!run("sc.exe", &["query", &service]).0, "the launch's service is left");
		assert_eq!(ruled(&rule, &sid), "0");
		assert_eq!(ruled(&kept, &other.sid), "1", "another account's rule of the same name went");
		// Done again is done.
		assert_eq!(remove(&sid, &agent), Ok(()));

		let _ = run("schtasks.exe", &["/delete", "/tn", &mine, "/f"]);
		let _ = run("schtasks.exe", &["/delete", "/tn", &theirs, "/f"]);
		powershell(&format!(
			"$s = New-Object -ComObject Schedule.Service; $s.Connect(); $s.GetFolder('\\').DeleteFolder('chopin-leftf-{tag}', 0)"
		));
		let _ = run("sc.exe", &["delete", &service]);
		for id in [&rule, &kept] {
			powershell(&format!("Remove-NetFirewallRule -Name '{id}' -ErrorAction SilentlyContinue"));
		}
	}

	#[test]
	fn a_task_never_runs_as_an_account_refused_the_batch_logon() {
		if !admin() {
			return;
		}
		let group = format!("chopin-deny-{:x}", random() as u32);
		let (made, said) = run("net.exe", &["localgroup", &group, "/add"]);
		assert!(made, "{said}");
		let group_sid = powershell(&format!(
			"(New-Object Security.Principal.NTAccount('{group}')).Translate([Security.Principal.SecurityIdentifier]).Value"
		));
		let refused = Account::new("chopin-deny-a");
		let allowed = Account::new("chopin-deny-b");
		assert!(run("net.exe", &["localgroup", &group, &refused.name, "/add"]).0);
		// Both may log on as a batch job, as Task Scheduler needs; the group's refusal is what differs.
		for account in [&refused, &allowed] {
			assert_eq!(rights(&account.sid, &["SeBatchLogonRight"], true), Ok(()));
		}
		assert_eq!(deny_logons(&group_sid), Ok(()));
		let result = |account: &Account, task: &str| {
			let (made, said) = account.task(task);
			if !made {
				return Err(said);
			}
			let _ = run("schtasks.exe", &["/run", "/tn", task]);
			let mut last = String::new();
			for _ in 0..60 {
				std::thread::sleep(std::time::Duration::from_millis(500));
				last = powershell(&format!(
					"(Get-ScheduledTaskInfo -TaskName '{}').LastTaskResult",
					task.trim_start_matches('\\')
				));
				// 267011: the task hasn't run yet; 267009: it is running.
				if last != "267011" && last != "267009" && !last.is_empty() {
					break;
				}
			}
			let _ = run("schtasks.exe", &["/delete", "/tn", task, "/f"]);
			Ok(last)
		};
		let tag = format!("{:x}", random() as u32);
		let denied = result(&refused, &format!("\\chopin-deny-{tag}-a"));
		let ran = result(&allowed, &format!("\\chopin-deny-{tag}-b"));
		let _ = allow_logons(&group_sid);
		for account in [&refused, &allowed] {
			let _ = rights(&account.sid, &["SeBatchLogonRight"], false);
		}
		let _ = run("net.exe", &["localgroup", &group, "/delete"]);
		assert_eq!(ran, Ok("0".to_string()), "an account not refused the logon runs its task");
		// Never run (267011), or refused its logon (ERROR_LOGON_TYPE_NOT_GRANTED), or never registered.
		match denied {
			Ok(code) => assert!(
				["267011".to_string(), (0x8007_0569_u32 as i32).to_string()].contains(&code),
				"a refused account's task ran: {code}"
			),
			Err(said) => assert!(!said.is_empty()),
		}
	}
}
