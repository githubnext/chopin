//! Keeps the machine's endpoints denying the attached launches' accounts while the helper runs: a
//! session's process started since the last look, a quarter second at most after it starts; every
//! endpoint again each second, for UI ports a process made later; and each watched service
//! (`Dnscache`, `WinHttpAutoProxySvc`, `Spooler`) the moment it starts or restarts, which creates
//! fresh ALPC ports without the deny ACEs.
//!
//! All state reads, DACL edits, and `ended` updates coordinate through `Helper`'s lock so watchers
//! can never re-add a detached agent's deny ACE or resurrect a deleted record.

use std::collections::BTreeSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use windows::core::HSTRING;
use windows::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, HANDLE, WAIT_OBJECT_0};
use windows::Win32::Media::{timeBeginPeriod, timeEndPeriod};
use windows::Win32::System::Services::{
	CloseServiceHandle, NotifyServiceStatusChangeW, OpenSCManagerW, OpenServiceW, SC_MANAGER_CONNECT,
	SERVICE_NOTIFY_2W, SERVICE_NOTIFY_RUNNING, SERVICE_NOTIFY_STATUS_CHANGE, SERVICE_QUERY_STATUS,
};
use windows::Win32::System::Threading::{OpenProcess, SleepEx, WaitForSingleObject, PROCESS_SYNCHRONIZE};

use super::endpoints::{connected_to, interactive_processes, service_pid};
use super::Running;
use crate::endpoints::{DNS_PORT, DNS_SERVICE, SERVICES};
use crate::helper::LiveTarget;

/// Why a launch that reached the DNS Client in the moment after its restart must end.
pub const DNS_RESTART: &str =
	"The machine's DNS service restarted while this launch was starting a lookup, which then stayed open to it, so chopin ended the launch.";

