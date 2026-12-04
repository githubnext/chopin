//! The helper as a Windows service: installed and removed by Chopin's setup, run by the service
//! manager as LocalSystem, started again by it if it stops unexpectedly.

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use windows::core::{HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
	CloseHandle, LocalFree, ERROR_BUSY, ERROR_CALL_NOT_IMPLEMENTED, ERROR_SERVICE_ALREADY_RUNNING,
	ERROR_SERVICE_CANNOT_ACCEPT_CTRL, ERROR_SERVICE_DOES_NOT_EXIST, ERROR_SERVICE_MARKED_FOR_DELETE,
	ERROR_SERVICE_NOT_ACTIVE, HANDLE, HLOCAL, NO_ERROR,
};
use windows::Win32::Security::Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1};
use windows::Win32::Security::{DACL_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR};
use windows::Win32::System::Services::{
	ChangeServiceConfig2W, ChangeServiceConfigW, CloseServiceHandle, ControlService, CreateServiceW, DeleteService,
	OpenSCManagerW, OpenServiceW, QueryServiceStatusEx, RegisterServiceCtrlHandlerExW, SetServiceObjectSecurity,
	SetServiceStatus, StartServiceCtrlDispatcherW, StartServiceW, SC_ACTION, SC_ACTION_RESTART, SC_HANDLE,
	SC_MANAGER_ALL_ACCESS, SC_STATUS_PROCESS_INFO, SERVICE_ACCEPT_STOP, SERVICE_ALL_ACCESS, SERVICE_AUTO_START,
	SERVICE_CONFIG_FAILURE_ACTIONS, SERVICE_CONFIG_FAILURE_ACTIONS_FLAG, SERVICE_CONTROL_INTERROGATE,
	SERVICE_CONTROL_STOP, SERVICE_ERROR_NORMAL, SERVICE_FAILURE_ACTIONSW, SERVICE_FAILURE_ACTIONS_FLAG,
	SERVICE_RUNNING, SERVICE_START_PENDING, SERVICE_STATUS, SERVICE_STATUS_HANDLE, SERVICE_STATUS_PROCESS,
	SERVICE_STOPPED, SERVICE_STOP_PENDING, SERVICE_TABLE_ENTRYW, SERVICE_WIN32_OWN_PROCESS,
};
use windows::Win32::System::Threading::{
	CreateEventW, OpenProcess, SetEvent, WaitForSingleObject, PROCESS_SYNCHRONIZE,
};

use super::{
	endpoints, pipe,
	platform::{WindowsPlatform, UNINSTALL_DELETE_TIMEOUT},
	running, store, watch, Running, SERVICE,
};
use crate::endpoints::{install_path_safe, install_volume_root_safe, service_dacl_safe, SERVICE_DACL};
use crate::helper::Helper;

/// Admin-only SCM user-defined control code (`128..=255`): atomically checks under `Helper::lock`
/// whether any recorded launch has a live session; refuses with `ERROR_BUSY` if any is live, or
/// stops accepting new attaches/joins and stops the service if idle.
const SERVICE_CONTROL_STOP_IF_IDLE: u32 = 128;

static STOPPING: OnceLock<Arc<AtomicBool>> = OnceLock::new();
/// Manual-reset Windows event signaled by `control()` on stop.
static STOP_EVENT: OnceLock<usize> = OnceLock::new();
/// The service's status handle, as an address: the manager's handle is only ever used from here.
static STATUS_HANDLE: OnceLock<usize> = OnceLock::new();
/// Active `Helper` instance owned by `service_main`, used by `SERVICE_CONTROL_STOP_IF_IDLE`.
static ACTIVE_HELPER: OnceLock<Arc<Running>> = OnceLock::new();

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

fn trigger_stop() {
	if let Some(stopping) = STOPPING.get() {
		stopping.store(true, Ordering::SeqCst);
	}
	report(SERVICE_STOP_PENDING, 0);
	if let Some(&raw) = STOP_EVENT.get() {
		unsafe {
			let _ = SetEvent(HANDLE(raw as *mut core::ffi::c_void));
		}
	}
}

