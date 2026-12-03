//! The helper as a Windows service: installed and removed by Chopin's setup, run by the service
//! manager as LocalSystem, started again by it if it stops unexpectedly.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use windows::core::{HSTRING, PWSTR};
use windows::Win32::Foundation::{ERROR_SERVICE_DOES_NOT_EXIST, NO_ERROR};
use windows::Win32::System::Services::{
	ChangeServiceConfig2W, CloseServiceHandle, ControlService, CreateServiceW, DeleteService, OpenSCManagerW,
	OpenServiceW, RegisterServiceCtrlHandlerExW, SetServiceStatus, StartServiceCtrlDispatcherW, StartServiceW,
	SC_ACTION, SC_ACTION_RESTART, SC_MANAGER_ALL_ACCESS, SERVICE_ACCEPT_STOP, SERVICE_ALL_ACCESS, SERVICE_AUTO_START,
	SERVICE_CONFIG_FAILURE_ACTIONS, SERVICE_CONTROL_STOP, SERVICE_ERROR_NORMAL, SERVICE_FAILURE_ACTIONSW,
	SERVICE_RUNNING, SERVICE_START_PENDING, SERVICE_STATUS, SERVICE_STATUS_HANDLE, SERVICE_STOPPED,
	SERVICE_STOP_PENDING, SERVICE_TABLE_ENTRYW, SERVICE_WIN32_OWN_PROCESS,
};

use super::{pipe, running, store, SERVICE};

static STOPPING: AtomicBool = AtomicBool::new(false);
/// The service's status handle, as an address: the manager's handle is only ever used from here.
static HANDLE: OnceLock<usize> = OnceLock::new();

fn report(state: windows::Win32::System::Services::SERVICE_STATUS_CURRENT_STATE, exit: u32) {
	let Some(handle) = HANDLE.get().map(|h| SERVICE_STATUS_HANDLE(*h as *mut core::ffi::c_void)) else { return };
	let status = SERVICE_STATUS {
		dwServiceType: SERVICE_WIN32_OWN_PROCESS,
		dwCurrentState: state,
		dwControlsAccepted: if state == SERVICE_RUNNING { SERVICE_ACCEPT_STOP } else { Default::default() },
		dwWin32ExitCode: exit,
		dwWaitHint: 15_000,
		..Default::default()
	};
	unsafe {
		let _ = SetServiceStatus(handle, &status);
	}
}

unsafe extern "system" fn control(code: u32, _: u32, _: *mut core::ffi::c_void, _: *mut core::ffi::c_void) -> u32 {
	if code == SERVICE_CONTROL_STOP {
		STOPPING.store(true, Ordering::SeqCst);
		report(SERVICE_STOP_PENDING, 0);
		pipe::wake();
	}
	NO_ERROR.0
}

unsafe extern "system" fn service_main(_: u32, _: *mut PWSTR) {
	let Ok(handle) = (unsafe { RegisterServiceCtrlHandlerExW(&HSTRING::from(SERVICE), Some(control), None) }) else {
		return;
	};
	let _ = HANDLE.set(handle.0 as usize);
	report(SERVICE_START_PENDING, 0);
	super::endpoints::enable_debug_privilege();
	let served = running().and_then(|helper| {
		super::watch::start();
		report(SERVICE_RUNNING, 0);
		pipe::serve(&helper, &|| STOPPING.load(Ordering::SeqCst))
	});
	report(SERVICE_STOPPED, if served.is_ok() { 0 } else { 1 });
}

/// Hands this process to the service manager, which calls `service_main`.
pub fn run() -> Result<(), String> {
	let name = HSTRING::from(SERVICE);
	let table = [
		SERVICE_TABLE_ENTRYW { lpServiceName: PWSTR(name.as_ptr() as *mut u16), lpServiceProc: Some(service_main) },
		SERVICE_TABLE_ENTRYW::default(),
	];
	unsafe { StartServiceCtrlDispatcherW(table.as_ptr()) }
		.map_err(|e| format!("Not started by the service manager: {e}"))
}

