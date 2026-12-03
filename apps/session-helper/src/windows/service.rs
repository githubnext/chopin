//! The helper as a Windows service: installed and removed by Chopin's setup, run by the service
//! manager as LocalSystem, started again by it if it stops unexpectedly.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use windows::core::{HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
	CloseHandle, ERROR_SERVICE_ALREADY_RUNNING, ERROR_SERVICE_DOES_NOT_EXIST, ERROR_SERVICE_MARKED_FOR_DELETE,
	ERROR_SERVICE_NOT_ACTIVE, HANDLE, NO_ERROR,
};
use windows::Win32::System::Services::{
	ChangeServiceConfig2W, ChangeServiceConfigW, CloseServiceHandle, ControlService, CreateServiceW, DeleteService,
	OpenSCManagerW, OpenServiceW, QueryServiceStatusEx, RegisterServiceCtrlHandlerExW, SetServiceStatus,
	StartServiceCtrlDispatcherW, StartServiceW, SC_ACTION, SC_ACTION_RESTART, SC_HANDLE, SC_MANAGER_ALL_ACCESS,
	SC_STATUS_PROCESS_INFO, SERVICE_ACCEPT_STOP, SERVICE_ALL_ACCESS, SERVICE_AUTO_START,
	SERVICE_CONFIG_FAILURE_ACTIONS, SERVICE_CONFIG_FAILURE_ACTIONS_FLAG, SERVICE_CONTROL_STOP, SERVICE_ERROR_NORMAL,
	SERVICE_FAILURE_ACTIONSW, SERVICE_FAILURE_ACTIONS_FLAG, SERVICE_RUNNING, SERVICE_START_PENDING, SERVICE_STATUS,
	SERVICE_STATUS_HANDLE, SERVICE_STATUS_PROCESS, SERVICE_STOPPED, SERVICE_STOP_PENDING, SERVICE_TABLE_ENTRYW,
	SERVICE_WIN32_OWN_PROCESS,
};
use windows::Win32::System::Threading::{CreateEventW, SetEvent};

use super::{endpoints, groups, pipe, platform::WindowsPlatform, running, store, watch, SERVICE};
use crate::endpoints::install_path_safe;
use crate::helper::{Helper, Store};

static STOPPING: OnceLock<Arc<AtomicBool>> = OnceLock::new();
/// Manual-reset Windows event signaled by `control()` on `SERVICE_CONTROL_STOP`.
static STOP_EVENT: OnceLock<usize> = OnceLock::new();
/// The service's status handle, as an address: the manager's handle is only ever used from here.
static STATUS_HANDLE: OnceLock<usize> = OnceLock::new();

struct ScHandle(SC_HANDLE);
impl Drop for ScHandle {
	fn drop(&mut self) {
		unsafe {
			let _ = CloseServiceHandle(self.0);
		}
	}
}

struct OwnedHandle(HANDLE);
impl Drop for OwnedHandle {
	fn drop(&mut self) {
		if !self.0.is_invalid() {
			unsafe {
				let _ = CloseHandle(self.0);
			}
		}
	}
}

fn report(state: windows::Win32::System::Services::SERVICE_STATUS_CURRENT_STATE, exit: u32) {
	let Some(handle) = STATUS_HANDLE.get().map(|h| SERVICE_STATUS_HANDLE(*h as *mut core::ffi::c_void)) else { return };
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
		if let Some(stopping) = STOPPING.get() {
			stopping.store(true, Ordering::SeqCst);
		}
		report(SERVICE_STOP_PENDING, 0);
		if let Some(&raw) = STOP_EVENT.get() {
			let _ = SetEvent(HANDLE(raw as *mut core::ffi::c_void));
		}
	}
	NO_ERROR.0
}

