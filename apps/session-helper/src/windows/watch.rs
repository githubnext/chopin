//! Keeps every process of an attached launch's account in its launch's job, a quarter second at most
//! after it starts, and each Chopin's launches held to its limits together, every second (see
//! `crate::jobs`). Keeps the machine's endpoints denying the attached launches' accounts while the helper runs: a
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
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use windows::core::HSTRING;
use windows::Win32::Foundation::{CloseHandle, ERROR_SUCCESS, HANDLE, WAIT_IO_COMPLETION, WAIT_OBJECT_0};
use windows::Win32::Media::{timeBeginPeriod, timeEndPeriod};
use windows::Win32::System::Services::{
	CloseServiceHandle, NotifyServiceStatusChangeW, OpenSCManagerW, OpenServiceW, SC_HANDLE, SC_MANAGER_CONNECT,
	SERVICE_NOTIFY_2W, SERVICE_NOTIFY_RUNNING, SERVICE_NOTIFY_STATUS_CHANGE, SERVICE_QUERY_STATUS,
};
use windows::Win32::System::Threading::{
	OpenProcess, SleepEx, WaitForMultipleObjects, WaitForSingleObject, PROCESS_SYNCHRONIZE,
};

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

struct ScHandle(SC_HANDLE);
impl Drop for ScHandle {
	fn drop(&mut self) {
		unsafe {
			let _ = CloseServiceHandle(self.0);
		}
	}
}

/// How long the owner watch waits before it looks again at which owners there are, for one attached since.
const OWNER_WAIT_MS: u32 = 50;

/// One look of the owner watch: waits up to `OWNER_WAIT_MS` for any watched owner to exit (the first 63 in one wait,
/// any more looked at after), then ends each launch whose owner has. The owners are held (`Arc`) while they're
/// waited on, so no handle is closed under the wait.
fn watch_owners(helper: &Running) {
	let watched = helper.watched_owners();
	if watched.is_empty() {
		std::thread::sleep(Duration::from_millis(OWNER_WAIT_MS as u64));
		return;
	}
	let handles: Vec<HANDLE> =
		watched.iter().take(63).map(|(_, w)| HANDLE(w.owner.handle() as *mut core::ffi::c_void)).collect();
	let _ = unsafe { WaitForMultipleObjects(&handles, false, OWNER_WAIT_MS) };
	// Each by the very owner the wait held: a launch attached under the same name since is another's.
	for (agent, watched) in &watched {
		if watched.owner.exited() {
			helper.owner_ended(agent, &watched.owner);
		}
	}
}

/// Which of the owner watch's two threads run: the one that waits on owners, and the one that ends their launches,
/// whose stops may take seconds that the waits never wait for. The helper offers `endWithOwner` only while both do.
static OWNER_THREADS: [AtomicBool; 2] = [AtomicBool::new(false), AtomicBool::new(false)];

/// Marks one owner-watch thread running for as long as it lives. One that ends while the service isn't stopping ends
/// the service too, its launches unwatched otherwise: the service manager starts it again, and a helper that starts
/// ends every launch attached with endWithOwner (`Helper::recover`). A panic does the same, as the crate aborts on one.
struct OwnerThread<'a>(&'a Running, usize, &'a AtomicBool);
impl<'a> OwnerThread<'a> {
	fn start(helper: &'a Running, which: usize, stop: &'a AtomicBool) -> Self {
		OWNER_THREADS[which].store(true, Ordering::SeqCst);
		helper.set_owner_watch(OWNER_THREADS.iter().all(|t| t.load(Ordering::SeqCst)));
		OwnerThread(helper, which, stop)
	}
}
impl Drop for OwnerThread<'_> {
	fn drop(&mut self) {
		OWNER_THREADS[self.1].store(false, Ordering::SeqCst);
		self.0.set_owner_watch(false);
		if !self.2.load(Ordering::Acquire) {
			eprintln!("The owner watch ended while the helper wasn't stopping; the helper ends, to start again.");
			std::process::abort();
		}
	}
}

