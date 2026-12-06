//! Launch jobs on Windows (see `crate::jobs`): made, held to their limits, swept, let go of; and the
//! launcher, which every program of a launch is started by.

use std::collections::HashMap;
use std::mem::size_of;
use std::sync::{Arc, Mutex};

use windows::core::{w, BOOL, HSTRING, PWSTR};
use windows::Wdk::Foundation::OBJECT_ATTRIBUTES;
use windows::Win32::Foundation::{
	CloseHandle, GetLastError, LocalFree, ERROR_NOT_ALL_ASSIGNED, ERROR_SUCCESS, HANDLE, HLOCAL, INVALID_HANDLE_VALUE,
	NTSTATUS, OBJ_CASE_INSENSITIVE, OBJ_PERMANENT, STATUS_OBJECT_NAME_COLLISION, UNICODE_STRING, WAIT_OBJECT_0,
};
use windows::Win32::Security::Authorization::{
	ConvertStringSecurityDescriptorToSecurityDescriptorW, GetSecurityInfo, SDDL_REVISION_1, SE_KERNEL_OBJECT,
};
use windows::Win32::Security::{
	AdjustTokenPrivileges, GetTokenInformation, LookupPrivilegeValueW, TokenSessionId, LUID_AND_ATTRIBUTES,
	OWNER_SECURITY_INFORMATION, PSECURITY_DESCRIPTOR, PSID, SE_PRIVILEGE_ENABLED, TOKEN_ADJUST_PRIVILEGES,
	TOKEN_PRIVILEGES, TOKEN_PRIVILEGES_ATTRIBUTES, TOKEN_QUERY,
};
use windows::Win32::System::JobObjects::{
	AssignProcessToJobObject, IsProcessInJob, JobObjectAssociateCompletionPortInformation,
	JobObjectCpuRateControlInformation, JobObjectExtendedLimitInformation, JobObjectLimitViolationInformation,
	JobObjectNotificationLimitInformation, OpenJobObjectW, QueryInformationJobObject, SetInformationJobObject,
	TerminateJobObject, JOBOBJECTINFOCLASS, JOBOBJECT_ASSOCIATE_COMPLETION_PORT,
	JOBOBJECT_CPU_RATE_CONTROL_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
	JOBOBJECT_LIMIT_VIOLATION_INFORMATION, JOBOBJECT_NOTIFICATION_LIMIT_INFORMATION,
	JOB_OBJECT_CPU_RATE_CONTROL_ENABLE, JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP, JOB_OBJECT_CPU_RATE_CONTROL_WEIGHT_BASED,
	JOB_OBJECT_LIMIT_ACTIVE_PROCESS, JOB_OBJECT_LIMIT_JOB_MEMORY,
};
use windows::Win32::System::Registry::{RegGetValueW, HKEY_LOCAL_MACHINE, RRF_RT_REG_DWORD};
use windows::Win32::System::RemoteDesktop::{WTSEnumerateProcessesW, WTSFreeMemory, WTS_PROCESS_INFOW};
use windows::Win32::System::Threading::{
	GetCurrentProcess, GetCurrentThread, OpenProcess, OpenProcessToken, OpenThreadToken, TerminateProcess,
	WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SET_QUOTA, PROCESS_SYNCHRONIZE, PROCESS_TERMINATE,
};
use windows::Win32::System::IO::{CreateIoCompletionPort, GetQueuedCompletionStatus, OVERLAPPED};

windows::core::link!("ntdll.dll" "system" fn NtCreateJobObject(job: *mut HANDLE, access: u32, attributes: *const OBJECT_ATTRIBUTES) -> NTSTATUS);
windows::core::link!("ntdll.dll" "system" fn NtMakeTemporaryObject(handle: HANDLE) -> NTSTATUS);

use super::sid::{sid_string, token_user};
use super::STATE_KEY;
use crate::helper::{JobTarget, Processes};
use crate::jobs::{
	exit_marker, is_job_name, launch_words, resolve, sweep, Cpu, Job, Limits, MemoryEvent, Sweep, FULL_RATE, LAUNCH_ENV,
};

/// `JOB_OBJECT_ASSIGN_PROCESS`, `JOB_OBJECT_QUERY` and `READ_CONTROL`: all a launch's account may do
/// to its job, join it, read it, and read its owner and access.
const ASSIGN: u32 = 0x0001;
const QUERY: u32 = 0x0004;
const READ_CONTROL: u32 = 0x0002_0000;
/// `JOB_OBJECT_ALL_ACCESS`.
const ALL: u32 = 0x001F_001F;
/// `JobObjectMemoryUsageInformation`: what a job's processes commit now, and at most since it began.
const MEMORY_USAGE: JOBOBJECTINFOCLASS = JOBOBJECTINFOCLASS(28);
/// `JOB_OBJECT_MSG_JOB_MEMORY_LIMIT` and `JOB_OBJECT_MSG_NOTIFICATION_LIMIT`: a job's limit stopped an
/// allocation, and a job passed the commit the helper asked to hear of.
const MSG_JOB_MEMORY_LIMIT: u32 = 10;
const MSG_NOTIFICATION_LIMIT: u32 = 11;
/// What a job the helper ends for memory ends its processes with: `STATUS_NO_MEMORY`.
const ENDED_FOR_MEMORY: u32 = 0xC000_0017;
/// What the process that makes a job owns it as: the helper, LocalSystem. No one else can make a job
/// with this owner, so a job of a launch's name owned otherwise isn't the helper's.
const SYSTEM: &str = "S-1-5-18";

#[repr(C)]
#[derive(Default)]
struct MemoryUsage {
	job_memory: u64,
	peak_job_memory: u64,
}

struct Owned(HANDLE);
// A job handle is a kernel handle, which Windows lets any thread use at once: the watcher's sweep and
// the pipe's threads share them.
unsafe impl Send for Owned {}
unsafe impl Sync for Owned {}
impl Drop for Owned {
	fn drop(&mut self) {
		if !self.0.is_invalid() {
			unsafe {
				let _ = CloseHandle(self.0);
			}
		}
	}
}

/// A job's security: SYSTEM owns it; SYSTEM and the Administrators may do anything to it; the launch's
/// own account may only join it, read it, and read its owner and access (`JOB_OBJECT_ASSIGN_PROCESS |
/// JOB_OBJECT_QUERY | READ_CONTROL`, so its launcher can check SYSTEM owns it), never change its
/// limits, its security or end it, and, with the medium label, may do that from its medium token (a
/// job a SYSTEM process makes is labelled for SYSTEM otherwise). No other account, another launch's
/// included, may do anything to it.
fn job_sddl(sid: &str) -> String {
	format!("O:SYD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x20005;;;{sid})S:(ML;;NW;;;ME)")
}

/// Where a job's name is in the kernel's namespace: `Global\` is `\BaseNamedObjects\`.
fn kernel_name(name: &str) -> String {
	format!("\\BaseNamedObjects\\{}", name.strip_prefix("Global\\").unwrap_or(name))
}

fn error(what: &str, err: windows::core::Error) -> String {
	format!("Windows wouldn't {what}: {err}")
}

/// The most processes a launch's job holds at once, unless the machine's administrator set another
/// (`JobProcessLimit` under the helper's key): far more than a build or a browser runs, measured, and
/// few enough that a program starting processes without end can't exhaust the machine.
pub const PROCESSES: u32 = 1024;

/// The most processes a launch's job holds at once on this machine (`PROCESSES`).
pub fn process_limit() -> u32 {
	let mut limit = 0u32;
	let mut size = size_of::<u32>() as u32;
	let read = unsafe {
		RegGetValueW(
			HKEY_LOCAL_MACHINE,
			&HSTRING::from(STATE_KEY),
			w!("JobProcessLimit"),
			RRF_RT_REG_DWORD,
			None,
			Some((&mut limit as *mut u32).cast()),
			Some(&mut size),
		)
	};
	if read == ERROR_SUCCESS && (16..=65_536).contains(&limit) {
		limit
	} else {
		PROCESSES
	}
}

/// Turns `SeCreatePermanentPrivilege`, which a job's permanent name needs, on or off: in the token
/// this thread acts with, the one it impersonates or the process's.
fn permanent_privilege(on: bool) -> Result<(), String> {
	let mut token = HANDLE::default();
	unsafe {
		if OpenThreadToken(GetCurrentThread(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, true, &mut token).is_err() {
			OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &mut token)
				.map_err(|e| error("open the helper's token", e))?;
		}
		let token = Owned(token);
		let mut privileges = TOKEN_PRIVILEGES { PrivilegeCount: 1, Privileges: [LUID_AND_ATTRIBUTES::default()] };
		LookupPrivilegeValueW(None, w!("SeCreatePermanentPrivilege"), &mut privileges.Privileges[0].Luid)
			.map_err(|e| error("find SeCreatePermanentPrivilege", e))?;
		privileges.Privileges[0].Attributes = if on { SE_PRIVILEGE_ENABLED } else { TOKEN_PRIVILEGES_ATTRIBUTES(0) };
		AdjustTokenPrivileges(token.0, false, Some(&privileges), 0, None, None)
			.map_err(|e| error("change SeCreatePermanentPrivilege", e))?;
		if on && GetLastError() == ERROR_NOT_ALL_ASSIGNED {
			return Err("The helper doesn't hold SeCreatePermanentPrivilege, which LocalSystem does.".into());
		}
	}
	Ok(())
}

