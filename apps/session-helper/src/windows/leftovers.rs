//! What a launch's account may register on the machine that would outlive it, and the logons that
//! would let any of it run as that account.
//!
//! - Prevented: every agent account Windows makes for a launch is in BUILTIN\Agent Users, which is
//!   refused the batch and service logons (`deny_logons`), so no scheduled task with stored or S4U
//!   credentials, and no service, runs as one. A task that runs only while its account is signed in
//!   uses the launch's own session: its programs are the launch's, which its job holds or ends.
//! - Swept: once a launch has ended, every scheduled task whose principal is its account, every WMI
//!   event subscription it created (filters, consumers and their bindings), every service that runs
//!   as it, and every firewall rule it owns, go (`remove`). Its Run keys and startup folder go with
//!   its profile, which Windows deletes with the account.

use windows::core::{w, Interface, BSTR, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{LocalFree, ERROR_INSUFFICIENT_BUFFER, ERROR_MORE_DATA, HLOCAL, S_FALSE};
use windows::Win32::NetworkManagement::WindowsFirewall::{INetFwPolicy2, INetFwRule3, NetFwPolicy2};
use windows::Win32::Security::Authentication::Identity::{
	LsaAddAccountRights, LsaClose, LsaNtStatusToWinError, LsaOpenPolicy, LsaRemoveAccountRights, LSA_HANDLE,
	LSA_OBJECT_ATTRIBUTES, LSA_UNICODE_STRING, POLICY_CREATE_ACCOUNT, POLICY_LOOKUP_NAMES,
};
use windows::Win32::Security::Authorization::{ConvertSidToStringSidW, ConvertStringSidToSidW};
use windows::Win32::Security::{LookupAccountNameW, PSID, SID_NAME_USE};
use windows::Win32::System::Com::{
	CoCreateInstance, CoInitializeEx, CoSetProxyBlanket, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED,
	EOAC_NONE, RPC_C_AUTHN_LEVEL_CALL, RPC_C_IMP_LEVEL_IMPERSONATE,
};
use windows::Win32::System::Ole::{IEnumVARIANT, SafeArrayAccessData, SafeArrayGetUBound, SafeArrayUnaccessData};
use windows::Win32::System::Rpc::{RPC_C_AUTHN_WINNT, RPC_C_AUTHZ_NONE};
use windows::Win32::System::Services::{
	CloseServiceHandle, ControlService, DeleteService, EnumServicesStatusExW, OpenSCManagerW, OpenServiceW,
	QueryServiceConfigW, ENUM_SERVICE_STATUS_PROCESSW, QUERY_SERVICE_CONFIGW, SC_ENUM_PROCESS_INFO, SC_HANDLE,
	SC_MANAGER_ENUMERATE_SERVICE, SERVICE_CONTROL_STOP, SERVICE_QUERY_CONFIG, SERVICE_STATE_ALL, SERVICE_STATUS,
	SERVICE_STOP, SERVICE_WIN32,
};
use windows::Win32::System::TaskScheduler::{ITaskFolder, ITaskService, TaskScheduler, TASK_ENUM_HIDDEN};
use windows::Win32::System::Variant::{VARENUM, VARIANT, VT_ARRAY, VT_BSTR, VT_DISPATCH, VT_UI1};
use windows::Win32::System::Wmi::{
	IWbemLocator, IWbemServices, WbemLocator, WBEM_FLAG_FORWARD_ONLY, WBEM_FLAG_RETURN_IMMEDIATELY, WBEM_INFINITE,
};

/// BUILTIN\Agent Users: every agent account Windows makes for a launch.
pub const AGENT_USERS: &str = "S-1-5-32-586";

/// The logons refused to launch accounts: as a batch job, which a scheduled task with stored or S4U
/// credentials needs, and as a service.
pub const DENIED: [&str; 2] = ["SeDenyBatchLogonRight", "SeDenyServiceLogonRight"];

/// `DELETE`, which deleting a service needs.
const DELETE: u32 = 0x0001_0000;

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
	let sid_text = HSTRING::from(sid);
	let mut psid = PSID::default();
	unsafe { ConvertStringSidToSidW(&sid_text, &mut psid) }.map_err(|e| format!("{sid} isn't a SID: {e}"))?;
	let names: Vec<Vec<u16>> = names.iter().map(|name| name.encode_utf16().collect()).collect();
	let strings: Vec<LSA_UNICODE_STRING> = names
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
			"Windows wouldn't {} {sid} {} ({}).",
			if add { "give" } else { "take back from" },
			names_said,
			unsafe { LsaNtStatusToWinError(result) }
		));
	}
	Ok(())
}

