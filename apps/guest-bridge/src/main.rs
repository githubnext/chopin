//! Chopin's guest bridge: a Windows service in a Planner's Windows guest that relays each connection the host makes
//! to the guest's vsock port 1002 to the guest's launcher, over a named pipe only the launcher may use.
//!
//! It runs as LocalService with its own service SID (`NT SERVICE\ChopinGuestBridge`), the one account besides
//! SYSTEM the guest image opens its VirtIO socket device to, and refuses to start unless that device is shut to every
//! other account. It accepts only the host (CID 2). It makes the pipe `\\.\pipe\chopin-guest-launcher` itself, open
//! to SYSTEM and the launcher's account alone, and the launcher keeps idle connections ("lanes") to it; each host
//! connection takes one lane the bridge has checked, by the identity the lane's first line carries, and the two are
//! relayed byte for byte until either ends. It reads and logs nothing of what it relays.
//!
//! Usage: started by the service manager as `ChopinGuestBridge`; it takes no arguments.

#![cfg_attr(not(windows), allow(dead_code))]

mod gate;
mod offer;
#[cfg(windows)]
mod windows;

fn main() {
	if std::env::args_os().len() > 1 {
		eprintln!("chopin-guest-bridge takes no arguments: the service manager starts it as ChopinGuestBridge.");
		std::process::exit(2);
	}
	#[cfg(windows)]
	if let Err(error) = windows::service::run() {
		eprintln!("chopin-guest-bridge: {error}");
		std::process::exit(1);
	}
	#[cfg(not(windows))]
	{
		eprintln!("chopin-guest-bridge runs on Windows only.");
		std::process::exit(1);
	}
}