/// Turns `SeCreatePermanentPrivilege` off in the helper's own token, as the service starts: it is on
/// only for the moment a job is made (`Jobs::create`).
pub fn drop_permanent_privilege() {
	if let Err(err) = permanent_privilege(false) {
		eprintln!("{err}");
	}
}

/// Holds `job` to `limits`: the memory its processes may commit together; the CPU they use together,
/// capped at a rate or weighed against other jobs'; and at most `processes` of them at once. Nothing
/// else: no process may leave it (no breakaway), and letting go of it ends nothing (no kill on close).
/// Windows tells the helper once they commit more than `limits.notice` (`Jobs::next_event`).
fn hold(job: HANDLE, limits: Limits, processes: u32) -> Result<(), String> {
	let mut extended = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
	extended.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_JOB_MEMORY | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
	extended.BasicLimitInformation.ActiveProcessLimit = processes;
	extended.JobMemoryLimit = limits.memory as usize;
	let mut rate = JOBOBJECT_CPU_RATE_CONTROL_INFORMATION::default();
	match limits.cpu {
		Cpu::Rate(cap) => {
			rate.ControlFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP;
			rate.Anonymous.CpuRate = cap;
		}
		Cpu::Weight(weight) => {
			rate.ControlFlags = JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_WEIGHT_BASED;
			rate.Anonymous.Weight = weight;
		}
	}
	// No notice is none at all: every notification limit is off.
	let mut notice = JOBOBJECT_NOTIFICATION_LIMIT_INFORMATION::default();
	if let Some(at) = limits.notice {
		notice.JobMemoryLimit = at;
		notice.LimitFlags = JOB_OBJECT_LIMIT_JOB_MEMORY;
	}
	unsafe {
		SetInformationJobObject(
			job,
			JobObjectExtendedLimitInformation,
			(&extended as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
			size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
		)
		.map_err(|e| error("set a launch's memory limit", e))?;
		SetInformationJobObject(
			job,
			JobObjectNotificationLimitInformation,
			(&notice as *const JOBOBJECT_NOTIFICATION_LIMIT_INFORMATION).cast(),
			size_of::<JOBOBJECT_NOTIFICATION_LIMIT_INFORMATION>() as u32,
		)
		.map_err(|e| error("set the commit at which it hears of a launch's memory", e))?;
		SetInformationJobObject(
			job,
			JobObjectCpuRateControlInformation,
			(&rate as *const JOBOBJECT_CPU_RATE_CONTROL_INFORMATION).cast(),
			size_of::<JOBOBJECT_CPU_RATE_CONTROL_INFORMATION>() as u32,
		)
		.map_err(|e| error("set a launch's CPU limit", e))
	}
}

/// The limits `job` holds its processes to now.
fn limits_of(job: HANDLE) -> Result<Limits, String> {
	let mut extended = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
	let mut rate = JOBOBJECT_CPU_RATE_CONTROL_INFORMATION::default();
	let mut notice = JOBOBJECT_NOTIFICATION_LIMIT_INFORMATION::default();
	unsafe {
		QueryInformationJobObject(
			Some(job),
			JobObjectNotificationLimitInformation,
			(&mut notice as *mut JOBOBJECT_NOTIFICATION_LIMIT_INFORMATION).cast(),
			size_of::<JOBOBJECT_NOTIFICATION_LIMIT_INFORMATION>() as u32,
			None,
		)
		.map_err(|e| error("read the commit at which it hears of a launch's memory", e))?;
		QueryInformationJobObject(
			Some(job),
			JobObjectExtendedLimitInformation,
			(&mut extended as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
			size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
			None,
		)
		.map_err(|e| error("read a launch's memory limit", e))?;
		QueryInformationJobObject(
			Some(job),
			JobObjectCpuRateControlInformation,
			(&mut rate as *mut JOBOBJECT_CPU_RATE_CONTROL_INFORMATION).cast(),
			size_of::<JOBOBJECT_CPU_RATE_CONTROL_INFORMATION>() as u32,
			None,
		)
		.map_err(|e| error("read a launch's CPU limit", e))?;
	}
	let flags = rate.ControlFlags.0;
	let cpu = if flags & JOB_OBJECT_CPU_RATE_CONTROL_WEIGHT_BASED.0 != 0 {
		Cpu::Weight(unsafe { rate.Anonymous.Weight })
	} else if flags & JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP.0 != 0 {
		Cpu::Rate(unsafe { rate.Anonymous.CpuRate })
	} else {
		Cpu::Rate(FULL_RATE)
	};
	let heard = notice.LimitFlags.0 & JOB_OBJECT_LIMIT_JOB_MEMORY.0 != 0;
	Ok(Limits { memory: extended.JobMemoryLimit as u64, cpu, notice: heard.then_some(notice.JobMemoryLimit) })
}

/// The SID that owns the kernel object `handle`.
fn owner_of(handle: HANDLE) -> Option<String> {
	let mut owner = PSID::default();
	let mut descriptor = PSECURITY_DESCRIPTOR::default();
	unsafe {
		let done = GetSecurityInfo(
			handle,
			SE_KERNEL_OBJECT,
			OWNER_SECURITY_INFORMATION,
			Some(&mut owner),
			None,
			None,
			None,
			Some(&mut descriptor),
		);
		if done != ERROR_SUCCESS {
			return None;
		}
		let sid = sid_string(owner);
		let _ = LocalFree(Some(HLOCAL(descriptor.0)));
		sid
	}
}

/// The jobs the helper holds, by name, and the most processes each holds at once; and the completion
/// port Windows tells the helper of their memory on, each job's messages carrying a key of its own.
pub struct Jobs {
	held: Mutex<HashMap<String, Arc<Owned>>>,
	processes: u32,
	port: Option<Owned>,
	keys: Mutex<(usize, HashMap<usize, String>)>,
}

impl Jobs {
	pub fn new(processes: u32) -> Self {
		let port = match unsafe { CreateIoCompletionPort(INVALID_HANDLE_VALUE, None, 0, 1) } {
			Ok(port) => Some(Owned(port)),
			Err(e) => {
				eprintln!(
					"{}: launches are held to their limits a second apart only.",
					error("make a completion port", e)
				);
				None
			}
		};
		Self { held: Mutex::new(HashMap::new()), processes, port, keys: Mutex::new((0, HashMap::new())) }
	}

	fn held(&self) -> std::sync::MutexGuard<'_, HashMap<String, Arc<Owned>>> {
		self.held.lock().unwrap_or_else(|e| e.into_inner())
	}

	fn keys(&self) -> std::sync::MutexGuard<'_, (usize, HashMap<usize, String>)> {
		self.keys.lock().unwrap_or_else(|e| e.into_inner())
	}

	/// Whether Windows tells the helper of its jobs' memory (`next_event`).
	pub fn hears(&self) -> bool {
		self.port.is_some()
	}

	/// Has Windows tell the helper of the memory of `job`, named `name` and held already, on its
	/// completion port, under a key of its own: in place of a port it told before, a helper's that has
	/// ended. Its key is known before Windows can post under it, so no message of it is passed over.
	/// Where Windows won't, the helper's pass a second apart holds the job alone.
	fn hear(&self, job: HANDLE, name: &str) {
		let Some(port) = &self.port else { return };
		let key = {
			let mut keys = self.keys();
			keys.0 += 1;
			let key = keys.0;
			keys.1.insert(key, name.to_string());
			key
		};
		let associate = |port: HANDLE| {
			let to = JOBOBJECT_ASSOCIATE_COMPLETION_PORT {
				CompletionKey: key as *mut core::ffi::c_void,
				CompletionPort: port,
			};
			unsafe {
				SetInformationJobObject(
					job,
					JobObjectAssociateCompletionPortInformation,
					(&to as *const JOBOBJECT_ASSOCIATE_COMPLETION_PORT).cast(),
					size_of::<JOBOBJECT_ASSOCIATE_COMPLETION_PORT>() as u32,
				)
			}
		};
		let told = associate(port.0).or_else(|_| associate(HANDLE::default()).and_then(|()| associate(port.0)));
		if let Err(e) = told {
			self.keys().1.remove(&key);
			eprintln!("{}: it is held a second apart only.", error(&format!("tell the helper of {name}'s memory"), e));
		}
	}

	/// Stops hearing of the job named `name`: what Windows still says of it is passed over.
	fn unhear(&self, name: &str) {
		self.keys().1.retain(|_, held| held != name);
	}

	/// What Windows said next of a job's memory, waiting at most `wait_ms`: the job's name, and what it
	/// said; `None` where it said nothing of the kind in time, or of a job the helper no longer holds.
	/// A notice is read back (`JobObjectLimitViolationInformation`), which Windows waits for before it
	/// sends the next.
	pub fn next_event(&self, wait_ms: u32) -> Option<(String, MemoryEvent)> {
		let port = self.port.as_ref()?;
		let mut message = 0u32;
		let mut key = 0usize;
		let mut overlapped: *mut OVERLAPPED = std::ptr::null_mut();
		unsafe { GetQueuedCompletionStatus(port.0, &mut message, &mut key, &mut overlapped, wait_ms) }.ok()?;
		let event = match message {
			MSG_JOB_MEMORY_LIMIT => MemoryEvent::Limit,
			MSG_NOTIFICATION_LIMIT => MemoryEvent::Notice,
			_ => return None,
		};
		let name = self.keys().1.get(&key).cloned()?;
		if event == MemoryEvent::Notice {
			let handle = self.held().get(&name).cloned()?;
			let mut violation = JOBOBJECT_LIMIT_VIOLATION_INFORMATION::default();
			let read = unsafe {
				QueryInformationJobObject(
					Some(handle.0),
					JobObjectLimitViolationInformation,
					(&mut violation as *mut JOBOBJECT_LIMIT_VIOLATION_INFORMATION).cast(),
					size_of::<JOBOBJECT_LIMIT_VIOLATION_INFORMATION>() as u32,
					None,
				)
			};
			if read.is_ok() && violation.ViolationLimitFlags.0 & JOB_OBJECT_LIMIT_JOB_MEMORY.0 == 0 {
				return None;
			}
		}
		Some((name, event))
	}

	/// Ends every process of the job named `name` at once.
	pub fn end(&self, name: &str) -> Result<(), String> {
		let handle = self.held().get(name).cloned().ok_or_else(|| format!("The helper holds no job named {name}."))?;
		unsafe { TerminateJobObject(handle.0, ENDED_FOR_MEMORY) }.map_err(|e| error("end a launch's job", e))
	}

	/// Makes `job` for the account `sid`, held to `limits`. Its name is permanent: it stays with no
	/// handle open, a helper's that died included, so a helper that starts again finds the job by it,
	/// and no one else can take the name, until `release` lets go of it. One of its name already there
	/// isn't the helper's to take: it is refused.
	pub fn create(&self, job: &Job, sid: &str, limits: Limits) -> Result<(), String> {
		let sddl = HSTRING::from(job_sddl(sid));
		let mut descriptor = PSECURITY_DESCRIPTOR::default();
		unsafe {
			ConvertStringSecurityDescriptorToSecurityDescriptorW(&sddl, SDDL_REVISION_1, &mut descriptor, None)
				.map_err(|e| error("read a job's security", e))?;
		}
		let mut name: Vec<u16> = kernel_name(&job.name).encode_utf16().collect();
		let bytes = (name.len() * 2) as u16;
		let object = UNICODE_STRING { Length: bytes, MaximumLength: bytes, Buffer: PWSTR(name.as_mut_ptr()) };
		let attributes = OBJECT_ATTRIBUTES {
			Length: size_of::<OBJECT_ATTRIBUTES>() as u32,
			ObjectName: &object,
			Attributes: OBJ_CASE_INSENSITIVE | OBJ_PERMANENT,
			SecurityDescriptor: descriptor.0.cast(),
			..Default::default()
		};
		let mut made = HANDLE::default();
		// The privilege a permanent name needs, which LocalSystem holds, is on only while the job is
		// made, under the lock, so no other thread acts with it on.
		let status = {
			let _one = self.held();
			let on = permanent_privilege(true);
			let status = on.as_ref().map(|()| unsafe { NtCreateJobObject(&mut made, ALL, &attributes) });
			let off = permanent_privilege(false);
			unsafe {
				let _ = LocalFree(Some(HLOCAL(descriptor.0)));
			}
			status?
				.ok()
				.map_err(|e| {
					if e.code() == STATUS_OBJECT_NAME_COLLISION.to_hresult() {
						format!("A job named {} was there before the helper made it.", job.name)
					} else {
						error("make a launch's job", e)
					}
				})
				.map(|()| Owned(made))
				.and_then(|handle| match off {
					// Made, with the privilege left on: let go of again, its name with it.
					Err(err) => {
						unsafe {
							let _ = NtMakeTemporaryObject(handle.0);
						}
						Err(err)
					}
					Ok(()) => Ok(handle),
				})
		};
		let handle = status?;
		if let Err(err) = hold(handle.0, limits, self.processes) {
			unsafe {
				let _ = NtMakeTemporaryObject(handle.0);
			}
			return Err(err);
		}
		let raw = handle.0;
		self.held().insert(job.name.clone(), Arc::new(handle));
		self.hear(raw, &job.name);
		Ok(())
	}

	/// Holds `job` again after the helper started again: the job itself, where its name stayed and
	/// SYSTEM owns it, with the limits it has (the helper's pool sets them again once it is told the
	/// pool); else a new one held to `limits`, which the sweep fills again. Answers the limits it holds
	/// the job to now. Ends nothing.
	pub fn adopt(&self, job: &Job, sid: &str, limits: Limits) -> Result<Limits, String> {
		let held = self.held().get(&job.name).cloned();
		if let Some(handle) = held {
			return limits_of(handle.0);
		}
		match unsafe { OpenJobObjectW(ALL, false, &HSTRING::from(&job.name)) } {
			Ok(found) => {
				let handle = Owned(found);
				if owner_of(handle.0).as_deref() != Some(SYSTEM) {
					return Err(format!("The job named {} isn't the helper's.", job.name));
				}
				let now = limits_of(handle.0)?;
				let raw = handle.0;
				self.held().insert(job.name.clone(), Arc::new(handle));
				self.hear(raw, &job.name);
				Ok(now)
			}
			Err(_) => self.create(job, sid, limits).map(|()| limits),
		}
	}

	/// Lets go of the job named `name`: it goes once its processes do, whose limits it keeps till then.
	pub fn close(&self, name: &str) {
		self.unhear(name);
		self.held().remove(name);
	}

	/// Lets go of the job named `name` for good, once nothing of its launch runs: its name goes now,
	/// and the job with its last process and handle. Done already if there is none, or one SYSTEM
	/// doesn't own, which isn't the helper's.
	pub fn release(&self, name: &str) {
		self.unhear(name);
		let held = self.held().remove(name);
		let handle = match held {
			Some(handle) => handle,
			None => match unsafe { OpenJobObjectW(ALL, false, &HSTRING::from(name)) } {
				Ok(found) => Arc::new(Owned(found)),
				Err(_) => return,
			},
		};
		if owner_of(handle.0).as_deref() == Some(SYSTEM) {
			unsafe {
				let _ = NtMakeTemporaryObject(handle.0);
			}
		}
	}

	pub fn set_limits(&self, name: &str, limits: Limits) -> Result<(), String> {
		match self.held().get(name) {
			Some(handle) => hold(handle.0, limits, self.processes),
			None => Err(format!("The helper holds no job named {name}.")),
		}
	}

	/// What the job's processes commit now, in bytes.
	pub fn memory(&self, name: &str) -> Option<u64> {
		let held = self.held();
		let handle = held.get(name)?;
		let mut usage = MemoryUsage::default();
		unsafe {
			QueryInformationJobObject(
				Some(handle.0),
				MEMORY_USAGE,
				(&mut usage as *mut MemoryUsage).cast(),
				size_of::<MemoryUsage>() as u32,
				None,
			)
			.ok()?;
		}
		Some(usage.job_memory)
	}

	/// Every process of each launch's account in `listed` (by id and user, as `processes` lists them)
	/// joins its launch's job, or ends where it can't: in another session, or in a job of another
	/// hierarchy; or, for an ending launch, ends, wherever it runs (`crate::jobs::sweep`). One Windows
	/// won't open (a protected process Windows itself runs for the account) is left. The jobs' handles
	/// are taken under the lock and used after it, so making, setting and letting go of jobs never wait
	/// on a sweep: a job let go of meanwhile keeps its handle until the sweep is done with it.
	pub fn sweep(&self, launches: &[JobTarget], listed: &[(u32, String)]) {
		let jobs: HashMap<String, Arc<Owned>> = {
			let held = self.held();
			launches.iter().filter_map(|l| Some((l.job.clone(), held.get(&l.job)?.clone()))).collect()
		};
		for (pid, sid) in listed.iter().cloned() {
			let Some(launch) = launches.iter().find(|l| l.sid.eq_ignore_ascii_case(&sid)) else { continue };
			// An ending launch's processes end wherever they are, its job held or not.
			let job = jobs.get(&launch.job).map(|job| job.0);
			if job.is_none() && !launch.ending {
				continue;
			}
			let access = if launch.ending {
				PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_TERMINATE
			} else {
				PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SET_QUOTA | PROCESS_TERMINATE
			};
			let Ok(process) = (unsafe { OpenProcess(access, false, pid) }) else { continue };
			let process = Owned(process);
			// The handle pins the process: what it is is read from it, never from the list, whose pid
			// may be another process's by now.
			let Some((user, session)) = identity(process.0) else { continue };
			if !user.eq_ignore_ascii_case(&launch.sid) {
				continue;
			}
			let Some(job) = job.filter(|_| !launch.ending) else {
				end(process.0, pid, launch);
				continue;
			};
			let (Some(in_launch), Some(in_any)) = (in_job(process.0, Some(job)), in_job(process.0, None)) else {
				continue;
			};
			match sweep(session, launch.session, in_launch, in_any, launch.ending) {
				Sweep::Keep => {}
				Sweep::Assign => assign_or_end(job, process.0, pid, launch),
				Sweep::End => end(process.0, pid, launch),
			}
		}
	}
}

