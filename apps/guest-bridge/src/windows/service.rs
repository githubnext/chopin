//! The bridge as a Windows service: the guest's setup installs it as `ChopinGuestBridge`, run by the service manager
//! as LocalService with its own service SID, and started again by it if it stops unexpectedly.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, OnceLock};

use windows::core::{HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{ERROR_CALL_NOT_IMPLEMENTED, HANDLE, NO_ERROR};
use windows::Win32::System::Services::{
	RegisterServiceCtrlHandlerExW, SetServiceStatus, StartServiceCtrlDispatcherW, SERVICE_ACCEPT_STOP,
	SERVICE_CONTROL_INTERROGATE, SERVICE_CONTROL_STOP, SERVICE_RUNNING, SERVICE_START_PENDING, SERVICE_STATUS,
	SERVICE_STATUS_CURRENT_STATE, SERVICE_STATUS_HANDLE, SERVICE_STOPPED, SERVICE_STOP_PENDING, SERVICE_TABLE_ENTRYW,
	SERVICE_WIN32_OWN_PROCESS,
};
use windows::Win32::System::Threading::{CreateEventW, SetEvent};

use super::{bridge, log, open_log, OwnedHandle, Settings, SERVICE};

static STOPPING: OnceLock<Arc<AtomicBool>> = OnceLock::new();
/// The stop event, as an address, signaled by `control` on stop.
static STOP_EVENT: OnceLock<usize> = OnceLock::new();
/// The service's status handle, as an address.
static STATUS_HANDLE: OnceLock<usize> = OnceLock::new();

fn report(state: SERVICE_STATUS_CURRENT_STATE, exit: u32) {
	let Some(handle) = STATUS_HANDLE.get().map(|h| SERVICE_STATUS_HANDLE(*h as *mut core::ffi::c_void)) else { return };
	let status = SERVICE_STATUS {
		dwServiceType: SERVICE_WIN32_OWN_PROCESS,
		dwCurrentState: state,
		dwControlsAccepted: if state == SERVICE_RUNNING { SERVICE_ACCEPT_STOP } else { Default::default() },
		dwWin32ExitCode: exit,
		dwWaitHint: 10_000,
		..Default::default()
	};
	unsafe {
		let _ = SetServiceStatus(handle, &status);
	}
}

unsafe extern "system" fn control(code: u32, _: u32, _: *mut core::ffi::c_void, _: *mut core::ffi::c_void) -> u32 {
	match code {
		SERVICE_CONTROL_STOP => {
			if let Some(stopping) = STOPPING.get() {
				stopping.store(true, Ordering::SeqCst);
			}
			report(SERVICE_STOP_PENDING, 0);
			if let Some(&raw) = STOP_EVENT.get() {
				unsafe {
					let _ = SetEvent(HANDLE(raw as *mut core::ffi::c_void));
				}
			}
			NO_ERROR.0
		}
		SERVICE_CONTROL_INTERROGATE => NO_ERROR.0,
		_ => ERROR_CALL_NOT_IMPLEMENTED.0,
	}
}

unsafe extern "system" fn service_main(_: u32, _: *mut PWSTR) {
	let name = HSTRING::from(SERVICE);
	let Ok(handle) = (unsafe { RegisterServiceCtrlHandlerExW(PCWSTR(name.as_ptr()), Some(control), None) }) else {
		return;
	};
	let _ = STATUS_HANDLE.set(handle.0 as usize);
	report(SERVICE_START_PENDING, 0);
	open_log();
	let stopping = Arc::new(AtomicBool::new(false));
	let _ = STOPPING.set(stopping.clone());
	let Ok(stop) = (unsafe { CreateEventW(None, true, false, PCWSTR::null()) }) else {
		report(SERVICE_STOPPED, 1);
		return;
	};
	let stop = OwnedHandle(stop);
	let _ = STOP_EVENT.set(stop.0 .0 as usize);
	let served =
		Settings::read().and_then(|settings| bridge::serve(settings, stop.0, stopping, || report(SERVICE_RUNNING, 0)));
	if let Err(error) = &served {
		// Refused or failed: nothing listens for the host, and the service manager's restart tries again.
		log(&format!("not serving: {error}"));
	}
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
		.map_err(|e| format!("not started by the service manager ({e}): Windows starts it as the service {SERVICE}"))
}