/// Records `owner`, protects the helper's state, and installs and starts the service, which runs
/// this program from where it is now. Run elevated, by Chopin's setup.
pub fn install(owner: &str) -> Result<(), String> {
	if !owner.starts_with("S-1-5-21-")
		|| !owner[9..].split('-').all(|part| !part.is_empty() && part.bytes().all(|c| c.is_ascii_digit()))
	{
		return Err(format!("{owner} isn't a person's SID."));
	}
	let program = std::env::current_exe().map_err(|e| format!("The helper can't tell where it is: {e}"))?;
	store::set_owner(owner)?;
	store::protect()?;
	unsafe {
		let manager = OpenSCManagerW(None, None, SC_MANAGER_ALL_ACCESS)
			.map_err(|e| format!("Installing the helper needs administrator rights: {e}"))?;
		let existing = OpenServiceW(manager, &HSTRING::from(SERVICE), SERVICE_ALL_ACCESS);
		let service = match existing {
			Ok(service) => service,
			Err(_) => CreateServiceW(
				manager,
				&HSTRING::from(SERVICE),
				&HSTRING::from("Chopin session helper"),
				SERVICE_ALL_ACCESS,
				SERVICE_WIN32_OWN_PROCESS,
				SERVICE_AUTO_START,
				SERVICE_ERROR_NORMAL,
				&HSTRING::from(format!("\"{}\" service", program.display())),
				None,
				None,
				None,
				None,
				None,
			)
			.map_err(|e| format!("The helper's service couldn't be made: {e}"))?,
		};
		let mut actions = [
			SC_ACTION { Type: SC_ACTION_RESTART, Delay: 1_000 },
			SC_ACTION { Type: SC_ACTION_RESTART, Delay: 5_000 },
			SC_ACTION { Type: SC_ACTION_RESTART, Delay: 30_000 },
		];
		let failure = SERVICE_FAILURE_ACTIONSW {
			dwResetPeriod: 86_400,
			cActions: actions.len() as u32,
			lpsaActions: actions.as_mut_ptr(),
			..Default::default()
		};
		let _ = ChangeServiceConfig2W(service, SERVICE_CONFIG_FAILURE_ACTIONS, Some(&failure as *const _ as *const _));
		let _ = StartServiceW(service, None);
		let _ = CloseServiceHandle(service);
		let _ = CloseServiceHandle(manager);
	}
	Ok(())
}

/// Stops and removes the service and forgets its state. Run elevated, by Chopin's setup.
pub fn uninstall() -> Result<(), String> {
	unsafe {
		let manager = OpenSCManagerW(None, None, SC_MANAGER_ALL_ACCESS)
			.map_err(|e| format!("Removing the helper needs administrator rights: {e}"))?;
		match OpenServiceW(manager, &HSTRING::from(SERVICE), SERVICE_ALL_ACCESS) {
			Ok(service) => {
				let mut status = SERVICE_STATUS::default();
				let _ = ControlService(service, SERVICE_CONTROL_STOP, &mut status);
				let _ = DeleteService(service);
				let _ = CloseServiceHandle(service);
			}
			Err(e) if e.code() == ERROR_SERVICE_DOES_NOT_EXIST.to_hresult() => {}
			Err(e) => return Err(format!("The helper's service couldn't be opened: {e}")),
		}
		let _ = CloseServiceHandle(manager);
	}
	// Every session it still holds goes back to the host's network, its namespace deleted.
	if let Some(owner) = store::owner() {
		let helper = crate::helper::Helper {
			platform: super::platform::WindowsPlatform::new(),
			store: store::RegistryStore,
			owner,
		};
		for record in crate::helper::Store::records(&helper.store) {
			let _ = helper.detach(&record);
		}
	}
	store::forget_all();
	Ok(())
}
