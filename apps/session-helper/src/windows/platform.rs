//! What the helper does to Windows, for `Helper`.

use std::collections::HashSet;
use std::net::SocketAddrV4;
use std::sync::{mpsc, Arc, Mutex, OnceLock};
use std::time::Duration;

use windows::core::{GUID, HSTRING, PCWSTR, PWSTR};
use windows::Win32::Foundation::{
	CloseHandle, ERROR_INSUFFICIENT_BUFFER, ERROR_PRIVILEGE_NOT_HELD, ERROR_SUCCESS, HANDLE,
};
use windows::Win32::NetworkManagement::IpHelper::{
	GetExtendedTcpTable, GetSessionCompartmentId, SetSessionCompartmentId, MIB_TCPROW_OWNER_PID,
	MIB_TCPTABLE_OWNER_PID, MIB_TCP_STATE_LISTEN, TCP_TABLE_CLASS, TCP_TABLE_OWNER_PID_CONNECTIONS,
	TCP_TABLE_OWNER_PID_LISTENER,
};
use windows::Win32::NetworkManagement::Ndis::NET_IF_COMPARTMENT_ID;
use windows::Win32::Networking::WinSock::AF_INET;
use windows::Win32::System::Com::{CoCreateGuid, CoTaskMemFree};
use windows::Win32::System::HostComputeNetwork::{
	HcnCloseNamespace, HcnCreateNamespace, HcnDeleteNamespace, HcnQueryNamespaceProperties,
};
use windows::Win32::System::Registry::HKEY_LOCAL_MACHINE;
use windows::Win32::System::RemoteDesktop::{
	WTSDomainName, WTSEnumerateSessionsW, WTSFreeMemory, WTSQuerySessionInformationW, WTSQueryUserToken, WTSUserName,
	WTS_CURRENT_SERVER_HANDLE, WTS_SESSION_INFOW,
};

use super::jobs::Jobs;
use super::relay::Relays;
use super::sid::{process_user, token_user};
use super::store::read_registry_text;
use crate::helper::{Deleted, JobTarget, Marker, Platform, Record};
use crate::jobs::{job_name, Job, Limits};

/// Where Windows records, under the caller's SID, the agent accounts it made and for which app.
const AGENT_USERS: &str = "SYSTEM\\CurrentControlSet\\Services\\IsolationSession\\Data2\\Users";

/// How long a normal detach waits for a namespace's deletion before leaving it to the background:
/// Windows blocks it until every connection made in the namespace has left TIME_WAIT, minutes at most.
const DELETE_WAIT_MS: u64 = 2_000;

/// Cap dynamically grown TCP table buffers at 16 MiB.
const MAX_TCP_TABLE_BYTES: usize = 16 * 1024 * 1024;

type NamespaceDoneHook = Arc<dyn Fn(&str, &str) + Send + Sync>;

pub struct WindowsPlatform {
	relays: Relays,
	/// Namespaces being deleted in the background.
	deleting: Arc<Mutex<HashSet<String>>>,
	/// Callback invoked when a background `HcnDeleteNamespace` finishes after timeout.
	on_deleted: Arc<OnceLock<NamespaceDoneHook>>,
	/// The launches' jobs the helper holds.
	jobs: Arc<Jobs>,
}

impl WindowsPlatform {
	pub fn new() -> WindowsPlatform {
		WindowsPlatform {
			relays: Relays::default(),
			deleting: Arc::default(),
			on_deleted: Arc::default(),
			jobs: Arc::new(Jobs::new(super::jobs::process_limit())),
		}
	}

	/// Registers the callback called once an asynchronous background `HcnDeleteNamespace` completes.
	pub fn on_namespace_deleted(&self, hook: impl Fn(&str, &str) + Send + Sync + 'static) {
		let _ = self.on_deleted.set(Arc::new(hook));
	}

	pub fn stop_all_relays(&self) {
		self.relays.stop_all();
	}