unsafe extern "system" fn service_main(_: u32, _: *mut PWSTR) {
	let Ok(handle) = (unsafe { RegisterServiceCtrlHandlerExW(&HSTRING::from(SERVICE), Some(control), None) }) else {
		return;
	};
	let _ = STATUS_HANDLE.set(handle.0 as usize);
	report(SERVICE_START_PENDING, 0);

	let stopping = Arc::new(AtomicBool::new(false));
	let _ = STOPPING.set(stopping.clone());
	let Ok(stop_event) = (unsafe { CreateEventW(None, true, false, PCWSTR::null()) }) else {
		report(SERVICE_STOPPED, 1);
		return;
	};
	let stop_event = OwnedHandle(stop_event);
	let _ = STOP_EVENT.set(stop_event.0 .0 as usize);

	if let Err(err) = endpoints::enable_debug_privilege() {
		eprintln!("Warning: couldn't enable SeDebugPrivilege: {err}");
	}
	let served = running().and_then(|helper| {
		watch::start(helper.clone(), stopping.clone());
		// Report `SERVICE_RUNNING` only after the first pipe instance has been created.
		let res = pipe::serve(&helper, stop_event.0, true, || report(SERVICE_RUNNING, 0));
		stopping.store(true, Ordering::SeqCst);
		helper.platform.stop_all_relays();
		res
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

fn query_status(service: SC_HANDLE) -> Result<SERVICE_STATUS_PROCESS, String> {
	let mut status = SERVICE_STATUS_PROCESS::default();
	let mut needed = 0u32;
	unsafe {
		QueryServiceStatusEx(
			service,
			SC_STATUS_PROCESS_INFO,
			Some(std::slice::from_raw_parts_mut(
				(&mut status as *mut SERVICE_STATUS_PROCESS).cast::<u8>(),
				size_of::<SERVICE_STATUS_PROCESS>(),
			)),
			&mut needed,
		)
	}
	.map_err(|e| format!("Couldn't query the helper service's status: {e}"))?;
	Ok(status)
}

/// Stops `service` and waits until SCM reports `SERVICE_STOPPED` (so the service process has exited
/// and closed all relay sockets before uninstall or reinstall touches state).
fn stop_and_wait(service: SC_HANDLE, timeout: Duration) -> Result<(), String> {
	let status = query_status(service)?;
	if status.dwCurrentState == SERVICE_STOPPED {
		return Ok(());
	}
	let mut ctrl = SERVICE_STATUS::default();
	if let Err(err) = unsafe { ControlService(service, SERVICE_CONTROL_STOP, &mut ctrl) } {
		if err.code() != ERROR_SERVICE_NOT_ACTIVE.to_hresult() {
			return Err(format!("Couldn't stop the helper service: {err}"));
		}
	}
	let deadline = Instant::now() + timeout;
	loop {
		let cur = query_status(service)?;
		if cur.dwCurrentState == SERVICE_STOPPED {
			return Ok(());
		}
		if Instant::now() >= deadline {
			return Err(format!("Timed out waiting for {SERVICE} to stop (current state {}).", cur.dwCurrentState.0));
		}
		std::thread::sleep(Duration::from_millis(100));
	}
}

fn wait_for_running(service: SC_HANDLE, timeout: Duration) -> Result<(), String> {
	let deadline = Instant::now() + timeout;
	loop {
		let cur = query_status(service)?;
		if cur.dwCurrentState == SERVICE_RUNNING {
			return Ok(());
		}
		if cur.dwCurrentState == SERVICE_STOPPED {
			return Err(format!("{SERVICE} stopped while starting (win32 exit code {}).", cur.dwWin32ExitCode));
		}
		if Instant::now() >= deadline {
			return Err(format!("Timed out waiting for {SERVICE} to start (current state {}).", cur.dwCurrentState.0));
		}
		std::thread::sleep(Duration::from_millis(100));
	}
}

fn verify_install_path(program: &Path) -> Result<(), String> {
	let exe_sddl = endpoints::path_sddl(program)?;
	install_path_safe(&exe_sddl).map_err(|why| {
		format!(
			"Refusing to install a LocalSystem service from {}: {why}. Install from an administrator-only directory such as C:\\Program Files\\Chopin.",
			program.display()
		)
	})?;
	if let Some(parent) = program.parent() {
		let dir_sddl = endpoints::path_sddl(parent)?;
		install_path_safe(&dir_sddl).map_err(|why| {
			format!(
				"Refusing to install a LocalSystem service from directory {}: {why}. Install from an administrator-only directory such as C:\\Program Files\\Chopin.",
				parent.display()
			)
		})?;
	}
	Ok(())
}

/// Records `owner`, protects the helper's state, and installs (or updates and restarts) and starts
/// the service, which runs this program from where it is now. Run elevated, by Chopin's setup.
pub fn install(owner: &str) -> Result<(), String> {
	if !owner.starts_with("S-1-5-21-")
		|| !owner[9..].split('-').all(|part| !part.is_empty() && part.bytes().all(|c| c.is_ascii_digit()))
	{
		return Err(format!("{owner} isn't a person's SID."));
	}
	let program = std::env::current_exe().map_err(|e| format!("The helper can't tell where it is: {e}"))?;
	verify_install_path(&program)?;
	store::set_owner(owner)?;
	store::protect()?;

	let bin_path = HSTRING::from(format!("\"{}\" service", program.display()));
	let display_name = HSTRING::from("Chopin session helper");
	let service_name = HSTRING::from(SERVICE);
	let local_system = HSTRING::from("LocalSystem");
	let empty = HSTRING::from("");

	unsafe {
		let manager = ScHandle(
			OpenSCManagerW(None, None, SC_MANAGER_ALL_ACCESS)
				.map_err(|e| format!("Installing the helper needs administrator rights: {e}"))?,
		);
		let service = match OpenServiceW(manager.0, &service_name, SERVICE_ALL_ACCESS) {
			Ok(handle) => {
				let service = ScHandle(handle);
				// Stop any running older instance before updating its binary path and restarting it.
				stop_and_wait(service.0, Duration::from_secs(30))?;
				ChangeServiceConfigW(
					service.0,
					SERVICE_WIN32_OWN_PROCESS,
					SERVICE_AUTO_START,
					SERVICE_ERROR_NORMAL,
					&bin_path,
					PCWSTR::null(),
					None,
					PCWSTR::null(),
					&local_system,
					&empty,
					&display_name,
				)
				.map_err(|e| format!("The helper's service config couldn't be updated: {e}"))?;
				service
			}
			Err(e) if e.code() == ERROR_SERVICE_DOES_NOT_EXIST.to_hresult() => ScHandle(
				CreateServiceW(
					manager.0,
					&service_name,
					&display_name,
					SERVICE_ALL_ACCESS,
					SERVICE_WIN32_OWN_PROCESS,
					SERVICE_AUTO_START,
					SERVICE_ERROR_NORMAL,
					&bin_path,
					None,
					None,
					None,
					&local_system,
					&empty,
				)
				.map_err(|e| format!("The helper's service couldn't be made: {e}"))?,
			),
			Err(e) => return Err(format!("The helper's service couldn't be opened: {e}")),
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
		ChangeServiceConfig2W(service.0, SERVICE_CONFIG_FAILURE_ACTIONS, Some(&failure as *const _ as *const _))
			.map_err(|e| format!("The helper's failure recovery couldn't be set: {e}"))?;

		// Ensure SCM also restarts the service on non-crash failures (non-zero Win32 exit code).
		let failure_flag = SERVICE_FAILURE_ACTIONS_FLAG { fFailureActionsOnNonCrashFailures: true.into() };
		ChangeServiceConfig2W(
			service.0,
			SERVICE_CONFIG_FAILURE_ACTIONS_FLAG,
			Some(&failure_flag as *const _ as *const _),
		)
		.map_err(|e| format!("The helper's non-crash failure flag couldn't be set: {e}"))?;

		if let Err(err) = StartServiceW(service.0, None) {
			if err.code() != ERROR_SERVICE_ALREADY_RUNNING.to_hresult() {
				return Err(format!("The helper's service couldn't be started: {err}"));
			}
		}
		wait_for_running(service.0, Duration::from_secs(15))?;
	}
	Ok(())
}

/// Stops the service and waits for `SERVICE_STOPPED`, enables `SeDebugPrivilege`, undoes every
/// recorded change (session compartments, endpoint deny ACEs, HNS namespaces synchronously, and
/// `chopin-*` SAM local groups), deletes the service, and forgets its state only once every undo
/// succeeded. Run elevated, by Chopin's setup.
pub fn uninstall() -> Result<(), String> {
	endpoints::enable_debug_privilege()
		.map_err(|e| format!("Uninstalling the helper requires SeDebugPrivilege to undo endpoint denies: {e}"))?;

	unsafe {
		let manager = ScHandle(
			OpenSCManagerW(None, None, SC_MANAGER_ALL_ACCESS)
				.map_err(|e| format!("Removing the helper needs administrator rights: {e}"))?,
		);
		match OpenServiceW(manager.0, &HSTRING::from(SERVICE), SERVICE_ALL_ACCESS) {
			Ok(handle) => {
				let service = ScHandle(handle);
				// Wait for the service process to actually exit so all relay sockets are closed
				// before we delete namespaces and undo endpoint ACEs.
				stop_and_wait(service.0, Duration::from_secs(30))?;
				if let Err(err) = DeleteService(service.0) {
					if err.code() != ERROR_SERVICE_MARKED_FOR_DELETE.to_hresult() {
						return Err(format!("The helper's service couldn't be deleted: {err}"));
					}
				}
			}
			Err(e) if e.code() == ERROR_SERVICE_DOES_NOT_EXIST.to_hresult() => {}
			Err(e) => return Err(format!("The helper's service couldn't be opened: {e}")),
		}
	}

	// Undo every recorded launch across the entire store (regardless of recorded owner) using
	// synchronous namespace deletion so nothing is abandoned when uninstall exits.
	let registry = store::RegistryStore::new();
	let helper = Helper::new(WindowsPlatform::new_blocking(), registry.clone(), store::owner().unwrap_or_default());
	let mut errors = Vec::new();
	for record in registry.records() {
		if let Err(err) = helper.detach(&record) {
			errors.push(format!("record {}: {err}", record.agent));
		}
	}
	// Delete every SAM local group the helper created before clearing registry state.
	for group in registry.groups() {
		match groups::delete(&group.name) {
			Ok(()) => registry.remove_group(&group.name),
			Err(err) => errors.push(format!("group {}: {err}", group.name)),
		}
	}

	if !errors.is_empty() {
		return Err(format!(
			"The helper service was removed, but some recorded state couldn't be undone (re-run uninstall to retry): {}",
			errors.join("; ")
		));
	}
	if !registry.records().is_empty() || !registry.groups().is_empty() {
		return Err(
			"The helper still has pending recorded state after uninstall; re-run uninstall to finish cleanup.".into()
		);
	}
	store::forget_all();
	Ok(())
}