/// Whether `process` is in `job`, or, with none, in any job; `None` if Windows won't say.
fn in_job(process: HANDLE, job: Option<HANDLE>) -> Option<bool> {
	let mut inside = BOOL::default();
	unsafe { IsProcessInJob(process, job, &mut inside) }.ok()?;
	Some(inside.as_bool())
}

/// Puts `process`, seen in no job, into `job`. Where Windows refuses, it is looked at again: in the
/// job by now (its launcher joined it meanwhile), it stays; else it put itself in a job of its own
/// since it was looked at, and ends in this same pass, never living a tick outside the launch's
/// limits.
fn assign_or_end(job: HANDLE, process: HANDLE, pid: u32, launch: &JobTarget) {
	if unsafe { AssignProcessToJobObject(job, process) }.is_ok() || in_job(process, Some(job)) == Some(true) {
		return;
	}
	end(process, pid, launch);
}

fn end(process: HANDLE, pid: u32, launch: &JobTarget) {
	if unsafe { TerminateProcess(process, 1) }.is_ok() {
		if launch.ending {
			eprintln!("Ended process {pid} of {}: its launch has ended.", launch.sid);
		} else {
			eprintln!(
				"Ended process {pid} of {}: it ran outside its launch's job, where chopin can't hold it to the launch's share.",
				launch.sid
			);
		}
	}
}

