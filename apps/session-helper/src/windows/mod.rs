//! The helper on Windows: its service, its pipe, and what it does to Windows.

mod endpoints;
mod groups;
mod pipe;
mod platform;
mod relay;
mod service;
mod sid;
mod store;
mod watch;

use crate::helper::Helper;
use platform::WindowsPlatform;
use store::RegistryStore;

/// The service's name, and the key its state is kept under.
pub const SERVICE: &str = "ChopinSessionHelper";
pub const STATE_KEY: &str = "SOFTWARE\\Chopin\\SessionHelper";

pub type Running = Helper<WindowsPlatform, RegistryStore>;

/// The helper of the owner recorded at install, with its sessions recovered.
pub fn running() -> Result<Running, String> {
	let owner = store::owner().ok_or("The helper isn't installed: no owner is recorded.")?;
	let helper = Helper { platform: WindowsPlatform::new(), store: RegistryStore, owner };
	helper.recover();
	Ok(helper)
}

/// `install <owner SID>` and `uninstall`, run elevated by Chopin's setup; `service`, run by the
/// service manager; `console`, the same as the service in a terminal, for tests.
pub fn main(args: Vec<String>) -> i32 {
	let result = match args.iter().map(String::as_str).collect::<Vec<_>>().as_slice() {
		["install", owner] => service::install(owner),
		["uninstall"] => service::uninstall(),
		["service"] => service::run(),
		["console"] => {
			endpoints::enable_debug_privilege();
			running().and_then(|helper| {
				watch::start();
				pipe::serve(&helper, &|| false)
			})
		}
		_ => Err("Usage: chopin-session-helper install <owner SID> | uninstall".into()),
	};
	match result {
		Ok(()) => 0,
		Err(message) => {
			eprintln!("{message}");
			1
		}
	}
}
