//! Chopin's checkout projection: the Windows counterpart of the read-only share a Linux launch reads
//! the person's checkout through. Started by the connector, as the person, for one launch: it
//! projects `<checkout>` into `<root>`, a folder in the launch's sealed space that the launch's
//! account may only read, with Windows' Projected File System, so the launch reads the checkout live
//! and the checkout's own access never changes. It stops when its stdin closes, as when the connector
//! ends the launch or dies.
//!
//! Usage: chopin-checkout-projection <checkout> <root>

#![cfg_attr(not(windows), allow(dead_code))]

mod paths;
#[cfg(windows)]
mod provider;

#[cfg(windows)]
fn main() {
	let args: Vec<String> = std::env::args().skip(1).collect();
	let [checkout, root] = args.as_slice() else {
		eprintln!("Usage: chopin-checkout-projection <checkout> <root>");
		std::process::exit(2);
	};
	if let Err(message) = provider::serve(std::path::Path::new(checkout), std::path::Path::new(root)) {
		eprintln!("{message}");
		std::process::exit(1);
	}
}

#[cfg(not(windows))]
fn main() {
	eprintln!("chopin-checkout-projection runs on Windows only.");
	std::process::exit(2);
}