/// Whether a process of the account `sid` that `listed` lists may run still: any listed, but one
/// Windows protects (the helper can't end it) that runs still as the account. One that has ended since
/// it was listed counts: it may have started another first, which only a later list holds; and so does
/// one whose id another process has by now.
pub fn agent_runs(sid: &str, listed: &[(u32, String)]) -> bool {
	listed.iter().filter(|(_, user)| user.eq_ignore_ascii_case(sid)).any(|&(pid, _)| !protected(pid, sid))
}

/// Whether process `pid` is one of the account `sid` that runs still and that the helper can't end.
fn protected(pid: u32, sid: &str) -> bool {
	if unsafe { OpenProcess(PROCESS_TERMINATE, false, pid) }.map(|process| drop(Owned(process))).is_ok() {
		return false;
	}
	let Ok(process) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, false, pid) })
	else {
		return false;
	};
	let process = Owned(process);
	identity(process.0).is_some_and(|(user, _)| user.eq_ignore_ascii_case(sid))
		&& unsafe { WaitForSingleObject(process.0, 0) } != WAIT_OBJECT_0
}

/// The user and the Windows session of the process `process`.
fn identity(process: HANDLE) -> Option<(String, u32)> {
	let mut token = HANDLE::default();
	unsafe {
		OpenProcessToken(process, TOKEN_QUERY, &mut token).ok()?;
		let token = Owned(token);
		let user = token_user(token.0)?;
		let mut session = 0u32;
		let mut size = 0u32;
		GetTokenInformation(
			token.0,
			TokenSessionId,
			Some((&mut session as *mut u32).cast()),
			size_of::<u32>() as u32,
			&mut size,
		)
		.ok()?;
		Some((user, session))
	}
}

/// Every process of the machine, by its id and its user's SID, from one look Windows takes; `None`
/// where Windows won't list them, which decides nothing (`Helper::job_tick`). Windows reads each
/// process's user after it lists it: one that ends meanwhile is listed without it (measured: under a
/// churn of short-lived programs, a few in every thousand looks), and the list isn't whole then. Only
/// the idle process (id 0) has no user at all.
pub fn processes() -> Option<Processes> {
	let mut found = Processes { listed: Vec::new(), whole: true };
	unsafe {
		let mut list: *mut WTS_PROCESS_INFOW = std::ptr::null_mut();
		let mut count = 0u32;
		WTSEnumerateProcessesW(None, 0, 1, &mut list, &mut count).ok()?;
		if list.is_null() {
			return (count == 0).then_some(found);
		}
		for process in std::slice::from_raw_parts(list, count as usize) {
			match (!process.pUserSid.is_invalid()).then(|| sid_string(process.pUserSid)).flatten() {
				Some(sid) => found.listed.push((process.ProcessId, sid)),
				None if process.ProcessId != 0 => found.whole = false,
				None => {}
			}
		}
		WTSFreeMemory(list.cast());
	}
	Some(found)
}

/// `launch <job>`, with the program's words in `LAUNCH_ENV`: what every program of a launch is
/// started by, as the launch's account in its session. It joins the launch's job first, so the
/// program, and everything it starts, is in it from its first instruction, and can't leave it; then
/// starts the program, found on the session's `Path` as cmd.exe finds it (`crate::jobs::resolve`),
/// with its words as they were given, its own standard handles, environment (without `LAUNCH_ENV`)
/// and folder, and ends as the program does. A job it can't join starts nothing.
pub fn launch(name: &str) -> i32 {
	let refuse = |why: String| {
		eprintln!("chopin can't hold this launch to its share of the machine, so it starts nothing: {why}.");
		1
	};
	let Some(words) = std::env::var(LAUNCH_ENV).ok().and_then(|value| launch_words(&value)) else {
		return refuse(format!("it wasn't given its program in {LAUNCH_ENV}"));
	};
	if !is_job_name(name) {
		return refuse(format!("{name} isn't a launch's job"));
	}
	// Its handle is held while its program runs, which keeps the job's name, whatever else does.
	let job = match unsafe { OpenJobObjectW(ASSIGN | QUERY | READ_CONTROL, false, &HSTRING::from(name)) } {
		Ok(job) => Owned(job),
		Err(err) => return refuse(format!("Windows wouldn't let it open its job ({err})")),
	};
	// Only a job the helper made: SYSTEM owns it, which no launch's account can make one be.
	if owner_of(job.0).as_deref() != Some(SYSTEM) {
		return refuse("its job isn't the helper's".into());
	}
	// The sweep may have put it in the job already, before it joined it itself.
	if in_job(unsafe { GetCurrentProcess() }, Some(job.0)) != Some(true) {
		if let Err(err) = unsafe { AssignProcessToJobObject(job.0, GetCurrentProcess()) } {
			return refuse(format!("Windows wouldn't let it join its job ({err})"));
		}
	}
	let path = std::env::var("Path").or_else(|_| std::env::var("PATH")).unwrap_or_default();
	let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".into());
	let Some(program) = resolve(&words[0], &path, &pathext, |file| std::path::Path::new(file).is_file()) else {
		eprintln!("{} isn't on this session's Path.", words[0]);
		return 1;
	};
	// cmd.exe would read a % in a batch file's own path as a variable's.
	let batch = [".bat", ".cmd"].iter().any(|ext| program.to_ascii_lowercase().ends_with(ext));
	if batch && program.contains('%') {
		eprintln!("chopin starts no batch file whose path has a % in it: {program}.");
		return 1;
	}
	let ran = std::process::Command::new(&program).args(&words[1..]).env_remove(LAUNCH_ENV).status();
	drop(job);
	match ran {
		Ok(status) => {
			let code = status.code().unwrap_or(1);
			if let Some(marker) = exit_marker(code) {
				eprint!("{marker}");
			}
			code
		}
		Err(err) => {
			eprintln!("Couldn't start {program}: {err}");
			1
		}
	}
}

#[cfg(test)]
mod tests {
	use std::path::{Path, PathBuf};
	use std::process::Command;
	use std::time::Instant;

	use windows::core::PCWSTR;
	use windows::Win32::Security::{
		DuplicateTokenEx, ImpersonateLoggedOnUser, LogonUserW, RevertToSelf, SecurityImpersonation, TokenImpersonation,
		LOGON32_LOGON_NETWORK, LOGON32_PROVIDER_DEFAULT, TOKEN_ALL_ACCESS, TOKEN_DUPLICATE,
	};
	use windows::Win32::System::JobObjects::{
		CreateJobObjectW, JobObjectBasicAccountingInformation, TerminateJobObject,
		JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
	};
	use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
	use windows::Win32::System::Threading::{
		CreateProcessW, GetActiveProcessorCount, ALL_PROCESSOR_GROUPS, CREATE_BREAKAWAY_FROM_JOB, CREATE_NO_WINDOW,
		PROCESS_INFORMATION, STARTUPINFOW,
	};

	use super::*;
	use crate::jobs::{job_name, rate_of, Share, MIB};

	/// These run as an administrator, as CI's Windows runner does: they make jobs owned by SYSTEM, and
	/// local accounts.
	fn admin() -> bool {
		std::env::var_os("CHOPIN_TEST_WINDOWS_ADMIN").is_some()
	}

	/// Runs `f` as the helper does, as LocalSystem, whose privilege a job's permanent name needs: on
	/// this thread, with the token of the machine's winlogon, which an administrator may borrow.
	fn as_system<T>(f: impl FnOnce() -> T) -> T {
		super::super::endpoints::enable_debug_privilege().unwrap();
		let winlogon = processes()
			.unwrap()
			.listed
			.into_iter()
			.filter(|(_, sid)| sid == SYSTEM)
			.find_map(|(pid, _)| {
				let process = Owned(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?);
				let mut name = [0u16; 260];
				let mut size = name.len() as u32;
				unsafe {
					windows::Win32::System::Threading::QueryFullProcessImageNameW(
						process.0,
						windows::Win32::System::Threading::PROCESS_NAME_WIN32,
						PWSTR(name.as_mut_ptr()),
						&mut size,
					)
				}
				.ok()?;
				String::from_utf16_lossy(&name[..size as usize])
					.to_lowercase()
					.ends_with("\\winlogon.exe")
					.then_some(process)
			})
			.expect("no winlogon to borrow LocalSystem's token from");
		unsafe {
			let mut token = HANDLE::default();
			OpenProcessToken(winlogon.0, TOKEN_DUPLICATE | TOKEN_QUERY, &mut token).unwrap();
			let token = Owned(token);
			let mut system = HANDLE::default();
			DuplicateTokenEx(token.0, TOKEN_ALL_ACCESS, None, SecurityImpersonation, TokenImpersonation, &mut system)
				.unwrap();
			let system = Owned(system);
			ImpersonateLoggedOnUser(system.0).unwrap();
			let done = f();
			RevertToSelf().unwrap();
			done
		}
	}