/// Heap-pinned `NotifyServiceStatusChangeW` registration. On drop, ALWAYS closes the service handle
/// first (stopping SCM from queuing any new APC) and then drains every already-queued APC on this
/// thread with `SleepEx(0, true)` before `notify` and `fired` are freed, so a queued APC can never
/// dereference freed memory or a dead stack frame.
struct PendingNotify {
	svc: Option<ScHandle>,
	_mgr: ScHandle,
	notify: Box<SERVICE_NOTIFY_2W>,
	fired: Box<AtomicBool>,
}

impl PendingNotify {
	fn register(service: &str) -> Option<Self> {
		let mgr = ScHandle(unsafe { OpenSCManagerW(None, None, SC_MANAGER_CONNECT) }.ok()?);
		let svc = ScHandle(unsafe { OpenServiceW(mgr.0, &HSTRING::from(service), SERVICE_QUERY_STATUS) }.ok()?);
		let fired = Box::new(AtomicBool::new(false));
		let mut notify = Box::new(SERVICE_NOTIFY_2W {
			dwVersion: SERVICE_NOTIFY_STATUS_CHANGE,
			pfnNotifyCallback: Some(notify_callback),
			pContext: (&*fired as *const AtomicBool).cast_mut().cast(),
			..Default::default()
		});
		// Windows mutates `notify` in place when SCM delivers the notification.
		let status = unsafe {
			NotifyServiceStatusChangeW(
				svc.0,
				SERVICE_NOTIFY_RUNNING,
				(&mut *notify as *mut SERVICE_NOTIFY_2W).cast_const(),
			)
		};
		if status != ERROR_SUCCESS.0 {
			return None;
		}
		Some(Self { svc: Some(svc), _mgr: mgr, notify, fired })
	}

	fn is_fired(&self) -> bool {
		self.fired.load(Ordering::Acquire)
	}
}

impl Drop for PendingNotify {
	fn drop(&mut self) {
		// 1. Close the service handle so SCM cannot queue any new APCs.
		self.svc.take();
		// 2. Drain any APC SCM already queued to this thread while `notify` and `fired` are still
		//    alive on the heap.
		while unsafe { SleepEx(0, true) } == WAIT_IO_COMPLETION.0 {}
		let _ = &self.notify;
	}
}

/// Handles for all running watcher threads so service shutdown can join them cleanly before
/// reporting `SERVICE_STOPPED`.
pub struct Watchers(Vec<JoinHandle<()>>);

impl Watchers {
	pub fn join(self) {
		for handle in self.0 {
			let _ = handle.join();
		}
	}
}