	/// Whether Windows tells the helper of its launches' jobs' memory (`memory_event`).
	pub fn hears_memory(&self) -> bool {
		self.jobs.hears()
	}

	/// What Windows said next of a launch's job's memory, waiting at most `wait_ms`
	/// (`Helper::memory_event` acts on it).
	pub fn memory_event(&self, wait_ms: u32) -> Option<(String, crate::jobs::MemoryEvent)> {
		self.jobs.next_event(wait_ms)
	}
}

/// Windows' Host Compute Network service, as `crate::namespace` makes a launch's namespace with it.
struct Hcs;

/// An open namespace, as `HcnCreateNamespace` hands one back.
type OpenNamespace = *mut std::ffi::c_void;

impl crate::namespace::Hcn for Hcs {
	type Namespace = OpenNamespace;

	fn create(&self, id: &str) -> Result<OpenNamespace, String> {
		let id = guid(id)?;
		let settings = HSTRING::from(r#"{"SchemaVersion":{"Major":2,"Minor":0},"Type":"Host","ReadyOnCreate":true}"#);
		let mut namespace = std::ptr::null_mut();
		let mut record = PWSTR::null();
		unsafe { HcnCreateNamespace(&id, &settings, &mut namespace, Some(&mut record)) }
			.map_err(|e| hcn_error(e, record))?;
		Ok(namespace)
	}

	fn properties(&self, namespace: &OpenNamespace) -> Result<String, String> {
		let mut properties = PWSTR::null();
		let mut record = PWSTR::null();
		unsafe {
			HcnQueryNamespaceProperties(*namespace, PCWSTR::null(), &mut properties, Some(&mut record))
				.map_err(|e| hcn_error(e, record))?;
			let text = handed(properties);
			if !properties.is_null() {
				CoTaskMemFree(Some(properties.0.cast()));
			}
			Ok(text)
		}
	}

	fn close(&self, namespace: OpenNamespace) {
		let _ = unsafe { HcnCloseNamespace(namespace) };
	}

	fn delete(&self, id: &str) -> Result<(), String> {
		let id = guid(id)?;
		let (done, waited) = mpsc::channel();
		std::thread::Builder::new()
			.name("hcn-delete-probe".into())
			.spawn(move || {
				let mut said = PWSTR::null();
				let result = unsafe { HcnDeleteNamespace(&id, Some(&mut said)) }.map_err(|e| hcn_error(e, said));
				let _ = done.send(result);
			})
			.map_err(|e| format!("Couldn't start namespace deletion thread: {e}"))?;
		match waited.recv_timeout(PROBE_DELETE_TIMEOUT) {
			Ok(Ok(())) => Ok(()),
			Ok(Err(ref e)) if is_namespace_not_found(e) => Ok(()),
			Ok(Err(e)) => Err(e),
			Err(_) => Err(format!("it didn't answer within {} s.", PROBE_DELETE_TIMEOUT.as_secs())),
		}
	}
}

/// How long a namespace no launch used, as `probe_network` makes, may take to delete.
const PROBE_DELETE_TIMEOUT: Duration = Duration::from_secs(30);

fn guid(text: &str) -> Result<GUID, String> {
	let hex: String = text.chars().filter(|c| c.is_ascii_hexdigit()).collect();
	u128::from_str_radix(&hex, 16).map(GUID::from_u128).map_err(|_| format!("{text} isn't a namespace id."))
}

/// The text of a string Windows handed back, none for a null one, which `PWSTR::to_string` would
/// read through, and fault.
///
/// # Safety
/// `text` is null, or a string Windows wrote that ends in a null character.
unsafe fn handed(text: PWSTR) -> String {
	if text.is_null() {
		String::new()
	} else {
		unsafe { text.to_string().unwrap_or_default() }
	}
}

/// `error`, with what HCN said of it in `record`: an HCN call may fail and say nothing.
fn hcn_error(error: windows::core::Error, record: PWSTR) -> String {
	let said = unsafe { handed(record) };
	if !record.is_null() {
		// Per Microsoft's HCN API specification, ErrorRecord is allocated via COM task allocator.
		unsafe { CoTaskMemFree(Some(record.0.cast())) };
	}
	format!("{error} {said}").trim().to_string()
}

fn is_namespace_not_found(error: &str) -> bool {
	error.contains("0x803B0011") || error.to_lowercase().contains("not found")
}

/// The rows of the calling thread's compartment's IPv4 TCP table of `class`, each with its owning process. The buffer is
/// sized as Windows asks, never past `MAX_TCP_TABLE_BYTES`, and the rows are read only as far as the buffer holds them.
fn tcp_rows(class: TCP_TABLE_CLASS) -> Option<Vec<MIB_TCPROW_OWNER_PID>> {
	let mut size = 0u32;
	unsafe {
		let _ = GetExtendedTcpTable(None, &mut size, false, AF_INET.0 as u32, class, 0);
	}
	let mut bytes = (size as usize).saturating_add(4096);
	loop {
		if bytes > MAX_TCP_TABLE_BYTES {
			return None;
		}
		// In u32s, so the table Windows writes is aligned for its rows.
		let mut buffer = vec![0u32; bytes.div_ceil(4)];
		let mut cap = (buffer.len() * 4) as u32;
		let rc = unsafe {
			GetExtendedTcpTable(Some(buffer.as_mut_ptr().cast()), &mut cap, false, AF_INET.0 as u32, class, 0)
		};
		if rc == ERROR_INSUFFICIENT_BUFFER.0 {
			bytes = (cap as usize).saturating_add(4096).max(bytes.saturating_mul(2));
			continue;
		}
		if rc != 0 {
			return None;
		}
		let offset = std::mem::offset_of!(MIB_TCPTABLE_OWNER_PID, table);
		let count = buffer[0] as usize;
		if count > (buffer.len() * 4 - offset) / std::mem::size_of::<MIB_TCPROW_OWNER_PID>() {
			return None;
		}
		let rows = unsafe {
			std::slice::from_raw_parts(buffer.as_ptr().cast::<u8>().add(offset).cast::<MIB_TCPROW_OWNER_PID>(), count)
		};
		return Some(rows.to_vec());
	}
}

/// The user whose process listens on 127.0.0.1:`port` in the host's own compartment. Verifies EVERY listener on
/// `127.0.0.1:<port>` belongs to the same user (rejecting `SO_REUSEADDR` listeners bound by another local user).
pub fn listener_user(port: u16) -> Option<String> {
	let loopback = u32::from_ne_bytes([127, 0, 0, 1]);
	let mut owner: Option<String> = None;
	for row in tcp_rows(TCP_TABLE_OWNER_PID_LISTENER)?.iter().filter(|row| {
		row.dwState == MIB_TCP_STATE_LISTEN.0 as u32
			&& u16::from_be(row.dwLocalPort as u16) == port
			&& row.dwLocalAddr == loopback
	}) {
		let row_owner = process_user(row.dwOwningPid)?;
		match &owner {
			Some(existing) if !existing.eq_ignore_ascii_case(&row_owner) => return None,
			Some(_) => {}
			None => owner = Some(row_owner),
		}
	}
	owner
}

/// The process that holds the far end of the connection from `local` to `remote`, in the calling thread's compartment:
/// the one connection whose local end is `remote` and whose remote end is `local`. A connection the far side hasn't
/// accepted yet is its listener's.
pub fn connection_peer_pid(local: SocketAddrV4, remote: SocketAddrV4) -> Option<u32> {
	far_end(&tcp_rows(TCP_TABLE_OWNER_PID_CONNECTIONS)?, local, remote)
}

/// The user whose process holds the far end of the connection from `local` to `remote` (`connection_peer_pid`).
pub fn connection_peer_user(local: SocketAddrV4, remote: SocketAddrV4) -> Option<String> {
	process_user(connection_peer_pid(local, remote)?)
}

/// Of `rows`, the owning process of the one row whose local end is `remote` and whose remote end is `local`; none when
/// no row or more than one is.
fn far_end(rows: &[MIB_TCPROW_OWNER_PID], local: SocketAddrV4, remote: SocketAddrV4) -> Option<u32> {
	let address = |a: &SocketAddrV4| u32::from_ne_bytes(a.ip().octets());
	let mut matching = rows.iter().filter(|row| {
		row.dwLocalAddr == address(&remote)
			&& u16::from_be(row.dwLocalPort as u16) == remote.port()
			&& row.dwRemoteAddr == address(&local)
			&& u16::from_be(row.dwRemotePort as u16) == local.port()
	});
	let row = matching.next()?;
	if matching.next().is_some() {
		return None;
	}
	Some(row.dwOwningPid)
}

fn wts_string(session: u32, class: windows::Win32::System::RemoteDesktop::WTS_INFO_CLASS) -> Option<String> {
	let mut text = PWSTR::null();
	let mut bytes = 0u32;
	unsafe {
		WTSQuerySessionInformationW(Some(WTS_CURRENT_SERVER_HANDLE), session, class, &mut text, &mut bytes).ok()?;
		// Read only where Windows handed a string back, as `handed` reads one.
		if text.is_null() {
			return None;
		}
		let value = text.to_string().ok();
		WTSFreeMemory(text.0.cast());
		value
	}
}

fn session_matches(session: u32, agent: &str, expected_sid: Option<&str>) -> bool {
	if let Some(expected) = expected_sid {
		let mut token = HANDLE::default();
		match unsafe { WTSQueryUserToken(session, &mut token) } {
			Ok(()) => {
				let user = token_user(token);
				unsafe {
					let _ = CloseHandle(token);
				}
				return user.as_deref().is_some_and(|u| u.eq_ignore_ascii_case(expected));
			}
			Err(ref e) if e.code() == ERROR_PRIVILEGE_NOT_HELD.to_hresult() => {
				// Running elevated (as in tests) without LocalSystem's SeTcbPrivilege:
				// resolve `domain\user` to a SID so domain accounts with the same short name never collide.
				let Some(user) = wts_string(session, WTSUserName).filter(|u| !u.is_empty()) else { return false };
				let domain = wts_string(session, WTSDomainName).unwrap_or_default();
				let qualified = if domain.is_empty() { user } else { format!("{domain}\\{user}") };
				return super::groups::sid_of(&qualified).as_deref().is_some_and(|s| s.eq_ignore_ascii_case(expected));
			}
			Err(_) => return false,
		}
	}
	// Legacy fallback when no SID was recorded: require local computer domain + matching username.
	let Some(user) = wts_string(session, WTSUserName) else { return false };
	if !user.eq_ignore_ascii_case(agent) {
		return false;
	}
	let domain = wts_string(session, WTSDomainName).unwrap_or_default();
	let computer = std::env::var("COMPUTERNAME").unwrap_or_default();
	domain.is_empty() || computer.is_empty() || domain.eq_ignore_ascii_case(&computer)
}

impl Platform for WindowsPlatform {
	fn marker(&self, owner: &str, agent: &str) -> Option<Marker> {
		let key = format!("{AGENT_USERS}\\{owner}\\AgentUsers\\{agent}");
		let registration_id = read_registry_text(HKEY_LOCAL_MACHINE, &key, "RegistrationId").ok()??;
		let sid = read_registry_text(HKEY_LOCAL_MACHINE, &key, "SID").ok().flatten();
		Some(Marker { registration_id, sid })
	}

