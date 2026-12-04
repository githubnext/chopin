//! The helper on Windows: its service, its pipe, and what it does to Windows.

mod endpoints;
mod groups;
mod jobs;
mod leftovers;
mod pipe;
mod platform;
mod relay;
mod service;
mod sid;
mod store;
mod watch;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

use windows::core::PCWSTR;
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::System::Threading::CreateEventW;

use crate::helper::Helper;
use platform::WindowsPlatform;
use store::RegistryStore;

/// The service's name, and the key its state is kept under.
pub const SERVICE: &str = "ChopinSessionHelper";
pub const STATE_KEY: &str = "SOFTWARE\\Chopin\\SessionHelper";

pub type Running = Helper<WindowsPlatform, RegistryStore>;

/// The helper of the owner recorded at install, with async namespace deletion wired to its state
/// lock and its sessions recovered.
pub fn running() -> Result<Arc<Running>, String> {
	let owner = store::owner().ok_or("The helper isn't installed: no owner is recorded.")?;
	// On only for the moment a launch's job is made.
	jobs::drop_permanent_privilege();
	let helper = Arc::new(Helper::new(WindowsPlatform::new(), RegistryStore::new(), owner));
	let done_helper = helper.clone();
	helper.platform.on_namespace_deleted(move |agent, namespace| {
		done_helper.complete_namespace_delete(agent, namespace);
	});
	helper.recover();
	Ok(helper)
}

/// `install <owner SID>` and `uninstall`, run elevated by Chopin's setup; `service`, run by the
/// service manager; `console`, the same as the service in a terminal, for tests.
pub fn main(args: Vec<String>) -> i32 {
	let result = match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
		// What a launch's programs are started by, as the launch's account.
		["launch", job] => return jobs::launch(job),
		["install", owner] => service::install(owner),
		["uninstall"] => service::uninstall(),
		// What setup asks before it is done: whether Windows gives a launch a network of its own here.
		["probe"] => crate::helper::probe_network(&platform::WindowsPlatform::new()),
		["service"] => service::run(),
		["console"] => {
			if let Err(err) = endpoints::enable_debug_privilege() {
				eprintln!("Warning: couldn't enable SeDebugPrivilege: {err}");
			}
			running().and_then(|helper| {
				let stop_flag = Arc::new(AtomicBool::new(false));
				let stop_event = unsafe { CreateEventW(None, true, false, PCWSTR::null()) }
					.map_err(|e| format!("Couldn't make console stop event: {e}"))?;
				let watchers = watch::start(helper.clone(), stop_flag.clone());
				let served = pipe::serve(&helper, stop_event, false, || {});
				stop_flag.store(true, Ordering::SeqCst);
				watchers.join();
				helper.platform.stop_all_relays();
				unsafe {
					let _ = CloseHandle(stop_event);
				}
				served
			})
		}
		_ => Err("Usage: chopin-session-helper install <owner SID> | uninstall | probe".into()),
	};
	match result {
		Ok(()) => 0,
		Err(message) => {
			eprintln!("{message}");
			1
		}
	}
}