/// Removes everything of `sid`'s, a launch's account, that `remove` sweeps, on a thread of its own
/// in COM's multithreaded apartment. Every kind is tried; the failures, if any, are said together.
pub fn remove(sid: &str) -> Result<(), String> {
	let sid = sid.to_string();
	std::thread::Builder::new()
		.name("launch-leftovers".into())
		.spawn(move || {
			let initialized = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.is_ok();
			let mut failed = Vec::new();
			for (what, result) in [
				("scheduled tasks", tasks(&sid)),
				("WMI event subscriptions", subscriptions(&sid)),
				("services", services(&sid)),
				("firewall rules", firewall_rules(&sid)),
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
				Err(format!("Windows wouldn't remove all {sid} left: {}", failed.join("; ")))
			}
		})
		.map_err(|e| format!("The helper couldn't start removing what {} left: {e}", "a launch"))?
		.join()
		.map_err(|_| "Removing what a launch left stopped unexpectedly.".to_string())?
}

/// Whether `account`, as Windows names a principal (its SID, `COMPUTER\name`, `.\name` or a name),
/// is `sid`.
fn is_account(account: &str, sid: &str) -> bool {
	let account = account.trim();
	if account.is_empty() {
		return false;
	}
	if account.starts_with("S-1-") {
		return account.eq_ignore_ascii_case(sid);
	}
	let name = account.strip_prefix(".\\").unwrap_or(account);
	sid_of(name).is_some_and(|found| found.eq_ignore_ascii_case(sid))
}

/// The SID Windows gives the account `name`, if it knows it.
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
		let mut sid = vec![0u8; size as usize];
		let mut domain = vec![0u16; domain_size.max(1) as usize];
		LookupAccountNameW(
			PCWSTR::null(),
			&name,
			Some(PSID(sid.as_mut_ptr().cast())),
			&mut size,
			Some(PWSTR(domain.as_mut_ptr())),
			&mut domain_size,
			&mut kind,
		)
		.ok()?;
		sid_text(PSID(sid.as_mut_ptr().cast()))
	}
}

/// The text of the SID at `sid`.
unsafe fn sid_text(sid: PSID) -> Option<String> {
	let mut text = PWSTR::null();
	unsafe {
		ConvertSidToStringSidW(sid, &mut text).ok()?;
		let value = (!text.is_null()).then(|| text.to_string().ok()).flatten();
		let _ = LocalFree(Some(HLOCAL(text.0.cast())));
		value
	}
}

/// The text of the BSTR a VARIANT holds, if it holds one.
fn variant_text(value: &VARIANT) -> Option<String> {
	unsafe {
		let inner = &value.Anonymous.Anonymous;
		if inner.vt != VT_BSTR {
			return None;
		}
		// The VARIANT keeps its BSTR: read here, freed with it.
		Some(inner.Anonymous.bstrVal.to_string())
	}
}

/// Deletes every scheduled task, in every folder, whose principal is `sid`.
fn tasks(sid: &str) -> Result<(), String> {
	unsafe {
		let service: ITaskService =
			CoCreateInstance(&TaskScheduler, None, CLSCTX_INPROC_SERVER).map_err(|e| e.to_string())?;
		let none = VARIANT::default();
		service.Connect(&none, &none, &none, &none).map_err(|e| e.to_string())?;
		let root = service.GetFolder(&BSTR::from("\\")).map_err(|e| e.to_string())?;
		tasks_in(&root, sid)
	}
}