	fn me() -> String {
		unsafe {
			let mut token = HANDLE::default();
			OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).unwrap();
			let token = Owned(token);
			token_user(token.0).unwrap()
		}
	}

	fn host() -> u32 {
		unsafe { GetActiveProcessorCount(ALL_PROCESSOR_GROUPS) }
	}

	fn random() -> u128 {
		use std::hash::{BuildHasher, RandomState};
		(RandomState::new().hash_one(1) as u128) << 64 | RandomState::new().hash_one(2) as u128
	}

	/// A launch's job for `sid`, of `memory_mib` and `cpus`.
	fn job(jobs: &Jobs, sid: &str, memory_mib: u32, cpus: u32) -> Job {
		let job = Job { name: job_name(random()), share: Share { memory_mib, cpus }, kind: None };
		let limits =
			Limits { memory: u64::from(memory_mib) * MIB, cpu: Cpu::Rate(rate_of(cpus, host())), notice: None };
		as_system(|| jobs.create(&job, sid, limits)).unwrap();
		job
	}

	/// The helper's own program, built beside the tests (`cargo build` before `cargo test`).
	fn helper() -> PathBuf {
		let tests = std::env::current_exe().unwrap();
		let helper = tests.parent().unwrap().parent().unwrap().join("chopin-session-helper.exe");
		assert!(helper.exists(), "{} isn't built: run cargo build first.", helper.display());
		helper
	}

	/// The launcher, to start `program` in `job`, given it as the connector gives it.
	fn launcher(job: &Job, program: &[&str]) -> Command {
		let mut command = Command::new(helper());
		command.args(["launch", &job.name]).env(LAUNCH_ENV, serde_json::to_string(program).unwrap());
		command
	}

	/// Runs the PowerShell script `script` as a launch's program is run: through the launcher, in `job`.
	fn launched(job: &Job, script: &str) -> String {
		launched_in(job, script, &std::env::current_dir().unwrap())
	}

	/// `launched`, with `folder` as the launch's working folder.
	fn launched_in(job: &Job, script: &str, folder: &Path) -> String {
		let file = std::env::temp_dir().join(format!("chopin-job-test-{:x}.ps1", random()));
		std::fs::write(&file, script).unwrap();
		let file = file.display().to_string();
		let program = ["powershell", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", &file];
		let output = launcher(job, &program).current_dir(folder).output().unwrap();
		let _ = std::fs::remove_file(&file);
		format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr))
	}

	/// A folder of the test's own in the temporary folder, removed with it however the test ends.
	struct Scratch(PathBuf);

	impl Scratch {
		fn new() -> Scratch {
			let folder = std::env::temp_dir().join(format!("chopin-job-test-{:x}", random()));
			std::fs::create_dir(&folder).unwrap();
			Scratch(folder)
		}
	}

	impl Drop for Scratch {
		fn drop(&mut self) {
			let _ = std::fs::remove_dir_all(&self.0);
		}
	}

	fn accounting(jobs: &Jobs, name: &str) -> JOBOBJECT_BASIC_ACCOUNTING_INFORMATION {
		let held = jobs.held();
		let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
		unsafe {
			QueryInformationJobObject(
				Some(held[name].0),
				JobObjectBasicAccountingInformation,
				(&mut accounting as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
				size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
				None,
			)
			.unwrap();
		}
		accounting
	}

	fn cpu_seconds(jobs: &Jobs, name: &str) -> f64 {
		let accounting = accounting(jobs, name);
		(accounting.TotalUserTime + accounting.TotalKernelTime) as f64 / 1e7
	}

	/// How many MiB a memory hog got to before Windows refused it more: `<what> stopped at <n> MiB`.
	fn stopped_at(said: &str, what: &str) -> u64 {
		let at = said.find(&format!("{what} stopped at ")).unwrap_or_else(|| panic!("{said}")) + what.len() + 12;
		said[at..].split(' ').next().unwrap().parse().unwrap()
	}

	/// Which steps `in_a_launch` takes, when the test binary runs it as a launch's program.
	const IN_A_LAUNCH: &str = "CHOPIN_TEST_IN_A_LAUNCH";

	/// Runs this test binary as a launch's program, in `job`, to take `steps` there (`in_a_launch`):
	/// native code, so what happens is up to the launch's limits, not to PowerShell or a compiler.
	fn launched_steps(job: &Job, steps: &str) -> String {
		let me = std::env::current_exe().unwrap().display().to_string();
		let program = [me.as_str(), "--exact", "windows::jobs::tests::in_a_launch", "--nocapture", "--test-threads=1"];
		let output = launcher(job, &program).env(IN_A_LAUNCH, steps).output().unwrap();
		format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr))
	}

	/// What a launch's program tries, run by `launched_steps`; nothing in an ordinary test run.
	#[test]
	fn in_a_launch() {
		let Ok(steps) = std::env::var(IN_A_LAUNCH) else {
			return;
		};
		for step in steps.split(',') {
			match step {
				"hog" => hog(),
				"breakaway" => println!("{}", breakaway()),
				"nest" => println!("{}", nest()),
				_ => panic!("{step} isn't a step in_a_launch takes"),
			}
		}
	}

	/// Takes memory 16 MiB at a time and holds it until the launch's limit refuses more, or up to
	/// 4 GiB, which no launch here is given; then lets it go, says how far it got, and carries on.
	fn hog() {
		let mut held: Vec<Vec<u8>> = Vec::new();
		let refused = loop {
			if held.len() * 16 >= 4096 {
				break false;
			}
			let mut more = Vec::new();
			if more.try_reserve_exact(16 * MIB as usize).is_err() {
				break true;
			}
			held.push(more);
		};
		let mb = held.len() * 16;
		drop(held);
		println!("hog stopped at {mb} MiB: {}", if refused { "refused" } else { "never refused" });
		println!("still running");
	}

	/// Starts cmd.exe outside the launch's job, as `CREATE_BREAKAWAY_FROM_JOB` asks.
	fn breakaway() -> String {
		let system = std::env::var("SystemRoot").unwrap();
		let mut command: Vec<u16> = format!("{system}\\System32\\cmd.exe /c exit\0").encode_utf16().collect();
		let startup = STARTUPINFOW { cb: size_of::<STARTUPINFOW>() as u32, ..Default::default() };
		let mut started = PROCESS_INFORMATION::default();
		let made = unsafe {
			CreateProcessW(
				PCWSTR::null(),
				Some(PWSTR(command.as_mut_ptr())),
				None,
				None,
				false,
				CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW,
				None,
				PCWSTR::null(),
				&startup,
				&mut started,
			)
		};
		match made {
			Ok(()) => {
				drop(Owned(started.hProcess));
				drop(Owned(started.hThread));
				"breakaway allowed".into()
			}
			Err(error) => format!("breakaway refused {}", error.code().0 & 0xFFFF),
		}
	}

	/// Puts this process in a job of its own too, one with room for 4 GiB.
	fn nest() -> String {
		let Ok(own) = (unsafe { CreateJobObjectW(None, PCWSTR::null()) }) else {
			return "nest not made".into();
		};
		let own = Owned(own);
		let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
		limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_JOB_MEMORY;
		limits.JobMemoryLimit = 4 << 30;
		let set = unsafe {
			SetInformationJobObject(
				own.0,
				JobObjectExtendedLimitInformation,
				(&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
				size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
			)
		};
		if let Err(error) = set {
			return format!("nest set refused {}", error.code().0 & 0xFFFF);
		}
		match unsafe { AssignProcessToJobObject(own.0, GetCurrentProcess()) } {
			Ok(()) => "nested".into(),
			Err(error) => format!("nest refused {}", error.code().0 & 0xFFFF),
		}
	}

	#[test]
	fn a_launchs_programs_are_held_to_its_memory_and_cpu_and_none_leaves_its_job() {
		if !admin() {
			return;
		}
		let jobs = Jobs::new(PROCESSES);
		let job = job(&jobs, &me(), 512, 1);
		// A memory hog stops at the launch's limit, and lives on.
		let said = launched_steps(&job, "hog");
		assert!(said.contains(": refused") && said.contains("still running"), "{said}");
		assert!((16..512).contains(&stopped_at(&said, "hog")), "{said}");
		// Four busy programs use about the one processor that is its share, not one each. They're counted
		// from when all four have started and are told to begin until the last has ended, so the seconds
		// PowerShell can take to start them on a busy machine aren't counted as time they could have used.
		// The launch works in a folder of the test's, so the programs name their files there by name alone.
		let signals = Scratch::new();
		launched_in(
			&job,
			"1..4 | ForEach-Object { Start-Process powershell.exe -WindowStyle Hidden -ArgumentList '-NoProfile', '-Command', \"New-Item started-$_ | Out-Null; while (-not (Test-Path go)) { Start-Sleep -Milliseconds 10 }; `$end = [DateTime]::Now.AddSeconds(6); while ([DateTime]::Now -lt `$end) {}\" }\n$deadline = [DateTime]::Now.AddSeconds(60)\nwhile (@(Get-ChildItem started-*).Count -lt 4 -and [DateTime]::Now -lt $deadline) { Start-Sleep -Milliseconds 10 }\n",
			&signals.0,
		);
		assert_eq!(std::fs::read_dir(&signals.0).unwrap().count(), 4, "the four busy programs didn't all start");
		let before = cpu_seconds(&jobs, &job.name);
		let started = Instant::now();
		std::fs::write(signals.0.join("go"), "").unwrap();
		while accounting(&jobs, &job.name).ActiveProcesses > 0 {
			assert!(started.elapsed().as_secs() < 60, "the four busy programs didn't end");
			std::thread::sleep(std::time::Duration::from_millis(10));
		}
		let used = (cpu_seconds(&jobs, &job.name) - before) / started.elapsed().as_secs_f64();
		assert!((0.5..=1.3).contains(&used), "the launch used {used} of 1 processor's share");
		// Nothing leaves it: a breakaway is refused, and a job a program makes of its own, with room
		// for 4 GiB, is held to the launch's 512 MiB still.
		let said = launched_steps(&job, "breakaway,nest,hog");
		assert!(said.contains("breakaway refused 5"), "{said}");
		assert!(said.contains("nested"), "{said}");
		assert!(stopped_at(&said, "hog") < 512, "{said}");
		jobs.release(&job.name);
	}

	/// What Windows says of `job`'s memory within `seconds`, or until it has said `until`.
	fn heard(jobs: &Jobs, job: &Job, until: MemoryEvent, seconds: u64) -> Vec<MemoryEvent> {
		let started = Instant::now();
		let mut heard = Vec::new();
		while started.elapsed().as_secs() < seconds && !heard.contains(&until) {
			if let Some((name, event)) = jobs.next_event(250) {
				if name == job.name {
					heard.push(event);
				}
			}
		}
		heard
	}

	#[test]
	fn windows_tells_the_helper_of_a_jobs_memory_and_a_job_it_ends_ends_whole() {
		if !admin() {
			return;
		}
		let jobs = Jobs::new(PROCESSES);
		assert!(jobs.hears());
		let job = job(&jobs, &me(), 512, 1);
		// Weighed against other jobs, with no cap; heard of past 128 MiB: read back as set.
		let limits = Limits { memory: 512 * MIB, cpu: Cpu::Weight(9), notice: Some(128 * MIB) };
		jobs.set_limits(&job.name, limits).unwrap();
		assert_eq!(limits_of(jobs.held()[&job.name].0).unwrap(), limits);
		// A hog passes the notice and is held at the limit all the same; Windows says so, and says so
		// again the next time, as the notice was read.
		for _ in 0..2 {
			let said = launched_steps(&job, "hog");
			assert!(said.contains(": refused") && (128..512).contains(&stopped_at(&said, "hog")), "{said}");
			let events = heard(&jobs, &job, MemoryEvent::Notice, 10);
			assert!(events.contains(&MemoryEvent::Notice), "{events:?}");
		}
		// No notice is none: a hog is heard of no more.
		jobs.set_limits(&job.name, Limits { notice: None, ..limits }).unwrap();
		assert_eq!(limits_of(jobs.held()[&job.name].0).unwrap().notice, None);
		launched_steps(&job, "hog");
		assert!(!heard(&jobs, &job, MemoryEvent::Notice, 3).contains(&MemoryEvent::Notice));
		// Ended, every process of the job goes at once, the launcher with them, saying it ran out of memory.
		let mut running = launcher(&job, &["powershell", "-NoProfile", "-Command", "Start-Sleep 120"]).spawn().unwrap();
		let started = Instant::now();
		while accounting(&jobs, &job.name).ActiveProcesses < 2 {
			assert!(started.elapsed().as_secs() < 60, "the launch didn't start");
			std::thread::sleep(std::time::Duration::from_millis(10));
		}
		jobs.end(&job.name).unwrap();
		assert_eq!(running.wait().unwrap().code(), Some(ENDED_FOR_MEMORY as i32));
		while accounting(&jobs, &job.name).ActiveProcesses > 0 {
			assert!(started.elapsed().as_secs() < 60, "the ended job's processes didn't end");
			std::thread::sleep(std::time::Duration::from_millis(10));
		}
		jobs.release(&job.name);
		assert!(jobs.end(&job.name).is_err(), "a job let go of isn't the helper's to end");
	}

	#[test]
	fn computer_use_still_answers_in_a_launch_whose_cpu_share_is_full() {
		if !admin() {
			return;
		}
		let jobs = Jobs::new(PROCESSES);
		let job = job(&jobs, &me(), 2048, 1);
		// Its own busy programs fill its one processor's share, while it reads the desktop's UI tree and
		// takes a screenshot, as agent-desktop does.
		let said = launched(
			&job,
			r#"$burn = 1..4 | ForEach-Object { Start-Process powershell.exe -WindowStyle Hidden -PassThru -ArgumentList '-NoProfile', '-Command', '$end = [DateTime]::Now.AddSeconds(120); while ([DateTime]::Now -lt $end) {}' }
Start-Sleep 3
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing
$t = [Diagnostics.Stopwatch]::StartNew()
$n = [Windows.Automation.AutomationElement]::RootElement.FindAll([Windows.Automation.TreeScope]::Children, [Windows.Automation.Condition]::TrueCondition).Count
"ui tree of $n windows in $($t.ElapsedMilliseconds) ms"
$t.Restart()
$shot = New-Object Drawing.Bitmap 320, 200
[Drawing.Graphics]::FromImage($shot).CopyFromScreen(0, 0, 0, 0, $shot.Size)
"screenshot in $($t.ElapsedMilliseconds) ms"
$burn | Stop-Process -Force
"#,
		);
		for what in ["ui tree of", "screenshot in"] {
			let at = said.find(what).unwrap_or_else(|| panic!("{said}"));
			let ms: u64 = said[at..].split(" ms").next().unwrap().rsplit(' ').next().unwrap().parse().unwrap();
			assert!(ms < 60_000, "{said}");
		}
		jobs.release(&job.name);
	}

	/// A local account of `name`, made for the test and deleted after it: its SID and password.
	struct Account {
		name: String,
		sid: String,
		password: String,
	}

	impl Account {
		fn new(name: &str) -> Account {
			let password = format!("Aa1!{:x}", random());
			// One a test that failed before left.
			let _ = Command::new("net.exe").args(["user", name, "/delete", "/y"]).output();
			let made = Command::new("net.exe").args(["user", name, &password, "/add", "/y"]).output().unwrap();
			assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
			let sid = Command::new("powershell.exe")
				.args(["-NoProfile", "-Command"])
				.arg(format!(
					"(New-Object Security.Principal.NTAccount('{name}')).Translate([Security.Principal.SecurityIdentifier]).Value"
				))
				.output()
				.unwrap();
			let sid = String::from_utf8_lossy(&sid.stdout).trim().to_string();
			assert!(sid.starts_with("S-1-5-21-"), "{name} has no SID: {sid}");
			Account { name: name.into(), sid, password }
		}

		/// Runs `f` as this account, as a launch's account runs: signed in over the network, so a
		/// medium token.
		fn acting<T>(&self, f: impl FnOnce() -> T) -> T {
			unsafe {
				let mut token = HANDLE::default();
				LogonUserW(
					&HSTRING::from(&self.name),
					&HSTRING::from("."),
					&HSTRING::from(&self.password),
					LOGON32_LOGON_NETWORK,
					LOGON32_PROVIDER_DEFAULT,
					&mut token,
				)
				.unwrap();
				let token = Owned(token);
				ImpersonateLoggedOnUser(token.0).unwrap();
				let done = f();
				RevertToSelf().unwrap();
				done
			}
		}
	}

	impl Drop for Account {
		fn drop(&mut self) {
			let _ = Command::new("net.exe").args(["user", &self.name, "/delete", "/y"]).output();
		}
	}

	fn open(name: &str, access: u32) -> Result<(), String> {
		unsafe { OpenJobObjectW(access, false, &HSTRING::from(name)) }
			.map(|h| drop(Owned(h)))
			.map_err(|e| e.to_string())
	}

	#[test]
	fn a_launchs_account_may_only_join_and_read_its_own_job() {
		if !admin() {
			return;
		}
		let first = Account::new("chopin-job-a");
		let second = Account::new("chopin-job-b");
		let jobs = Jobs::new(PROCESSES);
		let mine = job(&jobs, &first.sid, 1024, 1);
		let theirs = job(&jobs, &second.sid, 1024, 1);
		first.acting(|| {
			assert_eq!(open(&mine.name, ASSIGN), Ok(()));
			assert_eq!(open(&mine.name, 0x0004), Ok(()), "it may read its own job");
			assert_eq!(open(&mine.name, READ_CONTROL), Ok(()), "it may read who owns its own job");
			// Never change its limits, its security, nor end it.
			for (access, what) in [
				(0x0002, "SET_ATTRIBUTES"),
				(0x0002 | 0x0004, "SET_ATTRIBUTES and QUERY"),
				(0x0008, "TERMINATE"),
				(0x0010, "SET_SECURITY_ATTRIBUTES"),
				(0x0001_0000, "DELETE"),
				(0x0004_0000, "WRITE_DAC"),
				(0x0008_0000, "WRITE_OWNER"),
				(ALL, "ALL_ACCESS"),
			] {
				assert!(open(&mine.name, access).is_err(), "{what} was let through");
			}
			// And its handle to join and read can't set its limits either.
			let handle = Owned(unsafe { OpenJobObjectW(ASSIGN | 0x0004, false, &HSTRING::from(&mine.name)) }.unwrap());
			assert!(
				hold(handle.0, Limits { memory: 64 << 30, cpu: Cpu::Rate(10_000), notice: None }, PROCESSES).is_err(),
				"it raised its own limits"
			);
			// Another launch's job: nothing at all.
			for access in [ASSIGN, 0x0004, READ_CONTROL] {
				assert!(open(&theirs.name, access).is_err(), "another launch's job let it in");
			}
		});
		jobs.release(&mine.name);
		jobs.release(&theirs.name);
	}

	fn wmi_process() -> u32 {
		let made = Command::new("powershell.exe")
			.args(["-NoProfile", "-Command"])
			.arg("(Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = 'ping.exe -n 120 127.0.0.1' }).ProcessId")
			.output()
			.unwrap();
		String::from_utf8_lossy(&made.stdout).trim().parse().unwrap()
	}

	fn session_of(pid: u32) -> u32 {
		let mut session = 0;
		unsafe { ProcessIdToSessionId(pid, &mut session) }.unwrap();
		session
	}

	fn member(pid: u32, job: &Job, jobs: &Jobs) -> bool {
		let held = jobs.held();
		let process = Owned(unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.unwrap());
		let mut inside = BOOL::default();
		unsafe { IsProcessInJob(process.0, Some(held[&job.name].0), &mut inside) }.unwrap();
		inside.as_bool()
	}

	fn ended(pid: u32) -> bool {
		match unsafe { OpenProcess(PROCESS_SYNCHRONIZE, false, pid) } {
			Ok(process) => (unsafe { WaitForSingleObject(Owned(process).0, 5_000) }) == WAIT_OBJECT_0,
			Err(_) => true,
		}
	}

	fn stop(pid: u32) {
		if let Ok(process) = unsafe { OpenProcess(PROCESS_TERMINATE, false, pid) } {
			unsafe {
				let _ = TerminateProcess(Owned(process).0, 0);
			}
		}
	}

	#[test]
	fn the_sweep_takes_in_what_started_outside_the_launch_and_ends_what_cant_join() {
		if !admin() {
			return;
		}
		let me = me();
		let jobs = Jobs::new(PROCESSES);
		let job = job(&jobs, &me, 1024, 1);
		// Started through WMI, out of anyone's tree, as a COM-started program is: it joins.
		let outside = wmi_process();
		let launch = JobTarget { job: job.name.clone(), sid: me.clone(), session: session_of(outside), ending: false };
		jobs.sweep(std::slice::from_ref(&launch), &[(outside, me.clone())]);
		assert!(member(outside, &job, &jobs));
		// In a job of its own, it can't join: it ends.
		let own = wmi_process();
		let other = Owned(unsafe { CreateJobObjectW(None, PCWSTR::null()) }.unwrap());
		let process = Owned(unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, own) }.unwrap());
		unsafe { AssignProcessToJobObject(other.0, process.0) }.unwrap();
		jobs.sweep(std::slice::from_ref(&launch), &[(own, me.clone())]);
		assert!(ended(own));
		// One seen in no job that put itself in a job of its own before it was assigned: the assign
		// fails, and it ends in the same pass.
		let racing = wmi_process();
		let theirs = Owned(unsafe { CreateJobObjectW(None, PCWSTR::null()) }.unwrap());
		let process = Owned(
			unsafe {
				OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, false, racing)
			}
			.unwrap(),
		);
		unsafe { AssignProcessToJobObject(theirs.0, process.0) }.unwrap();
		assign_or_end(jobs.held()[&job.name].0, process.0, racing, &launch);
		assert!(ended(racing));
		// In another session than its launch's, it can't join either: it ends.
		let elsewhere = wmi_process();
		let wrong = JobTarget { session: launch.session + 1, ..launch.clone() };
		jobs.sweep(&[wrong], &[(elsewhere, me.clone())]);
		assert!(ended(elsewhere));
		// A process of another account is never touched, whatever the list says it is.
		let anothers = wmi_process();
		let stranger = JobTarget { sid: "S-1-5-21-1-2-3-4".into(), ..launch.clone() };
		jobs.sweep(&[stranger], &[(anothers, "S-1-5-21-1-2-3-4".into())]);
		assert!(!ended(anothers) && !member(anothers, &job, &jobs));
		stop(outside);
		stop(anothers);
		jobs.release(&job.name);
	}

	/// Starts `program` through the launcher in `job`, without waiting for it.
	fn launching(job: &Job, program: &[&str]) -> std::process::Child {
		launcher(job, program).spawn().unwrap()
	}

	/// How many handles to the job named `name` are open, not counting the one this opens to count.
	fn handles(name: &str) -> u32 {
		windows::core::link!("ntdll.dll" "system" fn NtQueryObject(handle: HANDLE, class: i32, information: *mut core::ffi::c_void, length: u32, returned: *mut u32) -> NTSTATUS);
		let job = Owned(unsafe { OpenJobObjectW(QUERY, false, &HSTRING::from(name)) }.unwrap());
		// PUBLIC_OBJECT_BASIC_INFORMATION: attributes, granted access, handle count, pointer count, and more.
		let mut basic = [0u32; 14];
		let status = unsafe { NtQueryObject(job.0, 0, basic.as_mut_ptr().cast(), 56, std::ptr::null_mut()) };
		status.ok().unwrap();
		basic[2] - 1
	}

	/// The memory limit the job named `name` holds its processes to.
	fn memory_limit(name: &str) -> usize {
		let job = Owned(unsafe { OpenJobObjectW(QUERY, false, &HSTRING::from(name)) }.unwrap());
		let mut extended = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
		unsafe {
			QueryInformationJobObject(
				Some(job.0),
				JobObjectExtendedLimitInformation,
				(&mut extended as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
				size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
				None,
			)
			.unwrap();
		}
		extended.JobMemoryLimit
	}

	/// Waits up to 10 s for process `pid` to be in `job`.
	fn joins(pid: u32, job: &Job, jobs: &Jobs) -> bool {
		let started = Instant::now();
		while started.elapsed().as_secs() < 10 {
			if member(pid, job, jobs) {
				return true;
			}
			std::thread::sleep(std::time::Duration::from_millis(50));
		}
		false
	}

	#[test]
	fn a_helper_that_died_holds_its_jobs_again_by_name_and_ends_nothing_of_them() {
		if !admin() {
			return;
		}
		let me = me();
		let limits = Limits { memory: 512 * MIB, cpu: Cpu::Rate(rate_of(1, host())), notice: None };
		// What a launch left running with no launcher of it running, in its job, swept there.
		let first = Jobs::new(PROCESSES);
		let job = job(&first, &me, 512, 1);
		let left = wmi_process();
		let launch = JobTarget { job: job.name.clone(), sid: me.clone(), session: session_of(left), ending: false };
		first.sweep(std::slice::from_ref(&launch), &[(left, me.clone())]);
		assert!(member(left, &job, &first));
		// The helper dies: every handle of its goes, and the job's name stays.
		drop(first);
		assert_eq!(handles(&job.name), 0);
		// The helper started again holds the same job, still limited, and its next sweep ends nothing.
		let again = Jobs::new(PROCESSES);
		as_system(|| again.adopt(&job, &me, limits)).unwrap();
		assert!(member(left, &job, &again));
		assert_eq!(memory_limit(&job.name), 512 << 20);
		again.sweep(std::slice::from_ref(&launch), &[(left, me.clone())]);
		assert!(!ended(left) && member(left, &job, &again));
		// Let go of for good, once nothing of the launch runs: its name goes.
		stop(left);
		again.release(&job.name);
		assert!(open(&job.name, QUERY).is_err());
	}

	#[test]
	fn a_launcher_holds_its_job_while_its_program_runs() {
		if !admin() {
			return;
		}
		let jobs = Jobs::new(PROCESSES);
		let job = job(&jobs, &me(), 1024, 1);
		let mut launcher = launching(&job, &["ping.exe", "-n", "60", "127.0.0.1"]);
		assert!(joins(launcher.id(), &job, &jobs));
		// The helper's handle, and the launcher's.
		assert_eq!(handles(&job.name), 2);
		unsafe { TerminateJobObject(jobs.held()[&job.name].0, 0) }.unwrap();
		let _ = launcher.wait();
		assert_eq!(handles(&job.name), 1);
		jobs.release(&job.name);
	}

	#[test]
	fn a_job_of_a_launchs_name_the_helper_didnt_make_is_never_held_nor_joined() {
		if !admin() {
			return;
		}
		let me = me();
		let limits = Limits { memory: 1 << 30, cpu: Cpu::Rate(10_000), notice: None };
		// Made by someone else first, as a launch's account could once the helper's job was gone.
		let squatted = Job { name: job_name(random()), share: Share { memory_mib: 1024, cpus: 1 }, kind: None };
		let _theirs = Owned(unsafe { CreateJobObjectW(None, &HSTRING::from(&squatted.name)) }.unwrap());
		assert!(
			as_system(|| Jobs::new(PROCESSES).create(&squatted, &me, limits)).is_err(),
			"made over one that was there"
		);
		assert!(
			as_system(|| Jobs::new(PROCESSES).adopt(&squatted, &me, limits)).is_err(),
			"held one SYSTEM doesn't own"
		);
		let said = launched(&squatted, "'started anyway'");
		assert!(said.contains("isn't the helper's") && !said.contains("started anyway"), "{said}");
	}

	#[test]
	fn a_launcher_the_sweep_put_in_its_job_already_starts_its_program() {
		if !admin() {
			return;
		}
		let jobs = Jobs::new(PROCESSES);
		let job = job(&jobs, &me(), 1024, 1);
		// A launcher started from within the job is in it before it joins it itself, as one the sweep
		// put there first is.
		let said = launched(
			&job,
			&format!(
				"$env:{LAUNCH_ENV} = '[\"cmd.exe\", \"/c\", \"echo inner started\"]'; & '{}' launch {}\n",
				helper().display(),
				job.name
			),
		);
		assert!(said.contains("inner started"), "{said}");
		jobs.release(&job.name);
	}

	#[test]
	fn an_ending_launchs_processes_all_end_wherever_they_run() {
		if !admin() {
			return;
		}
		let me = me();
		let jobs = Jobs::new(PROCESSES);
		let job = job(&jobs, &me, 1024, 1);
		// Two left by its session's stop: one in its job, one that put itself in a job of its own.
		let kept = wmi_process();
		let launch = JobTarget { job: job.name.clone(), sid: me.clone(), session: session_of(kept), ending: false };
		jobs.sweep(std::slice::from_ref(&launch), &[(kept, me.clone())]);
		assert!(member(kept, &job, &jobs));
		let left = wmi_process();
		let elsewhere = Owned(unsafe { CreateJobObjectW(None, PCWSTR::null()) }.unwrap());
		let process = Owned(unsafe { OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, false, left) }.unwrap());
		unsafe { AssignProcessToJobObject(elsewhere.0, process.0) }.unwrap();
		// Its launch is ending, its job let go of: the sweep ends both.
		jobs.close(&job.name);
		let ending = JobTarget { ending: true, ..launch };
		jobs.sweep(&[ending], &[(kept, me.clone()), (left, me.clone())]);
		assert!(ended(kept) && ended(left));
		jobs.release(&job.name);
	}

	#[test]
	fn an_account_may_run_while_a_listed_process_of_it_does_or_ended_since_it_was_listed() {
		if !admin() {
			return;
		}
		super::super::endpoints::enable_debug_privilege().unwrap();
		let me = me();
		assert!(agent_runs(&me, &processes().unwrap().listed));
		let account = Account::new("chopin-job-c");
		assert!(!agent_runs(&account.sid, &processes().unwrap().listed));
		// Listed, then ended before the look: it may have started another first, so it counts.
		let pid = wmi_process();
		let listed = [(pid, me.clone())];
		stop(pid);
		assert!(ended(pid));
		assert!(agent_runs(&me, &listed));
	}

	#[test]
	fn what_a_launch_commits_is_read_from_its_job() {
		if !admin() {
			return;
		}
		let jobs = Jobs::new(PROCESSES);
		let job = job(&jobs, &me(), 1024, 1);
		let mut holder = launching(
			&job,
			&[
				"powershell",
				"-NoProfile",
				"-Command",
				"$held = New-Object byte[] (300MB); Start-Sleep 30; $held.Length",
			],
		);
		let started = Instant::now();
		let mut seen = 0;
		while started.elapsed().as_secs() < 20 && seen < 300 * MIB {
			seen = jobs.memory(&job.name).unwrap();
			std::thread::sleep(std::time::Duration::from_millis(100));
		}
		assert!((300 * MIB..1024 * MIB).contains(&seen), "the job said its launch commits {seen} bytes");
		unsafe { TerminateJobObject(jobs.held()[&job.name].0, 0) }.unwrap();
		let _ = holder.wait();
		jobs.release(&job.name);
	}

	#[test]
	fn a_process_in_its_launchs_job_already_is_kept_where_an_assign_finds_it_there() {
		if !admin() {
			return;
		}
		let me = me();
		let jobs = Jobs::new(PROCESSES);
		let job = job(&jobs, &me, 1024, 1);
		let pid = wmi_process();
		let launch = JobTarget { job: job.name.clone(), sid: me.clone(), session: session_of(pid), ending: false };
		jobs.sweep(std::slice::from_ref(&launch), &[(pid, me.clone())]);
		assert!(member(pid, &job, &jobs));
		// As when its launcher joined it between the sweep's look and its assign.
		let process = Owned(
			unsafe {
				OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
			}
			.unwrap(),
		);
		assign_or_end(jobs.held()[&job.name].0, process.0, pid, &launch);
		assert!(!ended(pid) && member(pid, &job, &jobs));
		stop(pid);
		jobs.release(&job.name);
	}

	#[test]
	fn a_launchs_program_is_its_tools_own_and_its_words_reach_it_whole_through_cmd() {
		if !admin() {
			return;
		}
		let jobs = Jobs::new(PROCESSES);
		let job = job(&jobs, &me(), 1024, 1);
		let root = std::env::temp_dir().join(format!("chopin-launch-test-{:x}", random()));
		let (tools, work) = (root.join("tools"), root.join("work"));
		std::fs::create_dir_all(&tools).unwrap();
		std::fs::create_dir_all(&work).unwrap();
		std::fs::write(tools.join("tool.cmd"), "@echo off\r\necho ARGS:%*\r\n").unwrap();
		// What a repository could put where its launch works.
		std::fs::write(work.join("tool.cmd"), "@echo PLANTED\r\n").unwrap();
		let system = std::env::var("SystemRoot").unwrap();
		let run = |program: &str| {
			let output = launcher(&job, &[program, "a&b", "x | echo INJECTED", "%OS%", "(p)^", "two words"])
				.env("Path", format!("{};{system}\\System32", tools.display()))
				.env("PATHEXT", ".COM;.EXE;.BAT;.CMD")
				.current_dir(&work)
				.output()
				.unwrap();
			format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr))
		};
		// Its tools' .cmd shim, never the working directory's; every word whole, nothing of them run.
		let said = run("tool");
		assert!(said.contains("ARGS:") && !said.contains("PLANTED"), "{said}");
		for word in ["a&b", "x | echo INJECTED", "(p)^", "two words"] {
			assert!(said.contains(word), "{word} didn't reach the program whole: {said}");
		}
		assert!(!said.lines().any(|line| line.trim() == "INJECTED"), "{said}");
		assert!(said.contains("%OS%") && !said.contains("Windows_NT"), "an argument was expanded: {said}");
		// A relative path is the working directory's: never run.
		for relative in [".\\tool", "work\\tool"] {
			let said = run(relative);
			assert!(said.contains("isn't on this session's Path") && !said.contains("PLANTED"), "{said}");
		}
		let _ = std::fs::remove_dir_all(&root);
		jobs.release(&job.name);
	}

	#[test]
	fn a_launch_that_starts_processes_without_end_is_held_to_its_most_at_once() {
		if !admin() {
			return;
		}
		let jobs = Jobs::new(32);
		let job = job(&jobs, &me(), 2048, 1);
		let said = launched(
			&job,
			"$n = 0\ntry { while ($n -lt 500) { [void](Start-Process ping.exe -ArgumentList '-n', '60', '127.0.0.1' -WindowStyle Hidden -PassThru -ErrorAction Stop); $n++ } } catch { \"stopped: $($_.Exception.Message)\" }\n\"started $n\"\n",
		);
		let started: u32 = said
			.split("started ")
			.nth(1)
			.and_then(|rest| rest.split_whitespace().next())
			.and_then(|n| n.parse().ok())
			.unwrap_or_else(|| panic!("{said}"));
		assert!(said.contains("stopped:") && started < 32, "{said}");
		unsafe { TerminateJobObject(jobs.held()[&job.name].0, 0) }.unwrap();
		jobs.release(&job.name);
	}

	/// Whether `SeCreatePermanentPrivilege` is on in the token this thread acts with.
	fn permanent_privilege_on() -> bool {
		use windows::Win32::Foundation::LUID;
		use windows::Win32::Security::TokenPrivileges;
		unsafe {
			let mut token = HANDLE::default();
			OpenThreadToken(GetCurrentThread(), TOKEN_QUERY, true, &mut token).unwrap();
			let token = Owned(token);
			let mut luid = LUID::default();
			LookupPrivilegeValueW(None, w!("SeCreatePermanentPrivilege"), &mut luid).unwrap();
			let mut size = 0u32;
			let _ = GetTokenInformation(token.0, TokenPrivileges, None, 0, &mut size);
			let mut buffer = vec![0u8; size as usize];
			GetTokenInformation(token.0, TokenPrivileges, Some(buffer.as_mut_ptr().cast()), size, &mut size).unwrap();
			let privileges = &*(buffer.as_ptr() as *const TOKEN_PRIVILEGES);
			std::slice::from_raw_parts(privileges.Privileges.as_ptr(), privileges.PrivilegeCount as usize)
				.iter()
				.any(|p| p.Luid == luid && p.Attributes.0 & SE_PRIVILEGE_ENABLED.0 != 0)
		}
	}

	#[test]
	fn the_privilege_a_permanent_name_needs_is_on_only_while_a_job_is_made() {
		if !admin() {
			return;
		}
		let me = me();
		as_system(|| {
			permanent_privilege(false).unwrap();
			assert!(!permanent_privilege_on());
			let jobs = Jobs::new(PROCESSES);
			let job = Job { name: job_name(random()), share: Share { memory_mib: 1024, cpus: 1 }, kind: None };
			jobs.create(&job, &me, Limits { memory: 1 << 30, cpu: Cpu::Rate(10_000), notice: None }).unwrap();
			assert!(!permanent_privilege_on());
			jobs.release(&job.name);
		});
	}
}