/// Starts the periodic UI/endpoint watcher and one start/restart watcher per watched service.
pub fn start(helper: Arc<Running>, stop: Arc<AtomicBool>) -> Watchers {
	let mut handles = Vec::new();
	let periodic_helper = helper.clone();
	let periodic_stop = stop.clone();
	match std::thread::Builder::new().name("endpoint-watch".into()).spawn(move || {
		let mut seen = BTreeSet::new();
		let mut tick = 0u64;
		while !periodic_stop.load(Ordering::Acquire) {
			std::thread::sleep(Duration::from_millis(250));
			if periodic_stop.load(Ordering::Acquire) {
				break;
			}
			// Every process of a launch's account joins its job, a quarter second at most after it starts.
			periodic_helper.job_tick();
			let processes = interactive_processes();
			if (tick & 3) == 0 {
				periodic_helper.watch_tick();
				// Each Chopin's launches' limits, from what each uses now, once a second.
				periodic_helper.pool_tick();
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
		Ok(handle) => handles.push(handle),
		Err(err) => eprintln!("Couldn't start periodic endpoint watcher: {err}"),
	}

	// What Windows says of launches' jobs' memory, acted on as it comes: a Planner that presses into
	// what its builds hold has a build ended at once, never waiting for the pass a second apart.
	if helper.platform.hears_memory() {
		let memory_helper = helper.clone();
		let memory_stop = stop.clone();
		match std::thread::Builder::new().name("memory-watch".into()).spawn(move || {
			while !memory_stop.load(Ordering::Acquire) {
				if let Some((job, event)) = memory_helper.platform.memory_event(250) {
					memory_helper.memory_event(&job, event);
				}
			}
		}) {
			Ok(handle) => handles.push(handle),
			Err(err) => eprintln!("Couldn't start the memory watcher: {err}"),
		}
	}

	// The processes that attached launches with endWithOwner: each launch ends the moment its owner exits.
	let owner_helper = helper.clone();
	let owner_stop = stop.clone();
	match std::thread::Builder::new().name("owner-watch".into()).spawn(move || {
		let _running = OwnerThread::start(&owner_helper, 0, &owner_stop);
		while !owner_stop.load(Ordering::Acquire) {
			watch_owners(&owner_helper);
		}
	}) {
		Ok(handle) => handles.push(handle),
		Err(err) => eprintln!("Couldn't start the owner watcher, so no launch is attached with endWithOwner: {err}"),
	}
	let end_helper = helper.clone();
	let end_stop = stop.clone();
	match std::thread::Builder::new().name("owner-end".into()).spawn(move || {
		let _running = OwnerThread::start(&end_helper, 1, &end_stop);
		while !end_stop.load(Ordering::Acquire) {
			end_helper.end_pending();
			std::thread::sleep(Duration::from_millis(OWNER_WAIT_MS as u64));
		}
	}) {
		Ok(handle) => handles.push(handle),
		Err(err) => eprintln!("Couldn't start the owner ender, so no launch is attached with endWithOwner: {err}"),
	}

	// What ended launches' accounts left, on a thread of its own: a sweep can take seconds, which
	// the job sweep above never waits for.
	let leftovers_helper = helper.clone();
	let leftovers_stop = stop.clone();
	match std::thread::Builder::new().name("leftovers-watch".into()).spawn(move || {
		while !leftovers_stop.load(Ordering::Acquire) {
			for refused in leftovers_helper.leftovers_tick() {
				eprintln!("{refused}");
			}
			for _ in 0..40 {
				if leftovers_stop.load(Ordering::Acquire) {
					break;
				}
				std::thread::sleep(Duration::from_millis(250));
			}
		}
	}) {
		Ok(handle) => handles.push(handle),
		Err(err) => eprintln!("Couldn't start the leftovers watcher: {err}"),
	}

	for service in SERVICES {
		let svc_helper = helper.clone();
		let svc_stop = stop.clone();
		match std::thread::Builder::new()
			.name(format!("watch-{service}"))
			.spawn(move || watch_service(svc_helper, svc_stop, service))
		{
			Ok(handle) => handles.push(handle),
			Err(err) => eprintln!("Couldn't start watcher for {service}: {err}"),
		}
	}
	Watchers(handles)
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
	while !stop.load(Ordering::Acquire) {
		if let Some(pid) = service_pid(service).filter(|&p| Some(p) != old_pid) {
			return Some(pid);
		}
		if let Some(pending) = PendingNotify::register(service) {
			// Alertable wait lets SCM deliver `notify_callback` immediately when the service starts.
			// Dropping `pending` on any early exit closes `svc` and drains any already-queued APC
			// before freeing `notify` and `fired`.
			while !pending.is_fired() && !stop.load(Ordering::Acquire) {
				unsafe {
					let _ = SleepEx(500, true);
				}
				if let Some(pid) = service_pid(service).filter(|&p| Some(p) != old_pid) {
					return Some(pid);
				}
			}
		} else {
			std::thread::sleep(Duration::from_millis(100));
		}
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

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn pending_notify_drop_drains_queued_apc_before_freeing_state() {
		// Register SERVICE_NOTIFY_RUNNING against an already-running Windows service (Dnscache),
		// causing SCM to immediately queue an APC on this thread, then drop `PendingNotify`
		// WITHOUT waiting for it first — reproducing the early-return scenario. Subsequent
		// alertable waits must find zero queued APCs referencing freed memory.
		for _ in 0..20 {
			let pending = PendingNotify::register(DNS_SERVICE).expect("Dnscache should be queryable");
			drop(pending);
			// If `Drop` failed to drain the queued APC, this alertable wait would execute
			// `notify_callback` against freed heap memory.
			assert_eq!(unsafe { SleepEx(0, true) }, 0);
		}
	}
}