/// Why a launch that reached a demand-started or restarted service before its ports were denied must end.
fn restart_reason(service: &str) -> String {
	if service == DNS_SERVICE {
		DNS_RESTART.into()
	} else {
		format!(
			"The machine's {service} service started or restarted while this launch connected to it before its ports were denied, so chopin ended the launch."
		)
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

/// Starts the periodic UI/endpoint watcher and one start/restart watcher per watched service.
pub fn start(helper: Arc<Running>, stop: Arc<AtomicBool>) {
	let periodic_helper = helper.clone();
	let periodic_stop = stop.clone();
	if let Err(err) = std::thread::Builder::new().name("endpoint-watch".into()).spawn(move || {
		let mut seen = BTreeSet::new();
		let mut tick = 0u64;
		while !periodic_stop.load(Ordering::Acquire) {
			std::thread::sleep(Duration::from_millis(250));
			if periodic_stop.load(Ordering::Acquire) {
				break;
			}
			let processes = interactive_processes();
			if (tick & 3) == 0 {
				periodic_helper.watch_tick();
			} else {
				let new: Vec<(u32, u32)> = processes.iter().copied().filter(|(pid, _)| !seen.contains(pid)).collect();
				if !new.is_empty() {
					periodic_helper.watch_ui_tick(&new);
				}
			}
			seen = processes.iter().map(|(pid, _)| *pid).collect();
			tick = tick.wrapping_add(1);
		}
	}) {
		eprintln!("Couldn't start periodic endpoint watcher: {err}");
	}

	for service in SERVICES {
		let svc_helper = helper.clone();
		let svc_stop = stop.clone();
		if let Err(err) = std::thread::Builder::new()
			.name(format!("watch-{service}"))
			.spawn(move || watch_service(svc_helper, svc_stop, service))
		{
			eprintln!("Couldn't start watcher for {service}: {err}");
		}
	}
}

/// Checks each live launch for an ALPC client port connected to `server_pid` (outside `Helper`'s
/// lock) and records any connected launch as ended (under `Helper`'s lock, never resurrecting a
/// deleted record).
fn end_connected(helper: &Running, targets: &[LiveTarget], server_pid: u32, reason: &str) {
	for target in targets {
		if connected_to(target.session, server_pid)
			&& helper.mark_ended(&target.agent, &target.namespace, &target.sid, reason)
		{
			eprintln!("{}: {reason}", target.sid);
		}
	}
}

unsafe extern "system" fn notify_callback(param: *const core::ffi::c_void) {
	if !param.is_null() {
		let notify = &*(param as *const SERVICE_NOTIFY_2W);
		if !notify.pContext.is_null() {
			let flag = &*(notify.pContext as *const AtomicBool);
			flag.store(true, Ordering::Release);
		}
	}
}

/// Waits until `service` enters `SERVICE_RUNNING` (using `NotifyServiceStatusChangeW` for immediate
/// wakeups on demand-start services like `WinHttpAutoProxySvc`) or `stop` is set.
fn wait_until_running(service: &str, stop: &AtomicBool, old_pid: Option<u32>) -> Option<u32> {
	let manager = unsafe { OpenSCManagerW(None, None, SC_MANAGER_CONNECT) }.ok();
	let svc_handle = manager.and_then(|mgr| {
		unsafe { OpenServiceW(mgr, &HSTRING::from(service), SERVICE_QUERY_STATUS) }.ok().map(|s| (mgr, s))
	});

	if let Some((mgr, svc)) = svc_handle {
		while !stop.load(Ordering::Acquire) {
			if let Some(pid) = service_pid(service).filter(|&p| Some(p) != old_pid) {
				unsafe {
					let _ = CloseServiceHandle(svc);
					let _ = CloseServiceHandle(mgr);
				}
				return Some(pid);
			}
			let fired = AtomicBool::new(false);
			let mut notify = SERVICE_NOTIFY_2W {
				dwVersion: SERVICE_NOTIFY_STATUS_CHANGE,
				pfnNotifyCallback: Some(notify_callback),
				pContext: (&fired as *const AtomicBool).cast_mut().cast(),
				..Default::default()
			};
			// Windows mutates `notify` in place when SCM delivers the notification.
			let status = unsafe {
				NotifyServiceStatusChangeW(
					svc,
					SERVICE_NOTIFY_RUNNING,
					(&mut notify as *mut SERVICE_NOTIFY_2W).cast_const(),
				)
			};
			if status == ERROR_SUCCESS.0 {
				// Alertable wait lets SCM deliver `notify_callback` immediately when the service starts.
				while !fired.load(Ordering::Acquire) && !stop.load(Ordering::Acquire) {
					unsafe {
						let _ = SleepEx(500, true);
					}
					if let Some(pid) = service_pid(service).filter(|&p| Some(p) != old_pid) {
						unsafe {
							let _ = CloseServiceHandle(svc);
							let _ = CloseServiceHandle(mgr);
						}
						return Some(pid);
					}
				}
			} else {
				std::thread::sleep(Duration::from_millis(100));
			}
		}
		unsafe {
			let _ = CloseServiceHandle(svc);
			let _ = CloseServiceHandle(mgr);
		}
		return None;
	}

	while !stop.load(Ordering::Acquire) {
		if let Some(pid) = service_pid(service).filter(|&p| Some(p) != old_pid) {
			return Some(pid);
		}
		std::thread::sleep(Duration::from_millis(100));
	}
	None
}

/// Watches `service` across demand-starts and restarts. Keeps the exited process handle open until
/// a new PID is observed so Windows cannot reuse the old PID across the transition, and never drops
/// out after a timeout without enforcing and checking `end_connected` once the service returns.
fn watch_service(helper: Arc<Running>, stop: Arc<AtomicBool>, service: &str) {
	let is_dns = service == DNS_SERVICE;
	let reason = restart_reason(service);

	while !stop.load(Ordering::Acquire) {
		let Some(pid) = service_pid(service) else {
			// Service is currently stopped (e.g. demand-start WinHttpAutoProxySvc). Wait for it to
			// start, then immediately deny its ports and check for connections made during startup.
			let Some(new_pid) = wait_until_running(service, &stop, None) else { return };
			enforce_after_start(&helper, &stop, service, new_pid, is_dns, &reason, Instant::now());
			continue;
		};

		let Ok(process) = (unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) }) else {
			std::thread::sleep(Duration::from_millis(250));
			continue;
		};
		// Keep `old_process` alive across the restart wait so Windows cannot reuse `pid`.
		let old_process = OwnedHandle(process);

		loop {
			if stop.load(Ordering::Acquire) {
				return;
			}
			let waited = unsafe { WaitForSingleObject(old_process.0, 500) };
			if waited == WAIT_OBJECT_0 {
				break;
			}
		}

		let started = Instant::now();
		let new_pid = if is_dns {
			// Use a 1 ms timer for the first 60 s for minimal DNS restart latency, then fall back to
			// SCM notification / polling indefinitely so a >60 s restart still enforces & checks
			// `end_connected` when Dnscache returns.
			unsafe { timeBeginPeriod(1) };
			let mut found = None;
			while !stop.load(Ordering::Acquire) && started.elapsed() < Duration::from_secs(60) {
				if let Some(now) = service_pid(service).filter(|&now| now != pid) {
					found = Some(now);
					break;
				}
				std::thread::sleep(Duration::from_millis(1));
			}
			unsafe { timeEndPeriod(1) };
			match found {
				Some(now) => now,
				None => match wait_until_running(service, &stop, Some(pid)) {
					Some(now) => now,
					None => return,
				},
			}
		} else {
			match wait_until_running(service, &stop, Some(pid)) {
				Some(now) => now,
				None => return,
			}
		};

		enforce_after_start(&helper, &stop, service, new_pid, is_dns, &reason, started);
		drop(old_process);
	}
}

fn enforce_after_start(
	helper: &Running,
	stop: &AtomicBool,
	service: &str,
	new_pid: u32,
	is_dns: bool,
	reason: &str,
	started: Instant,
) {
	if is_dns {
		unsafe { timeBeginPeriod(1) };
	}
	let deadline = Instant::now() + Duration::from_secs(15);
	let mut checked_targets: Option<Vec<LiveTarget>> = None;
	while !stop.load(Ordering::Acquire) && Instant::now() < deadline {
		// If the process already died again before creating its ports, let the outer loop handle it.
		if service_pid(service) != Some(new_pid) {
			break;
		}
		if let Ok((ports, targets)) = helper.enforce_service_for_restart(service) {
			if targets.is_empty() {
				break;
			}
			let ready = if is_dns { ports.iter().any(|p| p == DNS_PORT) } else { !ports.is_empty() };
			if ready {
				eprintln!(
					"{service} started/restarted; its ports deny the launches again ({} ms).",
					started.elapsed().as_millis()
				);
				checked_targets = Some(targets);
				break;
			}
		}
		std::thread::sleep(Duration::from_millis(if is_dns { 1 } else { 10 }));
	}
	if is_dns {
		unsafe { timeEndPeriod(1) };
	}
	if let Some(targets) = checked_targets {
		if let Some(now) = service_pid(service) {
			end_connected(helper, &targets, now, reason);
		}
	}
}