	fn sessions_of(&self, agent: &str, sid: Option<&str>) -> Vec<u32> {
		let mut found = Vec::new();
		unsafe {
			let mut info: *mut WTS_SESSION_INFOW = std::ptr::null_mut();
			let mut count = 0u32;
			if WTSEnumerateSessionsW(Some(WTS_CURRENT_SERVER_HANDLE), 0, 1, &mut info, &mut count).is_err() {
				return found;
			}
			for session in std::slice::from_raw_parts(info, count as usize) {
				if session_matches(session.SessionId, agent, sid) {
					found.push(session.SessionId);
				}
			}
			WTSFreeMemory(info.cast());
		}
		found
	}

	fn listener_owner(&self, port: u16) -> Option<String> {
		listener_user(port)
	}

	fn new_namespace_id(&self) -> String {
		let id = unsafe { CoCreateGuid() }.unwrap_or_else(|_| GUID::from_u128(random_u128()));
		format!("{:032x}", id.to_u128())
	}

	fn create_compartment(&self, id: &str) -> Result<u32, String> {
		crate::namespace::create_compartment(&Hcs, id)
	}

	fn remove_leftovers(&self, sid: &str, agent: &str) -> Result<(), String> {
		super::leftovers::remove(sid, agent)
	}

	fn make_agent_lock(&self, sid: &str) -> Result<(), String> {
		super::agent_locks::make(sid)
	}

