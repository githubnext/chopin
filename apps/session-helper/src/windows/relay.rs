//! The only way out of a session's compartment: a listener on its own 127.0.0.1, at the owner's
//! proxy port, that carries each connection to the owner's proxy in the host's compartment, opened
//! with the launch's line so the proxy serves it only while the launch is live.
//!
//! Each compartment runs one non-blocking `WSAPoll` event loop on a single thread, with bounded
//! per-relay and global connection caps, connect and idle timeouts, and synchronous teardown so no
//! socket handle outlives `stop()`.

use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::os::windows::io::{AsRawSocket, FromRawSocket};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use windows::Win32::Foundation::ERROR_SUCCESS;
use windows::Win32::NetworkManagement::IpHelper::SetCurrentThreadCompartmentId;
use windows::Win32::NetworkManagement::Ndis::NET_IF_COMPARTMENT_ID;
use windows::Win32::Networking::WinSock::{
	connect, getsockopt, setsockopt, socket, WSAGetLastError, WSAPoll, AF_INET, IN_ADDR, IN_ADDR_0, IPPROTO_TCP,
	LINGER, POLLERR, POLLHUP, POLLNVAL, POLLRDNORM, POLLWRNORM, SOCKADDR, SOCKADDR_IN, SOCKET, SOCKET_ERROR,
	SOCK_STREAM, SOL_SOCKET, SO_ERROR, SO_LINGER, WSAEINPROGRESS, WSAEWOULDBLOCK, WSAPOLLFD, WSAPOLL_EVENT_FLAGS,
};

/// What a launch's connection opens with, before its request (the proxy's `LAUNCH_LINE`).
pub const LAUNCH_LINE: &str = "chopin-launch ";

/// What the relay asks of the owner, each time before it reaches the proxy and again before it sends anything.
pub enum OwnerCheck<'a> {
	/// Whether every listener on 127.0.0.1 at this port in the host's compartment is the owner's, before it connects.
	Listener(u16),
	/// Whether the process at the other end of this connection, now connected, is the owner's: a listener can go, and
	/// another take its port, between the first check and the connection.
	Peer(&'a TcpStream),
}

/// The host's own compartment.
const HOST_COMPARTMENT: u32 = 1;

/// Maximum simultaneous connections carried for one launch's relay.
pub const MAX_CONNS_PER_RELAY: usize = 128;
/// Maximum simultaneous connections carried across all relays in the helper process.
pub const MAX_CONNS_TOTAL: usize = 512;
/// Maximum time allowed to connect to the host proxy before dropping the connection.
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
/// Maximum idle time with no read or write activity in either direction before closing.
pub const IDLE_TIMEOUT: Duration = Duration::from_secs(300);

const POLL_WAIT_MS: i32 = 50;
const BUF_CAP: usize = 16 * 1024;
/// Bound accepts handled per poll tick so a flood of rejected connects cannot starve active streams.
const MAX_ACCEPTS_PER_TICK: usize = 32;

#[derive(Debug, Clone, Copy)]
struct Limits {
	max_per_relay: usize,
	max_total: usize,
	connect_timeout: Duration,
	idle_timeout: Duration,
}

impl Default for Limits {
	fn default() -> Self {
		Self {
			max_per_relay: MAX_CONNS_PER_RELAY,
			max_total: MAX_CONNS_TOTAL,
			connect_timeout: CONNECT_TIMEOUT,
			idle_timeout: IDLE_TIMEOUT,
		}
	}
}

struct Relay {
	stopped: Arc<AtomicBool>,
	thread: Option<JoinHandle<()>>,
}

impl Drop for Relay {
	fn drop(&mut self) {
		self.stopped.store(true, Ordering::SeqCst);
		if let Some(thread) = self.thread.take() {
			let _ = thread.join();
		}
	}
}

#[derive(Default)]
pub struct Relays {
	/// Each compartment's relay, with the number its start answered.
	running: Mutex<HashMap<u32, (u64, Relay)>>,
	total_conns: Arc<AtomicUsize>,
	/// How many relays were started: each start's number, so no two starts answer the same.
	started: AtomicU64,
}

impl Drop for Relays {
	fn drop(&mut self) {
		self.stop_all();
	}
}

fn in_compartment(compartment: u32) -> Result<(), String> {
	let status = unsafe { SetCurrentThreadCompartmentId(NET_IF_COMPARTMENT_ID(compartment)) };
	if status == ERROR_SUCCESS {
		Ok(())
	} else {
		Err(format!("Windows couldn't enter network compartment {compartment} ({}).", status.0))
	}
}

/// Counts one active connection against the process-wide cap and releases it on drop.
struct Slot(Arc<AtomicUsize>);

impl Slot {
	fn try_acquire(counter: &Arc<AtomicUsize>, max: usize) -> Option<Self> {
		let mut current = counter.load(Ordering::Acquire);
		loop {
			if current >= max {
				return None;
			}
			match counter.compare_exchange_weak(current, current + 1, Ordering::AcqRel, Ordering::Acquire) {
				Ok(_) => return Some(Self(counter.clone())),
				Err(actual) => current = actual,
			}
		}
	}
}

impl Drop for Slot {
	fn drop(&mut self) {
		self.0.fetch_sub(1, Ordering::AcqRel);
	}
}

struct Buf {
	data: Vec<u8>,
	pos: usize,
}

impl Buf {
	fn new() -> Self {
		Self { data: Vec::new(), pos: 0 }
	}

	fn from_bytes(bytes: &[u8]) -> Self {
		Self { data: bytes.to_vec(), pos: 0 }
	}

	fn pending(&self) -> &[u8] {
		&self.data[self.pos..]
	}

	fn is_empty(&self) -> bool {
		self.pos >= self.data.len()
	}

	fn free_space(&self) -> usize {
		BUF_CAP.saturating_sub(self.data.len() - self.pos)
	}

	fn consume(&mut self, n: usize) {
		self.pos += n;
		if self.pos >= self.data.len() {
			self.data.clear();
			self.pos = 0;
		}
	}

