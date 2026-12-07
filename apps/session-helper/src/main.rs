//! Chopin's session helper: a Windows service, installed once with the owner's consent, that gives
//! each isolation session Chopin runs a launch in a network compartment of its own, whose only way
//! out is a relay to the owner's allow-list proxy. It takes requests only from the person it was
//! installed for, on a named pipe, and acts only on sessions Windows made for that person's Chopin.

#![cfg_attr(not(windows), allow(dead_code))]

mod agent_locks;
mod endpoints;
mod helper;
mod jobs;
mod namespace;
mod request;
#[cfg(windows)]
mod windows;

#[cfg(windows)]
fn main() {
	std::process::exit(windows::main(std::env::args().skip(1).collect()));
}

#[cfg(not(windows))]
fn main() {
	eprintln!("chopin-session-helper runs on Windows only.");
	std::process::exit(2);
}