	fn remove_agent_lock(&self, sid: &str) -> Result<(), String> {
		super::agent_locks::remove(sid)
	}

	fn sweep_agent_locks(&self, live: &[String]) -> Result<Vec<String>, String> {
		super::agent_locks::sweep(live)
	}

	fn delete_namespace(&self, id: &str) -> Result<(), String> {
		crate::namespace::Hcn::delete(&Hcs, id)
	}

	fn delete_compartment(&self, record: &Record) -> Result<Deleted, String> {
		let id = guid(&record.namespace)?;
		{
			let mut deleting = self.deleting.lock().unwrap_or_else(|e| e.into_inner());
			if !deleting.insert(record.namespace.clone()) {
				return Ok(Deleted::Later);
			}
		}
		// Race-free handoff between the synchronous waiter and the worker thread: whichever side
		// takes `Some(tx)` owns the completion.
		let (done, waited) = mpsc::channel();
		let waiter = Arc::new(Mutex::new(Some(done)));
		let (record_bg, deleting_bg, waiter_bg, hook_bg) =
			(record.clone(), self.deleting.clone(), waiter.clone(), self.on_deleted.clone());
		let spawned = std::thread::Builder::new().name("hcn-delete".into()).spawn(move || {
			let mut said = PWSTR::null();
			let result = unsafe { HcnDeleteNamespace(&id, Some(&mut said)) }.map_err(|e| hcn_error(e, said));
			let deleted = result.as_ref().map_or_else(|e| is_namespace_not_found(e), |()| true);
			deleting_bg.lock().unwrap_or_else(|e| e.into_inner()).remove(&record_bg.namespace);
			let sync_tx = waiter_bg.lock().unwrap_or_else(|e| e.into_inner()).take();
			if let Some(tx) = sync_tx {
				if tx.send(result).is_ok() {
					return;
				}
			}
			// Caller timed out (or dropped rx): complete asynchronously under `Helper::lock`.
			if deleted {
				if let Some(hook) = hook_bg.get() {
					hook(&record_bg.agent, &record_bg.namespace);
				}
			}
		});
		if let Err(err) = spawned {
			self.deleting.lock().unwrap_or_else(|e| e.into_inner()).remove(&record.namespace);
			return Err(format!("Couldn't start namespace deletion thread: {err}"));
		}
		let finish = |res: Result<(), String>| match res {
			Ok(()) => Ok(Deleted::Now),
			Err(ref e) if is_namespace_not_found(e) => Ok(Deleted::Now),
			Err(e) => Err(e),
		};
		match waited.recv_timeout(Duration::from_millis(DELETE_WAIT_MS)) {
			Ok(res) => finish(res),
			Err(_) => {
				let claimed = waiter.lock().unwrap_or_else(|e| e.into_inner()).take();
				if claimed.is_none() {
					// Worker already claimed `Some(tx)` and is delivering the synchronous result.
					match waited.recv() {
						Ok(res) => finish(res),
						Err(_) => Ok(Deleted::Later),
					}
				} else {
					Ok(Deleted::Later)
				}
			}
		}
	}