unsafe extern "system" fn control(code: u32, _: u32, _: *mut core::ffi::c_void, _: *mut core::ffi::c_void) -> u32 {
	match code {
		SERVICE_CONTROL_STOP => {
			trigger_stop();
			NO_ERROR.0
		}
		SERVICE_CONTROL_INTERROGATE => NO_ERROR.0,
		SERVICE_CONTROL_STOP_IF_IDLE => {
			let Some(helper) = ACTIVE_HELPER.get() else {
				return ERROR_SERVICE_CANNOT_ACCEPT_CTRL.0;
			};
			match helper.try_stop_if_idle() {
				Ok(()) => {
					trigger_stop();
					NO_ERROR.0
				}
				Err(_) => ERROR_BUSY.0,
			}
		}
		_ => ERROR_CALL_NOT_IMPLEMENTED.0,
	}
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
	// Each start too: a policy reset since setup still leaves no task or service running as a launch.
	if let Err(err) = super::leftovers::deny_logons(super::leftovers::AGENT_USERS) {
		eprintln!("Warning: {err}");
	}
	let served = running().and_then(|helper| {
		let _ = ACTIVE_HELPER.set(helper.clone());
		let watchers = watch::start(helper.clone(), stopping.clone());
		// Report `SERVICE_RUNNING` only after ACTIVE_HELPER is set and the first pipe instance exists.
		let res = pipe::serve(&helper, stop_event.0, true, || report(SERVICE_RUNNING, 0));
		stopping.store(true, Ordering::SeqCst);
		watchers.join();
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

fn wait_for_stopped(
	service: SC_HANDLE,
	proc_handle: Option<OwnedHandle>,
	timeout: Duration,
	require_clean_exit: bool,
) -> Result<(), String> {
	let deadline = Instant::now() + timeout;
	loop {
		let cur = query_status(service)?;
		if cur.dwCurrentState == SERVICE_STOPPED {
			if require_clean_exit && (cur.dwWin32ExitCode != 0 || cur.dwServiceSpecificExitCode != 0) {
				return Err(format!(
					"{SERVICE} exited unexpectedly while stopping (win32={}, specific={}); SCM may restart it.",
					cur.dwWin32ExitCode, cur.dwServiceSpecificExitCode
				));
			}
			break;
		}
		if Instant::now() >= deadline {
			return Err(format!("Timed out waiting for {SERVICE} to stop (current state {}).", cur.dwCurrentState.0));
		}
		std::thread::sleep(Duration::from_millis(100));
	}
	if let Some(proc_handle) = proc_handle {
		let remaining_ms = deadline.saturating_duration_since(Instant::now()).as_millis().min(u32::MAX as u128) as u32;
		unsafe {
			let _ = WaitForSingleObject(proc_handle.0, remaining_ms.max(1000));
		}
	}
	Ok(())
}

/// Applies the protected `SERVICE_DACL` to `service` so only SYSTEM and Administrators hold
/// `SERVICE_USER_DEFINED_CONTROL` (control 128), stop, start, or configuration rights, while
/// unprivileged users keep query/status rights (`CCLCSWLORC`) needed by the connector.
fn set_service_dacl(service: SC_HANDLE) -> Result<(), String> {
	service_dacl_safe(SERVICE_DACL)?;
	let mut descriptor = PSECURITY_DESCRIPTOR::default();
	unsafe {
		ConvertStringSecurityDescriptorToSecurityDescriptorW(
			&HSTRING::from(SERVICE_DACL),
			SDDL_REVISION_1,
			&mut descriptor,
			None,
		)
	}
	.map_err(|e| format!("Couldn't build the helper service's DACL: {e}"))?;
	let res = unsafe { SetServiceObjectSecurity(service, DACL_SECURITY_INFORMATION, descriptor) };
	unsafe {
		let _ = LocalFree(Some(HLOCAL(descriptor.0)));
	}
	res.map_err(|e| format!("Couldn't set the helper service's DACL: {e}"))
}

/// Stops `service` unconditionally and waits until SCM reports `SERVICE_STOPPED` and the service
/// process exits (used during `install` / upgrade).
fn stop_and_wait(service: SC_HANDLE, timeout: Duration) -> Result<(), String> {
	let status = query_status(service)?;
	if status.dwCurrentState == SERVICE_STOPPED {
		return Ok(());
	}
	let proc_handle = (status.dwProcessId != 0)
		.then(|| unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, status.dwProcessId) }.ok().map(OwnedHandle))
		.flatten();
	let mut ctrl = SERVICE_STATUS::default();
	if let Err(err) = unsafe { ControlService(service, SERVICE_CONTROL_STOP, &mut ctrl) } {
		if err.code() != ERROR_SERVICE_NOT_ACTIVE.to_hresult() {
			return Err(format!("Couldn't stop the helper service: {err}"));
		}
	}
	wait_for_stopped(service, proc_handle, timeout, false)
}

fn start_and_wait(service: SC_HANDLE, timeout: Duration) -> Result<(), String> {
	if let Err(err) = unsafe { StartServiceW(service, None) } {
		if err.code() != ERROR_SERVICE_ALREADY_RUNNING.to_hresult() {
			return Err(format!("The helper's service couldn't be started: {err}"));
		}
	}
	wait_for_running(service, timeout)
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

fn verify_ancestors(path: &Path) -> Result<(), String> {
	for ancestor in path.ancestors() {
		let sddl = endpoints::path_sddl(ancestor)?;
		let is_root = ancestor.parent().is_none();
		let check = if is_root { install_volume_root_safe(&sddl) } else { install_path_safe(&sddl) };
		check.map_err(|why| {
			format!(
				"Refusing to install a LocalSystem service from {} (unsafe path {}): {why}. Install from an administrator-only directory such as C:\\Program Files\\Chopin.",
				path.display(),
				ancestor.display()
			)
		})?;
	}
	Ok(())
}

fn verify_install_path(program: &Path) -> Result<(), String> {
	verify_ancestors(program)?;
	let canonical =
		std::fs::canonicalize(program).map_err(|e| format!("Couldn't resolve {}: {e}", program.display()))?;
	if canonical != program {
		verify_ancestors(&canonical)?;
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
	// No agent account Windows makes for a launch logs on as a batch job or a service: nothing it
	// registers runs as it.
	super::leftovers::deny_logons(super::leftovers::AGENT_USERS)?;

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

		// Restrict the service object DACL on both fresh install and upgrade so non-administrators
		// cannot invoke control 128 (`SERVICE_USER_DEFINED_CONTROL`) or reconfigure/stop the service.
		set_service_dacl(service.0)?;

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

		start_and_wait(service.0, Duration::from_secs(15))?;
	}
	Ok(())
}

fn live_sessions_error(live: &[String]) -> String {
	if live.is_empty() {
		"Cannot uninstall while Chopin launches are still running. Stop all running launches and try again.".into()
	} else {
		format!(
			"Cannot uninstall while Chopin launches are still running ({}). Stop all running launches and try again.",
			live.join(", ")
		)
	}
}

/// Asks the running service atomically (`SERVICE_CONTROL_STOP_IF_IDLE`, checked under `Helper::lock`)
/// to stop only if no recorded launch has a live session. Once stopped, enables `SeDebugPrivilege`,
/// undoes every remaining recorded launch with a bounded namespace deletion timeout, deletes all
/// recorded `chopin-*` SAM local groups, and deletes the service and registry state only once every
/// undo succeeds. If any undo fails after stopping, restarts the service so pending cleanup continues.
pub fn uninstall() -> Result<(), String> {
	endpoints::enable_debug_privilege()
		.map_err(|e| format!("Uninstalling the helper requires SeDebugPrivilege to undo endpoint denies: {e}"))?;

	let registry = store::RegistryStore::new();
	let helper = Helper::new(
		WindowsPlatform::new_bounded(UNINSTALL_DELETE_TIMEOUT),
		registry,
		store::owner().unwrap_or_default(),
	);

	let manager = ScHandle(
		unsafe { OpenSCManagerW(None, None, SC_MANAGER_ALL_ACCESS) }
			.map_err(|e| format!("Removing the helper needs administrator rights: {e}"))?,
	);
	let service = match unsafe { OpenServiceW(manager.0, &HSTRING::from(SERVICE), SERVICE_ALL_ACCESS) } {
		Ok(handle) => Some(ScHandle(handle)),
		Err(e) if e.code() == ERROR_SERVICE_DOES_NOT_EXIST.to_hresult() => None,
		Err(e) => return Err(format!("The helper's service couldn't be opened: {e}")),
	};

	if let Some(ref svc) = service {
		let status = query_status(svc.0)?;
		if status.dwCurrentState == SERVICE_STOPPED {
			let live = helper.live_sessions();
			if !live.is_empty() {
				let _ = start_and_wait(svc.0, Duration::from_secs(15));
				return Err(live_sessions_error(&live));
			}
		} else {
			let proc_handle = (status.dwProcessId != 0)
				.then(|| unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, status.dwProcessId) }.ok().map(OwnedHandle))
				.flatten();
			let mut ctrl = SERVICE_STATUS::default();
			match unsafe { ControlService(svc.0, SERVICE_CONTROL_STOP_IF_IDLE, &mut ctrl) } {
				Ok(()) => {
					// Windows SCM does not always propagate custom HandlerEx error codes back
					// through ControlService; inspect whether the handler actually entered
					// SERVICE_STOP_PENDING before waiting for SERVICE_STOPPED.
					let mut state = ctrl.dwCurrentState;
					if state == SERVICE_RUNNING {
						std::thread::sleep(Duration::from_millis(100));
						state = query_status(svc.0)?.dwCurrentState;
					}
					if state == SERVICE_RUNNING {
						let live = helper.live_sessions();
						if !live.is_empty() {
							return Err(live_sessions_error(&live));
						}
						return Err(
							"The helper service refused to stop because a launch was active or an older helper version is running. Stop all running launches and try again.".into(),
						);
					}
					wait_for_stopped(svc.0, proc_handle, Duration::from_secs(30), true)?;
				}
				Err(err) if err.code() == ERROR_BUSY.to_hresult() => {
					return Err(live_sessions_error(&helper.live_sessions()));
				}
				Err(err) if err.code() == ERROR_SERVICE_NOT_ACTIVE.to_hresult() => {
					let live = helper.live_sessions();
					if !live.is_empty() {
						let _ = start_and_wait(svc.0, Duration::from_secs(15));
						return Err(live_sessions_error(&live));
					}
				}
				Err(err) => {
					return Err(format!("Couldn't ask the helper service to stop if idle: {err}"));
				}
			}
		}
	} else {
		let live = helper.live_sessions();
		if !live.is_empty() {
			return Err(live_sessions_error(&live));
		}
	}

	if let Err(err) = helper.uninstall_cleanup() {
		if let Some(ref svc) = service {
			let _ = start_and_wait(svc.0, Duration::from_secs(15));
		}
		return Err(format!(
			"Uninstall couldn't finish undoing all recorded state yet ({err}). Re-run uninstall to finish cleanup."
		));
	}

	if let Some(svc) = service {
		// Re-confirm the service is still stopped (not restarted by SCM after an unexpected crash)
		// before deleting it and clearing persisted state.
		let cur = query_status(svc.0)?;
		if cur.dwCurrentState != SERVICE_STOPPED {
			return Err(format!(
				"{SERVICE} restarted while uninstall was finishing (state {}); re-run uninstall.",
				cur.dwCurrentState.0
			));
		}
		if let Err(err) = unsafe { DeleteService(svc.0) } {
			if err.code() != ERROR_SERVICE_MARKED_FOR_DELETE.to_hresult() {
				return Err(format!("The helper's service couldn't be deleted: {err}"));
			}
		}
	}
	store::forget_all();
	Ok(())
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::fs;
	use std::process::Command;

	#[test]
	fn verify_install_path_accepts_program_files_and_rejects_writable_grandparent() {
		// Real Windows 11 Program Files + C:\ volume root must pass.
		verify_install_path(Path::new(r"C:\Program Files")).unwrap();

		// Even when both the parent directory and executable have protected admin-only ACLs,
		// a user-writable grandparent (C:\Users\Public) must be refused because a standard user
		// could rename the parent directory aside and plant a LocalSystem binary.
		let base = Path::new(r"C:\Users\Public").join(format!("chopin-gp-test-{}", std::process::id()));
		let parent = base.join("admin-bin");
		let exe = parent.join("helper.exe");
		let _ = fs::remove_dir_all(&base);
		fs::create_dir_all(&parent).unwrap();
		fs::write(&exe, b"fake").unwrap();

		let seal = |target: &Path| {
			let out = Command::new("icacls")
				.arg(target)
				.args(["/inheritance:r", "/grant:r", "SYSTEM:(F)", "/grant:r", "Administrators:(F)"])
				.output()
				.unwrap();
			assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
		};
		seal(&parent);
		seal(&exe);

		// Executable and immediate parent alone look safe, but walking ancestors catches C:\Users\Public.
		assert!(install_path_safe(&endpoints::path_sddl(&exe).unwrap()).is_ok());
		assert!(install_path_safe(&endpoints::path_sddl(&parent).unwrap()).is_ok());
		assert!(verify_install_path(&exe).is_err());

		let _ = fs::remove_dir_all(&base);
	}
}
