//! The only way out of a session's compartment: a listener on its own 127.0.0.1, at the owner's
//! proxy port, that carries each connection to the owner's proxy in the host's compartment, opened
//! with the launch's line so the proxy serves it only while the launch is live.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use windows::Win32::Foundation::ERROR_SUCCESS;
use windows::Win32::NetworkManagement::IpHelper::SetCurrentThreadCompartmentId;
use windows::Win32::NetworkManagement::Ndis::NET_IF_COMPARTMENT_ID;

/// What a launch's connection opens with, before its request (the proxy's `LAUNCH_LINE`).
pub const LAUNCH_LINE: &str = "chopin-launch ";

/// The host's own compartment.
const HOST_COMPARTMENT: u32 = 1;

/// The sockets of a relay's connections, by connection, held so a stop can close them all. Every one
/// must be closed, its handle dropped, before Windows will delete the compartment it was made in.
type Held = Arc<Mutex<HashMap<u64, Vec<TcpStream>>>>;

struct Relay {
	stopped: Arc<AtomicBool>,
	connections: Held,
}

#[derive(Default)]
pub struct Relays {
	running: Mutex<HashMap<u32, Relay>>,
}

fn in_compartment(compartment: u32) -> Result<(), String> {
	let status = unsafe { SetCurrentThreadCompartmentId(NET_IF_COMPARTMENT_ID(compartment)) };
	if status == ERROR_SUCCESS {
		Ok(())
	} else {
		Err(format!("Windows couldn't enter network compartment {compartment} ({}).", status.0))
	}
}

impl Relays {
	pub fn start(&self, compartment: u32, port: u16, secret: &str, owner: &str) -> Result<(), String> {
		self.stop(compartment);
		let stopped = Arc::new(AtomicBool::new(false));
		let connections: Held = Arc::default();
		let (bound, listening) = mpsc::channel();
		let line = format!("{LAUNCH_LINE}{secret}\n");
		let owner = owner.to_string();
		let (stop, held) = (stopped.clone(), connections.clone());
		std::thread::spawn(move || {
			// A socket keeps the compartment of the thread that made it.
			let listener = in_compartment(compartment).and_then(|()| {
				TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port)))
					.and_then(|l| l.set_nonblocking(true).map(|()| l))
					.map_err(|e| format!("The relay couldn't listen on 127.0.0.1:{port} in the session's network: {e}"))
			});
			let listener = match listener {
				Ok(listener) => {
					let _ = bound.send(Ok(()));
					listener
				}
				Err(error) => {
					let _ = bound.send(Err(error));
					return;
				}
			};
			let mut next = 0u64;
			while !stop.load(Ordering::SeqCst) {
				match listener.accept() {
					Ok((inner, _)) => {
						next += 1;
						let (line, owner, held, id) = (line.clone(), owner.clone(), held.clone(), next);
						std::thread::spawn(move || {
							carry(inner, port, &line, &owner, &held, id);
							if let Ok(mut held) = held.lock() {
								held.remove(&id);
							}
						});
					}
					Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
						std::thread::sleep(Duration::from_millis(20))
					}
					Err(_) => std::thread::sleep(Duration::from_millis(20)),
				}
			}
		});
		listening.recv().map_err(|_| "The relay stopped as it started.".to_string())??;
		self.running
			.lock()
			.map_err(|_| "The relays' lock is broken.")?
			.insert(compartment, Relay { stopped, connections });
		Ok(())
	}

	pub fn stop(&self, compartment: u32) {
		let Ok(mut running) = self.running.lock() else { return };
		if let Some(relay) = running.remove(&compartment) {
			relay.stopped.store(true, Ordering::SeqCst);
			if let Ok(mut connections) = relay.connections.lock() {
				for stream in connections.values().flatten() {
					let _ = stream.shutdown(Shutdown::Both);
				}
				connections.clear();
			}
			// The accept loop sees the flag within its next poll, and drops the listener.
			std::thread::sleep(Duration::from_millis(60));
		}
	}
}

/// One connection out of the session: to the owner's proxy, which must still be the owner's.
fn carry(inner: TcpStream, port: u16, line: &str, owner: &str, held: &Mutex<HashMap<u64, Vec<TcpStream>>>, id: u64) {
	let _ = inner.set_nonblocking(false);
	if in_compartment(HOST_COMPARTMENT).is_err() {
		return;
	}
	// The proxy may have died and its port been taken by another user's process since the attach.
	if super::platform::listener_user(port).as_deref() != Some(owner) {
		return;
	}
	let Ok(mut outer) = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], port))) else { return };
	if outer.write_all(line.as_bytes()).is_err() {
		return;
	}
	let (Ok(inner_copy), Ok(outer_copy)) = (inner.try_clone(), outer.try_clone()) else { return };
	if let Ok(mut held) = held.lock() {
		if let (Ok(a), Ok(b)) = (inner.try_clone(), outer.try_clone()) {
			held.insert(id, vec![a, b]);
		}
	}
	let up = std::thread::spawn(move || pipe(inner_copy, outer_copy));
	pipe(outer, inner);
	let _ = up.join();
}

fn pipe(mut from: TcpStream, mut to: TcpStream) {
	let mut buffer = [0u8; 16 * 1024];
	loop {
		match from.read(&mut buffer) {
			Ok(0) | Err(_) => break,
			Ok(n) => {
				if to.write_all(&buffer[..n]).is_err() {
					break;
				}
			}
		}
	}
	let _ = to.shutdown(Shutdown::Write);
}