	fn set_session_compartment(&self, session: u32, compartment: u32) -> Result<(), String> {
		let status = unsafe { SetSessionCompartmentId(session, NET_IF_COMPARTMENT_ID(compartment)) };
		if status == ERROR_SUCCESS {
			Ok(())
		} else {
			Err(format!("Windows couldn't set session {session}'s network ({}).", status.0))
		}
	}

	fn session_compartment(&self, session: u32) -> Option<u32> {
		let id = unsafe { GetSessionCompartmentId(session) };
		(id.0 != 0).then_some(id.0)
	}

	fn start_relay(&self, compartment: u32, port: u16, secret: &str, owner: &str) -> Result<u64, String> {
		self.relays.start(compartment, port, secret, owner)
	}

	fn stop_relay(&self, compartment: u32) {
		self.relays.stop(compartment);
	}

	fn stop_relay_started(&self, compartment: u32, number: u64) {
		self.relays.stop_started(compartment, number);
	}

	fn group_sid(&self, name: &str) -> Option<String> {
		super::groups::sid_of(name)
	}

	fn create_group(&self, name: &str) -> Result<String, String> {
		super::groups::create(name)
	}

	fn add_member(&self, group: &str, member: &str) -> Result<(), String> {
		super::groups::add(group, member)
	}