	fn compact_if_needed(&mut self) {
		if self.pos > 0 && self.data.len() >= BUF_CAP {
			self.data.drain(..self.pos);
			self.pos = 0;
		}
	}

	fn push_slice(&mut self, bytes: &[u8]) {
		self.compact_if_needed();
		self.data.extend_from_slice(bytes);
	}
}

enum State {
	Connecting {
		started: Instant,
	},
	Open {
		i2o: Buf,
		o2i: Buf,
		inner_eof: bool,
		outer_eof: bool,
		inner_shutdown_w: bool,
		outer_shutdown_w: bool,
		last_activity: Instant,
	},
}

struct Conn {
	inner: TcpStream,
	outer: TcpStream,
	state: State,
	_slot: Slot,
}

impl Conn {
	fn shutdown_both(&self) {
		let _ = self.inner.shutdown(Shutdown::Both);
		let _ = self.outer.shutdown(Shutdown::Both);
	}

	/// Both sockets reset as they close, so neither peer takes a stream the other side broke off for
	/// one that ended: a FIN after a reset would pass a cut reply or request on as whole.
	fn reset_both(&self) {
		reset_on_close(&self.inner);
		reset_on_close(&self.outer);
	}
}

/// What a connection does after a step.
#[derive(Debug, PartialEq, Eq)]
enum Next {
	CarryOn,
	/// Both directions ended, or it never opened or went idle: each side is shut down cleanly.
	End,
	/// A side was reset or failed while data could still flow: each side is reset.
	Break,
}

/// Makes closing `stream` send a reset rather than a FIN (`SO_LINGER` on, with no wait).
fn reset_on_close(stream: &TcpStream) {
	let linger = LINGER { l_onoff: 1, l_linger: 0 };
	let bytes = unsafe { std::slice::from_raw_parts((&linger as *const LINGER).cast::<u8>(), size_of::<LINGER>()) };
	unsafe { setsockopt(SOCKET(stream.as_raw_socket() as usize), SOL_SOCKET, SO_LINGER, Some(bytes)) };
}

/// Starts a non-blocking TCP connection to `127.0.0.1:<port>` in the current thread's compartment.
fn connect_nonblocking(port: u16) -> std::io::Result<TcpStream> {
	let raw = unsafe { socket(AF_INET.0 as i32, SOCK_STREAM, IPPROTO_TCP.0) }
		.map_err(|_| std::io::Error::from_raw_os_error(unsafe { WSAGetLastError().0 }))?;
	// Wrap immediately so any subsequent error closes the socket cleanly.
	let stream = unsafe { TcpStream::from_raw_socket(raw.0 as u64) };
	stream.set_nonblocking(true)?;
	let addr = SOCKADDR_IN {
		sin_family: AF_INET,
		sin_port: port.to_be(),
		sin_addr: IN_ADDR { S_un: IN_ADDR_0 { S_addr: u32::from_ne_bytes([127, 0, 0, 1]) } },
		sin_zero: [0; 8],
	};
	let rc = unsafe {
		connect(
			SOCKET(stream.as_raw_socket() as usize),
			(&addr as *const SOCKADDR_IN).cast::<SOCKADDR>(),
			size_of::<SOCKADDR_IN>() as i32,
		)
	};
	if rc == SOCKET_ERROR {
		let err = unsafe { WSAGetLastError() };
		if err != WSAEWOULDBLOCK && err != WSAEINPROGRESS {
			return Err(std::io::Error::from_raw_os_error(err.0));
		}
	}
	Ok(stream)
}

fn socket_error(stream: &TcpStream) -> Option<i32> {
	let mut err: i32 = 0;
	let mut len = size_of::<i32>() as i32;
	let rc = unsafe {
		getsockopt(
			SOCKET(stream.as_raw_socket() as usize),
			SOL_SOCKET,
			SO_ERROR,
			windows::core::PSTR((&mut err as *mut i32).cast::<u8>()),
			&mut len,
		)
	};
	(rc == 0).then_some(err)
}

fn read_into(stream: &mut TcpStream, buf: &mut Buf) -> Result<Option<usize>, ()> {
	let room = buf.free_space();
	if room == 0 {
		return Ok(Some(0));
	}
	let mut tmp = [0u8; 4096];
	let limit = room.min(tmp.len());
	match stream.read(&mut tmp[..limit]) {
		Ok(0) => Ok(None),
		Ok(n) => {
			buf.push_slice(&tmp[..n]);
			Ok(Some(n))
		}
		Err(e) if e.kind() == ErrorKind::WouldBlock => Ok(Some(0)),
		Err(_) => Err(()),
	}
}

fn write_from(stream: &mut TcpStream, buf: &mut Buf) -> Result<usize, ()> {
	if buf.is_empty() {
		return Ok(0);
	}
	match stream.write(buf.pending()) {
		Ok(0) => Err(()),
		Ok(n) => {
			buf.consume(n);
			Ok(n)
		}
		Err(e) if e.kind() == ErrorKind::WouldBlock => Ok(0),
		Err(_) => Err(()),
	}
}