unsafe fn tasks_in(folder: &ITaskFolder, sid: &str) -> Result<(), String> {
	unsafe {
		let tasks = folder.GetTasks(TASK_ENUM_HIDDEN.0).map_err(|e| e.to_string())?;
		let mut theirs = Vec::new();
		for index in 1..=tasks.Count().map_err(|e| e.to_string())? {
			let Ok(task) = tasks.get_Item(&VARIANT::from(index)) else { continue };
			let Ok(definition) = task.Definition() else { continue };
			let Ok(principal) = definition.Principal() else { continue };
			let mut user = BSTR::new();
			if principal.UserId(&mut user).is_err() {
				continue;
			}
			if is_account(&user.to_string(), sid) {
				theirs.push(task.Name().map_err(|e| e.to_string())?);
			}
		}
		for name in theirs {
			folder.DeleteTask(&name, 0).map_err(|e| format!("{name}: {e}"))?;
		}
		let folders = folder.GetFolders(0).map_err(|e| e.to_string())?;
		for index in 1..=folders.Count().map_err(|e| e.to_string())? {
			let inner = folders.get_Item(&VARIANT::from(index)).map_err(|e| e.to_string())?;
			tasks_in(&inner, sid)?;
		}
		Ok(())
	}
}

/// Deletes every WMI event subscription `sid` created: the bindings first, then the consumers and
/// filters they bound.
fn subscriptions(sid: &str) -> Result<(), String> {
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
				let status = found.Next(WBEM_INFINITE, &mut objects, &mut returned);
				if status.is_err() {
					return Err(windows::core::Error::from_hresult(status).to_string());
				}
				let Some(object) = objects[0].take().filter(|_| returned > 0) else { break };
				let mut creator = VARIANT::default();
				if object.Get(w!("CreatorSID"), 0, &mut creator, None, None).is_err() {
					continue;
				}
				if creator_sid(&creator).is_some_and(|found| found.eq_ignore_ascii_case(sid)) {
					let mut path = VARIANT::default();
					object.Get(w!("__PATH"), 0, &mut path, None, None).map_err(|e| e.to_string())?;
					if let Some(path) = variant_text(&path) {
						theirs.push(path);
					}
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

/// The SID WMI keeps as `CreatorSID`: an array of its bytes.
fn creator_sid(value: &VARIANT) -> Option<String> {
	unsafe {
		let inner = &value.Anonymous.Anonymous;
		if inner.vt != VARENUM(VT_ARRAY.0 | VT_UI1.0) {
			return None;
		}
		let array = inner.Anonymous.parray as *const windows::Win32::System::Com::SAFEARRAY;
		if array.is_null() {
			return None;
		}
		let upper = SafeArrayGetUBound(array, 1).ok()?;
		let mut data = std::ptr::null_mut();
		SafeArrayAccessData(array, &mut data).ok()?;
		let bytes = std::slice::from_raw_parts(data as *const u8, (upper + 1).max(0) as usize).to_vec();
		let _ = SafeArrayUnaccessData(array);
		if bytes.len() < 8 {
			return None;
		}
		let mut bytes = bytes;
		sid_text(PSID(bytes.as_mut_ptr().cast()))
	}
}

struct Sc(SC_HANDLE);
impl Drop for Sc {
	fn drop(&mut self) {
		let _ = unsafe { CloseServiceHandle(self.0) };
	}
}

/// Stops and deletes every service that runs as `sid`.
fn services(sid: &str) -> Result<(), String> {
	unsafe {
		let manager = Sc(OpenSCManagerW(None, None, SC_MANAGER_ENUMERATE_SERVICE).map_err(|e| e.to_string())?);
		let mut needed = 0u32;
		let mut count = 0u32;
		let mut resume = 0u32;
		let mut buffer: Vec<u8> = Vec::new();
		let mut names = Vec::new();
		loop {
			let listed = EnumServicesStatusExW(
				manager.0,
				SC_ENUM_PROCESS_INFO,
				SERVICE_WIN32,
				SERVICE_STATE_ALL,
				(!buffer.is_empty()).then_some(buffer.as_mut_slice()),
				&mut needed,
				&mut count,
				Some(&mut resume),
				PCWSTR::null(),
			);
			if !buffer.is_empty() {
				let entries =
					std::slice::from_raw_parts(buffer.as_ptr() as *const ENUM_SERVICE_STATUS_PROCESSW, count as usize);
				names.extend(entries.iter().filter_map(|entry| entry.lpServiceName.to_string().ok()));
			}
			match listed {
				Ok(()) => break,
				Err(error)
					if error.code() == ERROR_MORE_DATA.to_hresult()
						|| error.code() == ERROR_INSUFFICIENT_BUFFER.to_hresult() =>
				{
					buffer = vec![0u8; (needed as usize).max(64 * 1024)];
				}
				Err(error) => return Err(error.to_string()),
			}
		}
		for name in names {
			let Ok(service) =
				OpenServiceW(manager.0, &HSTRING::from(name.as_str()), SERVICE_QUERY_CONFIG | SERVICE_STOP | DELETE)
			else {
				continue;
			};
			let service = Sc(service);
			let mut size = 0u32;
			let _ = QueryServiceConfigW(service.0, None, 0, &mut size);
			if size == 0 {
				continue;
			}
			let mut config = vec![0u8; size as usize];
			let read = QueryServiceConfigW(
				service.0,
				Some(config.as_mut_ptr() as *mut QUERY_SERVICE_CONFIGW),
				size,
				&mut size,
			);
			if read.is_err() {
				continue;
			}
			let config = &*(config.as_ptr() as *const QUERY_SERVICE_CONFIGW);
			let account = config.lpServiceStartName.to_string().unwrap_or_default();
			if !is_account(&account, sid) {
				continue;
			}
			let mut status = SERVICE_STATUS::default();
			let _ = ControlService(service.0, SERVICE_CONTROL_STOP, &mut status);
			DeleteService(service.0).map_err(|e| format!("{name}: {e}"))?;
		}
		Ok(())
	}
}

/// Removes every firewall rule `sid` owns. A rule is removed by its name, which others may share,
/// so each is given a name of its own first.
fn firewall_rules(sid: &str) -> Result<(), String> {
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
			if fetched == 0 || status == S_FALSE && fetched == 0 {
				break;
			}
			let inner = &items[0].Anonymous.Anonymous;
			if inner.vt != VT_DISPATCH {
				continue;
			}
			let Ok(dispatch) = windows::Win32::System::Com::IDispatch::try_from(&items[0]) else { continue };
			let Ok(rule) = dispatch.cast::<INetFwRule3>() else { continue };
			let Ok(owner) = rule.LocalUserOwner() else { continue };
			if owner.to_string().eq_ignore_ascii_case(sid) {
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
		let rule = format!("chopin-left-{tag}");
		powershell(&format!(
			"New-NetFirewallRule -DisplayName '{rule}' -Name '{rule}' -Direction Outbound -Action Block -Owner '{}' | Out-Null",
			launch.sid
		));
		let ruled = |owner: &str| {
			powershell(&format!("@(Get-NetFirewallRule -Name '{rule}' -ErrorAction SilentlyContinue | Where-Object Owner -eq '{owner}').Count"))
		};
		assert_eq!(ruled(&launch.sid), "1");

		assert_eq!(remove(&launch.sid), Ok(()));
		assert!(!task_exists(&theirs) && !task_exists(&folder_task), "the launch's tasks are left");
		assert!(task_exists(&mine), "another account's task went");
		assert!(!run("sc.exe", &["query", &service]).0, "the launch's service is left");
		assert_eq!(ruled(&launch.sid), "0");
		// Done again is done.
		assert_eq!(remove(&launch.sid), Ok(()));

		let _ = run("schtasks.exe", &["/delete", "/tn", &mine, "/f"]);
		let _ = run("schtasks.exe", &["/delete", "/tn", &theirs, "/f"]);
		powershell(&format!(
			"$s = New-Object -ComObject Schedule.Service; $s.Connect(); $s.GetFolder('\\').DeleteFolder('chopin-leftf-{tag}', 0)"
		));
		let _ = run("sc.exe", &["delete", &service]);
		powershell(&format!("Remove-NetFirewallRule -Name '{rule}' -ErrorAction SilentlyContinue"));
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