	fn remove_member(&self, group: &str, member: &str) -> Result<(), String> {
		super::groups::remove(group, member)
	}

	fn delete_group(&self, name: &str) -> Result<(), String> {
		super::groups::delete(name)
	}

	fn enforce_endpoints(&self, agents: &[crate::endpoints::Agent], gone: &[String]) -> Result<(), String> {
		super::endpoints::enforce(agents, gone)
	}

	fn enforce_ui(&self, agents: &[crate::endpoints::Agent], gone: &[String], processes: &[(u32, u32)]) {
		super::endpoints::enforce_ui(agents, gone, processes);
	}

	fn enforce_service(
		&self,
		service: &str,
		agents: &[crate::endpoints::Agent],
		gone: &[String],
	) -> Result<Vec<String>, String> {
		super::endpoints::enforce_service(service, agents, gone)
	}

	fn new_job_name(&self) -> String {
		let id = unsafe { CoCreateGuid() }.unwrap_or_else(|_| GUID::from_u128(random_u128()));
		job_name(id.to_u128())
	}

	fn create_job(&self, job: &Job, sid: &str, limits: Limits) -> Result<(), String> {
		self.jobs.create(job, sid, limits)
	}

	fn adopt_job(&self, job: &Job, sid: &str, limits: Limits) -> Result<Limits, String> {
		self.jobs.adopt(job, sid, limits)
	}

	fn close_job(&self, name: &str) {
		self.jobs.close(name)
	}

	fn release_job(&self, name: &str) {
		self.jobs.release(name)
	}

	fn set_job_limits(&self, name: &str, limits: Limits) -> Result<(), String> {
		self.jobs.set_limits(name, limits)
	}

	fn end_job(&self, name: &str) -> Result<(), String> {
		self.jobs.end(name)
	}

	fn job_memory(&self, name: &str) -> Option<u64> {
		self.jobs.memory(name)
	}

	fn processes(&self) -> Option<crate::helper::Processes> {
		super::jobs::processes()
	}

	fn sweep_jobs(&self, launches: &[JobTarget], processes: &[(u32, String)]) {
		self.jobs.sweep(launches, processes)
	}

	fn agent_runs(&self, sid: &str, processes: &[(u32, String)]) -> bool {
		super::jobs::agent_runs(sid, processes)
	}

	fn host_processors(&self) -> u32 {
		unsafe {
			windows::Win32::System::Threading::GetActiveProcessorCount(
				windows::Win32::System::Threading::ALL_PROCESSOR_GROUPS,
			)
		}
		.max(1)
	}