#[allow(clippy::too_many_arguments)]
fn start_loop<F>(
	compartment: Option<u32>,
	listen_port: u16,
	target_port: u16,
	line: String,
	owner_ok: F,
	limits: Limits,
	total_conns: Arc<AtomicUsize>,
	poll_count: Option<Arc<AtomicUsize>>,
) -> Result<(u16, Relay), String>
where
	F: Fn(OwnerCheck<'_>) -> bool + Send + 'static,
{
	let stopped = Arc::new(AtomicBool::new(false));
	let stop = stopped.clone();
	let (bound_tx, bound_rx) = mpsc::channel();
	let thread = std::thread::Builder::new()
		.name(format!("relay-{}", compartment.unwrap_or(0)))
		.spawn(move || {
			let setup = (|| -> Result<TcpListener, String> {
				if let Some(c) = compartment {
					in_compartment(c)?;
				}
				let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], listen_port)))
					.and_then(|l| l.set_nonblocking(true).map(|()| l))
					.map_err(|e| {
						format!("The relay couldn't listen on 127.0.0.1:{listen_port} in the session's network: {e}")
					})?;
				if compartment.is_some() {
					// Keep the thread in the host compartment so every `outer` socket created on it
					// connects to the host's allow-list proxy, while `listener` and every accepted
					// `inner` socket remain in the session's compartment.
					in_compartment(HOST_COMPARTMENT)?;
				}
				Ok(listener)
			})();
			let listener = match setup {
				Ok(listener) => {
					let port = listener.local_addr().map(|a| a.port()).unwrap_or(listen_port);
					let _ = bound_tx.send(Ok(port));
					listener
				}
				Err(error) => {
					let _ = bound_tx.send(Err(error));
					return;
				}
			};
			run_loop(
				listener,
				target_port,
				line.as_bytes(),
				&owner_ok,
				&stop,
				limits,
				&total_conns,
				poll_count.as_deref(),
			);
		})
		.map_err(|e| format!("The relay couldn't start its thread: {e}"))?;

	let bound_port = match bound_rx.recv() {
		Ok(Ok(port)) => port,
		Ok(Err(error)) => {
			let _ = thread.join();
			return Err(error);
		}
		Err(_) => {
			let _ = thread.join();
			return Err("The relay stopped as it started.".to_string());
		}
	};
	Ok((bound_port, Relay { stopped, thread: Some(thread) }))
}

