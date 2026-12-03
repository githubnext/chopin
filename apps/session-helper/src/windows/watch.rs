//! Keeps the machine's endpoints denying the attached launches' accounts while the helper runs: a
//! session's process started since the last look, a quarter second at most after it starts; every
//! endpoint again each second, for UI ports a process made later; and the DNS Client's ports the
//! moment that service is running again after a restart, which makes them anew without the ACEs.

use std::collections::BTreeSet;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0};
use windows::Win32::Media::{timeBeginPeriod, timeEndPeriod};
use windows::Win32::System::Threading::{OpenProcess, WaitForSingleObject, INFINITE, PROCESS_SYNCHRONIZE};

use super::endpoints::{connected_to, enforce, enforce_service, enforce_ui, interactive_processes, service_pid};
use super::store::RegistryStore;
use crate::endpoints::{Agent, DNS_PORT, DNS_SERVICE};
use crate::helper::{agents_of, Record, Store};

/// Why a launch that reached the DNS Client in the moment after its restart must end.
pub const DNS_RESTART: &str =
	"The machine's DNS service restarted while this launch was starting a lookup, which then stayed open to it, so chopin ended the launch.";

/// Notes, for each launch with a process connected to the DNS Client's new process `dns`, that it
/// must end: such a connection was made before the ports denied it again, and lasts while that
/// process does. The connector ends it, saying why (see `crate::request::Ended`).
fn end_connected(agents: &[Agent], dns: u32) {
	for agent in agents.iter().filter(|agent| connected_to(agent.session, dns)) {
		if let Some(record) =
			RegistryStore.records().into_iter().find(|r| !r.deleting && r.sid.as_deref() == Some(agent.sid.as_str()))
		{
			RegistryStore.save(&Record { ended: Some(DNS_RESTART.into()), ..record });
			eprintln!("{}: {DNS_RESTART}", agent.sid);
		}
	}
}

fn attached() -> Vec<Agent> {
	agents_of(RegistryStore.records())
}

/// Starts both watchers, each on a thread of its own, for the life of the process.
pub fn start() {
	std::thread::spawn(|| {
		let mut seen = BTreeSet::new();
		for tick in 0u64.. {
			std::thread::sleep(Duration::from_millis(250));
			let agents = attached();
			let processes = interactive_processes();
			if agents.is_empty() {
				seen = processes.iter().map(|(pid, _)| *pid).collect();
				continue;
			}
			if tick % 4 == 0 {
				let _ = enforce(&agents, &[]);
			} else {
				let new: Vec<(u32, u32)> = processes.iter().copied().filter(|(pid, _)| !seen.contains(pid)).collect();
				if !new.is_empty() {
					enforce_ui(&agents, &new);
				}
			}
			seen = processes.iter().map(|(pid, _)| *pid).collect();
		}
	});
	std::thread::spawn(watch_dns);
}

/// Waits for the DNS Client's process to end, then, with a 1 ms timer, for its next one, and denies
/// its ports again as soon as its own port is made.
fn watch_dns() {
	loop {
		let Some(pid) = service_pid(DNS_SERVICE) else {
			std::thread::sleep(Duration::from_secs(1));
			continue;
		};
		let Ok(process) = (unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) }) else {
			std::thread::sleep(Duration::from_secs(1));
			continue;
		};
		let ended = unsafe { WaitForSingleObject(process, INFINITE) };
		unsafe {
			let _ = CloseHandle(process);
		}
		if ended != WAIT_OBJECT_0 {
			std::thread::sleep(Duration::from_secs(1));
			continue;
		}
		let started = Instant::now();
		unsafe { timeBeginPeriod(1) };
		while started.elapsed() < Duration::from_secs(60) {
			if service_pid(DNS_SERVICE).is_some_and(|now| now != pid) {
				let agents = attached();
				if agents.is_empty() {
					break;
				}
				if enforce_service(DNS_SERVICE, &agents).is_ok_and(|ports| ports.iter().any(|p| p == DNS_PORT)) {
					eprintln!(
						"The DNS Client restarted; its ports deny the launches again ({} ms after it ended).",
						started.elapsed().as_millis()
					);
					if let Some(now) = service_pid(DNS_SERVICE) {
						end_connected(&agents, now);
					}
					break;
				}
			}
			std::thread::sleep(Duration::from_millis(1));
		}
		unsafe { timeEndPeriod(1) };
	}
}