	fn launcher(&self) -> Option<String> {
		std::env::current_exe().ok().and_then(|path| path.to_str().map(String::from))
	}
}

/// 128 random bits from the standard library's per-process random keys, if CoCreateGuid fails.
fn random_u128() -> u128 {
	use std::hash::{BuildHasher, RandomState};
	let half = || RandomState::new().hash_one(std::time::SystemTime::now()) as u128;
	(half() << 64) | half()
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::net::{SocketAddr, TcpListener};
	use windows::Win32::System::Threading::GetCurrentProcessId;

	fn row(local: SocketAddrV4, remote: SocketAddrV4, pid: u32) -> MIB_TCPROW_OWNER_PID {
		MIB_TCPROW_OWNER_PID {
			dwState: 5,
			dwLocalAddr: u32::from_ne_bytes(local.ip().octets()),
			dwLocalPort: local.port().to_be() as u32,
			dwRemoteAddr: u32::from_ne_bytes(remote.ip().octets()),
			dwRemotePort: remote.port().to_be() as u32,
			dwOwningPid: pid,
		}
	}

	#[test]
	fn the_far_end_is_the_row_with_the_ends_swapped() {
		let relay = SocketAddrV4::new([127, 0, 0, 1].into(), 50_001);
		let proxy = SocketAddrV4::new([127, 0, 0, 1].into(), 8_080);
		let other = SocketAddrV4::new([127, 0, 0, 1].into(), 50_002);
		let rows = [row(relay, proxy, 10), row(proxy, relay, 20), row(other, proxy, 30), row(proxy, other, 20)];
		assert_eq!(far_end(&rows, relay, proxy), Some(20));
		assert_eq!(far_end(&rows, proxy, relay), Some(10));
		assert_eq!(far_end(&rows, SocketAddrV4::new([127, 0, 0, 1].into(), 50_003), proxy), None);
		// Two rows for one far end: no answer, rather than either.
		assert_eq!(far_end(&[row(relay, proxy, 10), row(proxy, relay, 20), row(proxy, relay, 40)], relay, proxy), None);
	}

	#[test]
	fn listener_user_identifies_owner_of_loopback_listener() {
		let expected = process_user(unsafe { GetCurrentProcessId() }).unwrap();
		let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).unwrap();
		let port = listener.local_addr().unwrap().port();
		assert_eq!(listener_user(port).as_deref(), Some(expected.as_str()));
		drop(listener);
		assert_eq!(listener_user(port), None);
	}

	#[test]
	fn windows_says_whether_it_gives_a_launch_a_network_of_its_own_and_never_crashes_saying_why() {
		// Making a namespace needs an administrator, which CI's runner is.
		if std::env::var_os("CHOPIN_TEST_WINDOWS_ADMIN").is_none() {
			return;
		}
		match crate::helper::probe_network(&WindowsPlatform::new()) {
			Ok(()) => {}
			Err(error) => assert!(error.starts_with("Windows "), "{error}"),
		}
	}

	#[test]
	fn an_hcn_failure_with_no_error_record_is_said_not_read() {
		let error = windows::core::Error::from_hresult(windows::core::HRESULT(0x803B_0011_u32 as i32));
		let said = hcn_error(error, PWSTR::null());
		assert!(said.contains("0x803B0011"), "{said}");
		assert_eq!(unsafe { handed(PWSTR::null()) }, "");
	}

	#[test]
	fn sessions_of_rejects_mismatched_sid() {
		let platform = WindowsPlatform::new();
		let user = std::env::var("USERNAME").unwrap_or_else(|_| "nobody".into());
		assert!(platform.sessions_of(&user, Some("S-1-5-21-9-9-9-999999")).is_empty());
	}

	#[test]
	fn session_compartment_reads_host_compartment_for_current_session() {
		use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
		use windows::Win32::System::Threading::GetCurrentProcessId;
		let mut session = 0u32;
		unsafe {
			ProcessIdToSessionId(GetCurrentProcessId(), &mut session).unwrap();
		}
		let platform = WindowsPlatform::new();
		assert_eq!(platform.session_compartment(session), Some(1));
	}
}