#[allow(clippy::too_many_arguments)]
fn run_loop<F>(
	listener: TcpListener,
	target_port: u16,
	launch_line: &[u8],
	owner_ok: &F,
	stop: &AtomicBool,
	limits: Limits,
	total_conns: &Arc<AtomicUsize>,
	poll_count: Option<&AtomicUsize>,
) where
	F: Fn(OwnerCheck<'_>) -> bool,
{
	let mut conns: Vec<Conn> = Vec::new();
	let mut fds: Vec<WSAPOLLFD> = Vec::new();
	let mut entries: Vec<(usize, bool)> = Vec::new();
	let zero = WSAPOLL_EVENT_FLAGS(0);

	while !stop.load(Ordering::Acquire) {
		fds.clear();
		entries.clear();

		let accept_index = if conns.len() < limits.max_per_relay
			&& total_conns.load(Ordering::Acquire) < limits.max_total
		{
			let idx = fds.len();
			fds.push(WSAPOLLFD { fd: SOCKET(listener.as_raw_socket() as usize), events: POLLRDNORM, revents: zero });
			Some(idx)
		} else {
			None
		};

		for (idx, conn) in conns.iter().enumerate() {
			match &conn.state {
				State::Connecting { .. } => {
					fds.push(WSAPOLLFD {
						fd: SOCKET(conn.outer.as_raw_socket() as usize),
						events: POLLWRNORM,
						revents: zero,
					});
					entries.push((idx, false));
				}
				State::Open { i2o, o2i, inner_eof, outer_eof, .. } => {
					let mut in_ev = zero;
					if !*inner_eof && i2o.free_space() > 0 {
						in_ev |= POLLRDNORM;
					}
					if !o2i.is_empty() {
						in_ev |= POLLWRNORM;
					}
					let mut out_ev = zero;
					if !*outer_eof && o2i.free_space() > 0 {
						out_ev |= POLLRDNORM;
					}
					if !i2o.is_empty() {
						out_ev |= POLLWRNORM;
					}
					// Only poll sockets we actually want events on: WSAPoll always reports POLLHUP
					// after a peer FIN even when `events == 0`, which would busy-spin on half-close
					// or full-buffer backpressure.
					if in_ev != zero {
						fds.push(WSAPOLLFD {
							fd: SOCKET(conn.inner.as_raw_socket() as usize),
							events: in_ev,
							revents: zero,
						});
						entries.push((idx, true));
					}
					if out_ev != zero {
						fds.push(WSAPOLLFD {
							fd: SOCKET(conn.outer.as_raw_socket() as usize),
							events: out_ev,
							revents: zero,
						});
						entries.push((idx, false));
					}
				}
			}
		}

		if let Some(counter) = poll_count {
			counter.fetch_add(1, Ordering::Relaxed);
		}
		if fds.is_empty() {
			std::thread::sleep(Duration::from_millis(POLL_WAIT_MS as u64));
		} else {
			let rc = unsafe { WSAPoll(fds.as_mut_ptr(), fds.len() as u32, POLL_WAIT_MS) };
			if rc == SOCKET_ERROR {
				std::thread::sleep(Duration::from_millis(10));
				continue;
			}
		}

		if stop.load(Ordering::Acquire) {
			break;
		}

		let now = Instant::now();

		// Process ready connection events before accepting new ones.
		let mut revents_by_conn: Vec<(WSAPOLL_EVENT_FLAGS, WSAPOLL_EVENT_FLAGS)> = vec![(zero, zero); conns.len()];
		let offset = usize::from(accept_index.is_some());
		for (slot_i, &(conn_idx, is_inner)) in entries.iter().enumerate() {
			let rev = fds[offset + slot_i].revents;
			if is_inner {
				revents_by_conn[conn_idx].0 = rev;
			} else {
				revents_by_conn[conn_idx].1 = rev;
			}
		}

		let mut conn_i = 0;
		while conn_i < conns.len() {
			let (in_rev, out_rev) = revents_by_conn[conn_i];
			let next = step_conn(&mut conns[conn_i], in_rev, out_rev, launch_line, owner_ok, now, limits);
			if next == Next::CarryOn {
				conn_i += 1;
			} else {
				if next == Next::Break {
					conns[conn_i].reset_both();
				} else {
					conns[conn_i].shutdown_both();
				}
				conns.swap_remove(conn_i);
				revents_by_conn.swap_remove(conn_i);
			}
		}

		// Accept new connections up to the per-relay, global, and per-tick limits.
		if let Some(idx) = accept_index {
			if (fds[idx].revents & POLLRDNORM) != zero {
				let mut accepted_this_tick = 0usize;
				while conns.len() < limits.max_per_relay
					&& accepted_this_tick < MAX_ACCEPTS_PER_TICK
					&& !stop.load(Ordering::Acquire)
				{
					let Some(slot) = Slot::try_acquire(total_conns, limits.max_total) else { break };
					match listener.accept() {
						Ok((inner, _)) => {
							accepted_this_tick += 1;
							if inner.set_nonblocking(true).is_err() {
								continue;
							}
							// Re-verify the host proxy listener belongs to the owner on every connection.
							if !owner_ok(OwnerCheck::Listener(target_port)) {
								let _ = inner.shutdown(Shutdown::Both);
								continue;
							}
							match connect_nonblocking(target_port) {
								Ok(outer) => conns.push(Conn {
									inner,
									outer,
									state: State::Connecting { started: Instant::now() },
									_slot: slot,
								}),
								Err(_) => {
									let _ = inner.shutdown(Shutdown::Both);
								}
							}
						}
						Err(e) if e.kind() == ErrorKind::WouldBlock => break,
						Err(_) => break,
					}
				}
			}
		}
	}

	for conn in &conns {
		conn.shutdown_both();
	}
	conns.clear();
	drop(listener);
}

fn step_conn<F>(
	conn: &mut Conn,
	in_rev: WSAPOLL_EVENT_FLAGS,
	out_rev: WSAPOLL_EVENT_FLAGS,
	launch_line: &[u8],
	owner_ok: &F,
	now: Instant,
	limits: Limits,
) -> Next
where
	F: Fn(OwnerCheck<'_>) -> bool,
{
	let zero = WSAPOLL_EVENT_FLAGS(0);
	let err_mask = POLLERR | POLLNVAL;
	let go_on = |carry: bool| if carry { Next::CarryOn } else { Next::End };
	match &mut conn.state {
		State::Connecting { started } => {
			if (out_rev & (err_mask | POLLHUP)) != zero {
				return Next::End;
			}
			if (out_rev & POLLWRNORM) != zero {
				if socket_error(&conn.outer) != Some(0) {
					return Next::End;
				}
				// The launch's line, its secret in it, goes only to the owner's process, checked on this very
				// connection: whatever listened when the relay checked before connecting may have gone since.
				if !owner_ok(OwnerCheck::Peer(&conn.outer)) {
					return Next::End;
				}
				conn.state = State::Open {
					i2o: Buf::from_bytes(launch_line),
					o2i: Buf::new(),
					inner_eof: false,
					outer_eof: false,
					inner_shutdown_w: false,
					outer_shutdown_w: false,
					last_activity: now,
				};
				return Next::CarryOn;
			}
			go_on(now.duration_since(*started) < limits.connect_timeout)
		}
		State::Open { i2o, o2i, inner_eof, outer_eof, inner_shutdown_w, outer_shutdown_w, last_activity } => {
			if (in_rev & err_mask) != zero || (out_rev & err_mask) != zero {
				return Next::Break;
			}
			let mut active = false;

			if !*inner_eof && (in_rev & (POLLRDNORM | POLLHUP)) != zero {
				match read_into(&mut conn.inner, i2o) {
					Ok(Some(n)) => active |= n > 0,
					Ok(None) => *inner_eof = true,
					Err(()) => return Next::Break,
				}
			}

			if !i2o.is_empty() && (out_rev & POLLWRNORM) != zero {
				match write_from(&mut conn.outer, i2o) {
					Ok(n) => active |= n > 0,
					Err(()) => return Next::Break,
				}
			}
			if *inner_eof && i2o.is_empty() && !*outer_shutdown_w {
				let _ = conn.outer.shutdown(Shutdown::Write);
				*outer_shutdown_w = true;
			}

			if !*outer_eof && (out_rev & (POLLRDNORM | POLLHUP)) != zero {
				match read_into(&mut conn.outer, o2i) {
					Ok(Some(n)) => active |= n > 0,
					Ok(None) => *outer_eof = true,
					Err(()) => return Next::Break,
				}
			}

			if !o2i.is_empty() && (in_rev & POLLWRNORM) != zero {
				match write_from(&mut conn.inner, o2i) {
					Ok(n) => active |= n > 0,
					Err(()) => return Next::Break,
				}
			}
			if *outer_eof && o2i.is_empty() && !*inner_shutdown_w {
				let _ = conn.inner.shutdown(Shutdown::Write);
				*inner_shutdown_w = true;
			}

			if active {
				*last_activity = now;
			}
			if *inner_eof && i2o.is_empty() && *outer_eof && o2i.is_empty() {
				return Next::End;
			}
			go_on(now.duration_since(*last_activity) < limits.idle_timeout)
		}
	}
}

impl Relays {
	/// Starts the relay of `compartment`, after stopping any it ran, and answers its number, which no other start
	/// answers (`stop_started`).
	pub fn start(&self, compartment: u32, port: u16, secret: &str, owner: &str) -> Result<u64, String> {
		self.stop(compartment);
		let line = format!("{LAUNCH_LINE}{secret}\n");
		let owner = owner.to_string();
		let (_, relay) = start_loop(
			Some(compartment),
			port,
			port,
			line,
			move |check: OwnerCheck<'_>| {
				let user = match check {
					OwnerCheck::Listener(port) => super::platform::listener_user(port),
					OwnerCheck::Peer(outer) => match (outer.local_addr(), outer.peer_addr()) {
						(Ok(SocketAddr::V4(local)), Ok(SocketAddr::V4(remote))) => {
							super::platform::connection_peer_user(local, remote)
						}
						_ => None,
					},
				};
				user.as_deref() == Some(owner.as_str())
			},
			Limits::default(),
			self.total_conns.clone(),
			None,
		)?;
		let number = self.started.fetch_add(1, Ordering::SeqCst) + 1;
		self.running.lock().map_err(|_| "The relays' lock is broken.")?.insert(compartment, (number, relay));
		Ok(number)
	}

	pub fn stop(&self, compartment: u32) {
		let relay = self.running.lock().ok().and_then(|mut running| running.remove(&compartment));
		if let Some((_, relay)) = relay {
			end(relay);
		}
	}

	/// Stops the relay of `compartment` only if it is the one the start that answered `number` made: never one
	/// started since, for another launch the compartment's id was given to.
	pub fn stop_started(&self, compartment: u32, number: u64) {
		let relay = self.running.lock().ok().and_then(|mut running| {
			if running.get(&compartment).is_some_and(|(started, _)| *started == number) {
				running.remove(&compartment)
			} else {
				None
			}
		});
		if let Some((_, relay)) = relay {
			end(relay);
		}
	}

	pub fn stop_all(&self) {
		let all: Vec<(u64, Relay)> =
			self.running.lock().map(|mut running| running.drain().map(|(_, r)| r).collect()).unwrap_or_default();
		for (_, relay) in all {
			end(relay);
		}
	}
}

/// Stops `relay` and waits until its thread, and every socket it held, is gone.
fn end(mut relay: Relay) {
	relay.stopped.store(true, Ordering::SeqCst);
	if let Some(thread) = relay.thread.take() {
		let _ = thread.join();
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn stop_relay(mut relay: Relay) {
		relay.stopped.store(true, Ordering::SeqCst);
		if let Some(thread) = relay.thread.take() {
			thread.join().unwrap();
		}
	}

	fn wait_until(timeout: Duration, mut condition: impl FnMut() -> bool, what: &str) {
		let deadline = Instant::now() + timeout;
		while !condition() {
			assert!(Instant::now() < deadline, "timed out waiting for {what}");
			std::thread::sleep(Duration::from_millis(10));
		}
	}

	/// Reserves a loopback TCP port without calling `listen()`, so no concurrent test can bind it
	/// while every `connect()` to it is refused.
	fn reserve_closed_port() -> (u16, TcpStream) {
		use windows::Win32::Networking::WinSock::bind;
		// Ensure WinSock is initialized even when this test runs alone.
		drop(TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap());
		let raw = unsafe { socket(AF_INET.0 as i32, SOCK_STREAM, IPPROTO_TCP.0) }.unwrap();
		// Wrap immediately so Drop closes the socket even if bind fails.
		let holder = unsafe { TcpStream::from_raw_socket(raw.0 as u64) };
		let addr = SOCKADDR_IN {
			sin_family: AF_INET,
			sin_port: 0,
			sin_addr: IN_ADDR { S_un: IN_ADDR_0 { S_addr: u32::from_ne_bytes([127, 0, 0, 1]) } },
			sin_zero: [0; 8],
		};
		let rc = unsafe {
			bind(
				SOCKET(holder.as_raw_socket() as usize),
				(&addr as *const SOCKADDR_IN).cast::<SOCKADDR>(),
				size_of::<SOCKADDR_IN>() as i32,
			)
		};
		assert_eq!(rc, 0, "bind failed: {}", unsafe { WSAGetLastError().0 });
		let port = holder.local_addr().unwrap().port();
		assert!(
			TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).is_err(),
			"reserved closed port {port} should reject concurrent binds",
		);
		(port, holder)
	}

	#[test]
	fn a_relay_is_stopped_by_the_number_its_own_start_answered_never_by_an_earlier_one() {
		let relays = Relays::default();
		let first = relays.start(HOST_COMPARTMENT, 0, "test-secret", "owner").unwrap();
		let second = relays.start(HOST_COMPARTMENT, 0, "test-secret", "owner").unwrap();
		assert_ne!(first, second);
		relays.stop_started(HOST_COMPARTMENT, first);
		assert!(relays.running.lock().unwrap().contains_key(&HOST_COMPARTMENT));
		relays.stop_started(HOST_COMPARTMENT, second);
		assert!(relays.running.lock().unwrap().is_empty());
	}

	#[test]
	fn relay_forwards_launch_line_and_bidirectional_payload_and_stops_cleanly() {
		let upstream = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
		let upstream_port = upstream.local_addr().unwrap().port();
		let server = std::thread::spawn(move || {
			let (mut conn, _) = upstream.accept().unwrap();
			let mut got = String::new();
			conn.read_to_string(&mut got).unwrap();
			assert_eq!(got, format!("{LAUNCH_LINE}test-secret\nhello proxy"));
			conn.write_all(b"hello launch").unwrap();
		});

		let total = Arc::new(AtomicUsize::new(0));
		let (relay_port, relay) = start_loop(
			None,
			0,
			upstream_port,
			format!("{LAUNCH_LINE}test-secret\n"),
			|_| true,
			Limits::default(),
			total.clone(),
			None,
		)
		.unwrap();

		let mut client = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], relay_port))).unwrap();
		client.write_all(b"hello proxy").unwrap();
		client.shutdown(Shutdown::Write).unwrap();
		let mut reply = String::new();
		client.read_to_string(&mut reply).unwrap();
		assert_eq!(reply, "hello launch");
		drop(client);

		server.join().unwrap();
		stop_relay(relay);
		assert_eq!(total.load(Ordering::SeqCst), 0);
	}

	#[test]
	fn relay_enforces_concurrency_cap_and_idle_timeout_without_panicking() {
		struct StopServer {
			done: Arc<AtomicBool>,
			thread: Option<JoinHandle<()>>,
		}
		impl Drop for StopServer {
			fn drop(&mut self) {
				self.done.store(true, Ordering::Relaxed);
				if let Some(thread) = self.thread.take() {
					let _ = thread.join();
				}
			}
		}

		let upstream = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
		let upstream_port = upstream.local_addr().unwrap().port();
		let accepted = Arc::new(AtomicUsize::new(0));
		let accepted_bg = accepted.clone();
		let done = Arc::new(AtomicBool::new(false));
		let done_bg = done.clone();
		upstream.set_nonblocking(true).unwrap();
		let mut server = StopServer {
			done: done.clone(),
			thread: Some(std::thread::spawn(move || {
				let mut held = Vec::new();
				while !done_bg.load(Ordering::Relaxed) {
					if let Ok((stream, _)) = upstream.accept() {
						accepted_bg.fetch_add(1, Ordering::SeqCst);
						held.push(stream);
					} else {
						std::thread::sleep(Duration::from_millis(10));
					}
				}
			})),
		};

		let limits = Limits {
			max_per_relay: 2,
			max_total: 2,
			connect_timeout: Duration::from_secs(2),
			idle_timeout: Duration::from_millis(250),
		};
		let total = Arc::new(AtomicUsize::new(0));
		let (relay_port, relay) =
			start_loop(None, 0, upstream_port, format!("{LAUNCH_LINE}cap\n"), |_| true, limits, total.clone(), None)
				.unwrap();

		// Open 4 idle connections; only 2 may be active at once, so the second batch must wait until
		// idle timeout reaps the first batch, and every slot must drain back to 0.
		let start = Instant::now();
		let clients: Vec<TcpStream> =
			(0..4).map(|_| TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], relay_port))).unwrap()).collect();
		let mut batch2_at: Option<Instant> = None;
		let deadline = Instant::now() + Duration::from_secs(10);
		loop {
			// Read `accepted` before `total` so `acc == 4 && cur == 0` can never combine a
			// between-batches `total == 0` with a later `accepted == 4`.
			let acc = accepted.load(Ordering::SeqCst);
			let cur = total.load(Ordering::SeqCst);
			assert!(cur <= 2, "relay exceeded concurrency cap: total={cur}");
			if acc >= 3 {
				batch2_at.get_or_insert_with(Instant::now);
			}
			if acc == 4 && cur == 0 {
				break;
			}
			assert!(
				Instant::now() < deadline,
				"timed out waiting for all 4 idle connections to drain (accepted={acc}, total={cur})",
			);
			std::thread::sleep(Duration::from_millis(10));
		}
		assert!(
			batch2_at.expect("second batch should be accepted").duration_since(start) >= Duration::from_millis(200),
			"second batch was accepted before the first batch's idle timeout elapsed",
		);
		assert_eq!(accepted.load(Ordering::SeqCst), 4);
		assert_eq!(total.load(Ordering::SeqCst), 0);
		drop(clients);

		stop_relay(relay);
		done.store(true, Ordering::Relaxed);
		server.thread.take().unwrap().join().unwrap();
	}

	#[test]
	fn relay_refuses_connection_when_owner_check_fails() {
		let upstream = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
		let upstream_port = upstream.local_addr().unwrap().port();
		let total = Arc::new(AtomicUsize::new(0));
		let (relay_port, relay) = start_loop(
			None,
			0,
			upstream_port,
			format!("{LAUNCH_LINE}secret\n"),
			|_| false,
			Limits::default(),
			total.clone(),
			None,
		)
		.unwrap();

		let mut client = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], relay_port))).unwrap();
		client.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
		let mut buf = [0u8; 16];
		// Relay closes immediately without forwarding.
		assert!(matches!(client.read(&mut buf), Ok(0) | Err(_)));
		stop_relay(relay);
		assert_eq!(total.load(Ordering::SeqCst), 0);
	}

	#[test]
	fn relay_sends_nothing_when_the_connected_peer_is_not_the_owners() {
		let upstream = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
		let upstream_port = upstream.local_addr().unwrap().port();
		upstream.set_nonblocking(true).unwrap();
		// What the proxy gets from the relay's connection, which must come and end with nothing on it.
		let server = std::thread::spawn(move || -> Result<Vec<u8>, String> {
			let deadline = Instant::now() + Duration::from_secs(5);
			let mut conn = loop {
				match upstream.accept() {
					Ok((conn, _)) => break conn,
					Err(e) if e.kind() == ErrorKind::WouldBlock && Instant::now() < deadline => {
						std::thread::sleep(Duration::from_millis(10));
					}
					Err(e) => return Err(format!("the relay never connected: {e}")),
				}
			};
			conn.set_nonblocking(false).unwrap();
			conn.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
			let mut got = Vec::new();
			match conn.read_to_end(&mut got) {
				Ok(_) => Ok(got),
				Err(e) if was_reset(e.kind()) => Ok(got),
				Err(e) => Err(format!("the relay's connection stayed open: {e}")),
			}
		});
		let total = Arc::new(AtomicUsize::new(0));
		// The listener passes; the process at the other end of the connection doesn't.
		let (relay_port, relay) = start_loop(
			None,
			0,
			upstream_port,
			format!("{LAUNCH_LINE}never-sent\n"),
			|check: OwnerCheck<'_>| matches!(check, OwnerCheck::Listener(_)),
			Limits::default(),
			total.clone(),
			None,
		)
		.unwrap();

		let mut client = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], relay_port))).unwrap();
		// The client's own bytes mustn't reach the proxy either. The relay may have closed the client by now, so the
		// write may fail.
		let _ = client.write_all(b"hello proxy");
		client.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
		let mut buf = [0u8; 16];
		match client.read(&mut buf) {
			Ok(0) => {}
			Err(e) if was_reset(e.kind()) => {}
			other => panic!("the relay didn't close its client: {other:?}"),
		}
		assert_eq!(server.join().unwrap(), Ok(Vec::new()), "the proxy got bytes from a relay whose peer check failed");
		stop_relay(relay);
		assert_eq!(total.load(Ordering::SeqCst), 0);
	}

	#[test]
	fn the_tcp_table_names_the_process_at_the_far_end() {
		use std::io::{BufRead, BufReader};
		use std::process::{Command, Stdio};
		/// The child, ended however the test ends.
		struct Ended(std::process::Child);
		impl Drop for Ended {
			fn drop(&mut self) {
				let _ = self.0.kill();
				let _ = self.0.wait();
			}
		}
		// Another process listens, says its port, and accepts once told to.
		let mut child = Ended(
			Command::new("powershell.exe")
				.args([
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					"$l = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0); $l.Start(); \
				 [Console]::Out.WriteLine($l.LocalEndpoint.Port); [Console]::Out.Flush(); \
				 $null = [Console]::In.ReadLine(); $c = $l.AcceptTcpClient(); \
				 [Console]::Out.WriteLine('accepted'); [Console]::Out.Flush(); $null = [Console]::In.ReadLine()",
				])
				.stdin(Stdio::piped())
				.stdout(Stdio::piped())
				.spawn()
				.unwrap(),
		);
		let (lines, said) = mpsc::channel();
		let stdout = BufReader::new(child.0.stdout.take().unwrap());
		std::thread::spawn(move || {
			for line in stdout.lines() {
				if lines.send(line).is_err() {
					break;
				}
			}
		});
		let next = |what: &str| -> String {
			match said.recv_timeout(Duration::from_secs(60)) {
				Ok(Ok(line)) => line.trim().to_string(),
				other => panic!("the child didn't say {what} within 60 s: {other:?}"),
			}
		};
		let port: u16 = next("its port").parse().unwrap();
		let client = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], port))).unwrap();
		let (SocketAddr::V4(local), SocketAddr::V4(remote)) =
			(client.local_addr().unwrap(), client.peer_addr().unwrap())
		else {
			panic!("not IPv4");
		};
		let peer = super::super::platform::connection_peer_pid;
		// Not accepted yet, as the relay often finds the proxy's end: the listener's process holds it.
		assert_eq!(peer(local, remote), Some(child.0.id()));
		let mut stdin = child.0.stdin.take().unwrap();
		stdin.write_all(b"accept\n").unwrap();
		assert_eq!(next("that it accepted"), "accepted");
		assert_eq!(peer(local, remote), Some(child.0.id()));
		// From the child's end, the far end is this process's.
		assert_eq!(peer(remote, local), Some(std::process::id()));
		// No connection has these ends.
		assert_eq!(peer(std::net::SocketAddrV4::new(*local.ip(), 1), remote), None);
		drop(client);
		drop(stdin);
	}

	#[test]
	fn relay_drops_connection_cleanly_when_upstream_port_is_closed() {
		let (dead_port, closed_port_holder) = reserve_closed_port();
		let limits = Limits {
			max_per_relay: 4,
			max_total: 4,
			connect_timeout: Duration::from_millis(300),
			idle_timeout: Duration::from_secs(2),
		};
		let total = Arc::new(AtomicUsize::new(0));
		let (relay_port, relay) =
			start_loop(None, 0, dead_port, format!("{LAUNCH_LINE}secret\n"), |_| true, limits, total.clone(), None)
				.unwrap();

		let mut client = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], relay_port))).unwrap();
		client.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
		let mut buf = [0u8; 16];
		let read = client.read(&mut buf);
		assert!(
			matches!(&read, Ok(0)) || matches!(&read, Err(e) if was_reset(e.kind())),
			"expected relay to close or reset client when upstream port is closed, got {read:?}",
		);
		wait_until(Duration::from_secs(5), || total.load(Ordering::SeqCst) == 0, "relay slot to be released");
		drop(client);
		stop_relay(relay);
		drop(closed_port_holder);
	}

	/// Whether a read ended as the relay resets a connection it passes a broken stream on to.
	fn was_reset(kind: ErrorKind) -> bool {
		matches!(kind, ErrorKind::ConnectionReset | ErrorKind::ConnectionAborted)
	}

	#[test]
	fn relay_passes_an_upstream_reset_on_as_a_reset_never_as_a_clean_end() {
		let upstream = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
		let upstream_port = upstream.local_addr().unwrap().port();
		let payload: Vec<u8> = (0..64 * 1024).map(|i| ((i * 19 + 7) & 0xff) as u8).collect();
		let server = std::thread::spawn(move || {
			let (mut conn, _) = upstream.accept().unwrap();
			let mut request = [0u8; LAUNCH_LINE.len() + "cut\ngo".len()];
			conn.read_exact(&mut request).unwrap();
			conn.write_all(&payload).unwrap();
			// The reply breaks off: the connection is reset, not ended.
			reset_on_close(&conn);
		});

		let total = Arc::new(AtomicUsize::new(0));
		let (relay_port, relay) = start_loop(
			None,
			0,
			upstream_port,
			format!("{LAUNCH_LINE}cut\n"),
			|_| true,
			Limits::default(),
			total.clone(),
			None,
		)
		.unwrap();

		let mut client = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], relay_port))).unwrap();
		client.write_all(b"go").unwrap();
		// It reads only once the upstream has reset.
		server.join().unwrap();
		client.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
		let mut got = Vec::new();
		let read = client.read_to_end(&mut got);
		assert!(
			matches!(&read, Err(e) if was_reset(e.kind())),
			"a reply the upstream broke off reached the client as {read:?} after {} bytes",
			got.len()
		);
		drop(client);

		stop_relay(relay);
		assert_eq!(total.load(Ordering::SeqCst), 0);
	}

	#[test]
	fn relay_passes_a_client_reset_on_as_a_reset_never_as_a_clean_end() {
		let upstream = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
		let upstream_port = upstream.local_addr().unwrap().port();
		let (part_read, part_seen) = mpsc::channel();
		let server = std::thread::spawn(move || {
			let (mut conn, _) = upstream.accept().unwrap();
			conn.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
			let mut part = [0u8; LAUNCH_LINE.len() + "cut\nthe first part of a request".len()];
			conn.read_exact(&mut part).unwrap();
			part_read.send(()).unwrap();
			let mut rest = Vec::new();
			let read = conn.read_to_end(&mut rest).map_err(|e| e.kind());
			(read, rest.len())
		});

		let total = Arc::new(AtomicUsize::new(0));
		let (relay_port, relay) = start_loop(
			None,
			0,
			upstream_port,
			format!("{LAUNCH_LINE}cut\n"),
			|_| true,
			Limits::default(),
			total.clone(),
			None,
		)
		.unwrap();

		let mut client = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], relay_port))).unwrap();
		client.write_all(b"the first part of a request").unwrap();
		// Once the upstream has that part, the request breaks off.
		part_seen.recv_timeout(Duration::from_secs(5)).unwrap();
		reset_on_close(&client);
		drop(client);

		let (read, length) = server.join().unwrap();
		assert!(
			matches!(read, Err(kind) if was_reset(kind)),
			"a request the client broke off reached the upstream as {read:?}, {length} bytes after its first part"
		);
		stop_relay(relay);
		assert_eq!(total.load(Ordering::SeqCst), 0);
	}

	#[test]
	fn relay_half_close_with_delayed_upstream_reply_does_not_busy_spin() {
		let upstream = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
		let upstream_port = upstream.local_addr().unwrap().port();
		let server = std::thread::spawn(move || {
			let (mut conn, _) = upstream.accept().unwrap();
			let mut req = String::new();
			conn.read_to_string(&mut req).unwrap();
			assert_eq!(req, format!("{LAUNCH_LINE}half\nping"));
			// Hold the connection open after client FIN before sending the response.
			std::thread::sleep(Duration::from_millis(300));
			conn.write_all(b"slow-pong").unwrap();
		});

		let total = Arc::new(AtomicUsize::new(0));
		let polls = Arc::new(AtomicUsize::new(0));
		let (relay_port, relay) = start_loop(
			None,
			0,
			upstream_port,
			format!("{LAUNCH_LINE}half\n"),
			|_| true,
			Limits::default(),
			total.clone(),
			Some(polls.clone()),
		)
		.unwrap();

		let mut client = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], relay_port))).unwrap();
		client.write_all(b"ping").unwrap();
		client.shutdown(Shutdown::Write).unwrap();
		let mut reply = String::new();
		client.read_to_string(&mut reply).unwrap();
		assert_eq!(reply, "slow-pong");
		drop(client);

		server.join().unwrap();
		stop_relay(relay);
		let count = polls.load(Ordering::Relaxed);
		// At 50 ms WSAPoll wait over 300 ms, a non-spinning loop does ~10-20 polls; a POLLHUP spin
		// does tens of thousands.
		assert!(count < 100, "relay busy-spun on half-close: {count} polls");
		assert_eq!(total.load(Ordering::SeqCst), 0);
	}

	#[test]
	fn relay_backpressure_over_16kib_with_upstream_fin_does_not_busy_spin() {
		let upstream = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
		let upstream_port = upstream.local_addr().unwrap().port();
		// 64 KiB (> 4x BUF_CAP) followed immediately by FIN while client isn't reading yet.
		let payload: Vec<u8> = (0..64 * 1024).map(|i| ((i * 19 + 7) & 0xff) as u8).collect();
		let expected = payload.clone();
		let (launch_line_read, launch_line_seen) = mpsc::channel();
		let server = std::thread::spawn(move || {
			let (mut conn, _) = upstream.accept().unwrap();
			// The request in the two parts the relay may send it in, each read whole: a socket closed
			// with a byte of it unread is reset, not ended, and the reset drops what the relay still
			// held of the reply.
			let mut line = [0u8; LAUNCH_LINE.len() + "bp\n".len()];
			conn.read_exact(&mut line).unwrap();
			assert_eq!(line.as_slice(), format!("{LAUNCH_LINE}bp\n").as_bytes());
			launch_line_read.send(()).unwrap();
			let mut go = [0u8; 2];
			conn.read_exact(&mut go).unwrap();
			assert_eq!(&go, b"go");
			conn.write_all(&payload).unwrap();
			conn.shutdown(Shutdown::Write).unwrap();
			// Closed only once the relay has passed on the client's FIN, so nothing it sends is unread.
			let mut rest = Vec::new();
			conn.read_to_end(&mut rest).unwrap();
			assert!(rest.is_empty());
		});

		let total = Arc::new(AtomicUsize::new(0));
		let polls = Arc::new(AtomicUsize::new(0));
		let (relay_port, relay) = start_loop(
			None,
			0,
			upstream_port,
			format!("{LAUNCH_LINE}bp\n"),
			|_| true,
			Limits::default(),
			total.clone(),
			Some(polls.clone()),
		)
		.unwrap();

		let mut client = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], relay_port))).unwrap();
		// Only once the upstream has read the launch line, so it goes on alone, as a busy machine can
		// make it go: the reply's end was lost then, while the upstream here closed with "go" unread.
		launch_line_seen.recv_timeout(Duration::from_secs(5)).unwrap();
		client.write_all(b"go").unwrap();
		// Pause before draining so o2i fills while upstream has already sent FIN.
		std::thread::sleep(Duration::from_millis(250));
		let count_while_stalled = polls.load(Ordering::Relaxed);
		client.shutdown(Shutdown::Write).unwrap();
		let mut got = Vec::new();
		client.read_to_end(&mut got).unwrap();
		assert_eq!(got, expected);
		drop(client);

		server.join().unwrap();
		stop_relay(relay);
		assert!(
			count_while_stalled < 100,
			"relay busy-spun under >16 KiB backpressure + FIN: {count_while_stalled} polls"
		);
		assert_eq!(total.load(Ordering::SeqCst), 0);
	}

	#[test]
	fn dropping_a_relay_stops_its_thread_and_releases_active_slots() {
		let upstream = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
		let upstream_port = upstream.local_addr().unwrap().port();
		upstream.set_nonblocking(true).unwrap();
		let total = Arc::new(AtomicUsize::new(0));
		let (relay_port, relay) = start_loop(
			None,
			0,
			upstream_port,
			format!("{LAUNCH_LINE}drop-secret\n"),
			|_| true,
			Limits::default(),
			total.clone(),
			None,
		)
		.unwrap();

		let mut client = TcpStream::connect(SocketAddr::from(([127, 0, 0, 1], relay_port))).unwrap();
		let accept_deadline = Instant::now() + Duration::from_secs(5);
		let _upstream_conn = loop {
			match upstream.accept() {
				Ok((conn, _)) => break conn,
				Err(e) if e.kind() == ErrorKind::WouldBlock && Instant::now() < accept_deadline => {
					std::thread::sleep(Duration::from_millis(10));
				}
				Err(e) => panic!("relay never opened upstream connection within 5 s: {e}"),
			}
		};
		wait_until(Duration::from_secs(5), || total.load(Ordering::SeqCst) == 1, "active relay slot");

		drop(relay);
		assert_eq!(total.load(Ordering::SeqCst), 0);
		client.set_read_timeout(Some(Duration::from_secs(5))).unwrap();
		let mut buf = [0u8; 16];
		let read = client.read(&mut buf);
		assert!(
			matches!(&read, Ok(0)) || matches!(&read, Err(e) if was_reset(e.kind())),
			"expected dropped relay to close its client, got {read:?}",
		);
	}
}
