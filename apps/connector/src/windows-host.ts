import { dlopen, FFIType, ptr } from "bun:ffi";

/** `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`: closing the job's last handle ends every process in it. */
const KILL_ON_JOB_CLOSE = 0x2000;
/** `JOB_OBJECT_LIMIT_JOB_MEMORY`: the job's processes together commit no more than its limit. */
const JOB_MEMORY = 0x200;
/** `JOB_OBJECT_CPU_RATE_CONTROL_ENABLE | JOB_OBJECT_CPU_RATE_CONTROL_HARD_CAP`. */
const CPU_HARD_CAP = 0x1 | 0x4;
/**
 * `JobObjectBasicAccountingInformation`, `JobObjectExtendedLimitInformation` and
 * `JobObjectCpuRateControlInformation`.
 */
const ACCOUNTING = 1;
const EXTENDED_LIMITS = 9;
const CPU_RATE = 15;
/** `JobObjectMemoryUsageInformation`: the memory a job's processes have committed, and its peak. */
const MEMORY_USAGE = 28;
/** `PROCESS_SET_QUOTA | PROCESS_TERMINATE`, what assigning a process to a job takes. */
const ASSIGN = 0x0100 | 0x0001;

let kernel32: Kernel32 | undefined;

type Kernel32 = ReturnType<typeof open>;

function open() {
	return dlopen("kernel32.dll", {
		CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
		SetInformationJobObject: {
			args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32],
			returns: FFIType.i32,
		},
		QueryInformationJobObject: {
			args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32, FFIType.ptr],
			returns: FFIType.i32,
		},
		OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
		AssignProcessToJobObject: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		TerminateJobObject: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
		CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
		CreateFileW: {
			args: [
				FFIType.ptr,
				FFIType.u32,
				FFIType.u32,
				FFIType.ptr,
				FFIType.u32,
				FFIType.u32,
				FFIType.ptr,
			],
			returns: FFIType.ptr,
		},
		DeviceIoControl: {
			args: [
				FFIType.ptr,
				FFIType.u32,
				FFIType.ptr,
				FFIType.u32,
				FFIType.ptr,
				FFIType.u32,
				FFIType.ptr,
				FFIType.ptr,
			],
			returns: FFIType.i32,
		},
		SetFilePointerEx: {
			args: [FFIType.ptr, FFIType.i64, FFIType.ptr, FFIType.u32],
			returns: FFIType.i32,
		},
		SetEndOfFile: { args: [FFIType.ptr], returns: FFIType.i32 },
		GetFileAttributesW: { args: [FFIType.ptr], returns: FFIType.u32 },
		SetFileAttributesW: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
	}).symbols;
}

function api() {
	return kernel32 ??= open();
}

/** A path as Windows' wide-character calls take it: UTF-16, ending in a NUL. */
function wide(path: string) {
	return Buffer.from(`${path}\0`, "utf16le");
}

/** Whether `CreateFileW` answered a handle: never null, nor `INVALID_HANDLE_VALUE` (all bits set). */
function valid(handle: unknown) {
	return !!handle && Number(handle) < Number.MAX_SAFE_INTEGER;
}

/**
 * Makes `path` a sparse file of `bytes`, which takes on disk only what is written to it. A file a
 * guest grows over an NTFS share isn't sparse: NTFS writes zeros up to each write, so a disk made
 * that way took its whole size and minutes. Throws, saying which call failed.
 */
export function sparseFile(path: string, bytes: number) {
	let calls = api();
	// GENERIC_WRITE, no sharing, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL.
	let file = calls.CreateFileW(ptr(wide(path)), 0x40000000, 0, null, 2, 0x80, null);
	if (!valid(file)) throw new Error(`Couldn't create ${path}.`);
	try {
		let returned = new Uint32Array(1);
		// FSCTL_SET_SPARSE.
		if (!calls.DeviceIoControl(file, 0x000900c4, null, 0, null, 0, ptr(returned), null)) {
			throw new Error(`Couldn't make ${path} sparse.`);
		}
		// FILE_BEGIN.
		if (!calls.SetFilePointerEx(file, BigInt(bytes), null, 0) || !calls.SetEndOfFile(file)) {
			throw new Error(`Couldn't size ${path}.`);
		}
	} finally {
		calls.CloseHandle(file);
	}
}

/**
 * Clears the Hidden attribute of `path`, which Git for Windows sets on a clone's `.git`: a guest
 * can't read a hidden entry inside a share, and NVX won't share a checkout and its `.git` apart.
 * The attribute is only how Explorer shows the folder; nothing in it changes. False where the path
 * isn't there or keeps the attribute.
 */
export function unhide(path: string): boolean {
	if (process.platform !== "win32") return true;
	let calls = api();
	let name = wide(path);
	let attributes = calls.GetFileAttributesW(ptr(name));
	// INVALID_FILE_ATTRIBUTES.
	if (attributes === 0xffffffff) return false;
	// FILE_ATTRIBUTE_HIDDEN.
	if (!(attributes & 0x2)) return true;
	return !!calls.SetFileAttributesW(ptr(name), attributes & ~0x2);
}

/** A Windows job object holding one launch's `nvx.exe` and the OpenVMM it starts. */
export type KillJob = {
	/** Ends every process in the job at once. */
	kill(): void;
	/** How many of its processes are still running: a VM that outlives its kill is wedged. */
	active(): number;
	/** Lets go of the job; closing it ends whatever is still in it. */
	close(): void;
};

/**
 * Puts process `pid`, just started, in a job that ends it and every process it starts when the job
 * is killed or closed, so stopping a launch never leaves its OpenVMM running, as killing `nvx.exe`
 * alone does. A process `pid` starts before it joins is not in the job; `nvx` starts OpenVMM only
 * after it has read and checked its arguments and artifacts, later than this. Undefined where the
 * job can't be made, or off Windows.
 */
export function killJob(pid: number): KillJob | undefined {
	if (process.platform !== "win32") return undefined;
	let calls: ReturnType<typeof open>;
	try {
		calls = api();
	} catch {
		return undefined;
	}
	let job = calls.CreateJobObjectW(null, null);
	if (!job) return undefined;
	// JOBOBJECT_EXTENDED_LIMIT_INFORMATION on x64 is 144 bytes; LimitFlags is at offset 16.
	let limits = new Uint8Array(144);
	new DataView(limits.buffer).setUint32(16, KILL_ON_JOB_CLOSE, true);
	let child = calls.OpenProcess(ASSIGN, 0, pid);
	if (
		!child
		|| !calls.SetInformationJobObject(job, EXTENDED_LIMITS, ptr(limits), limits.length)
		|| !calls.AssignProcessToJobObject(job, child)
	) {
		if (child) calls.CloseHandle(child);
		calls.CloseHandle(job);
		return undefined;
	}
	calls.CloseHandle(child);
	let open_ = true;
	return {
		kill() {
			if (open_) calls.TerminateJobObject(job, 1);
		},
		active() {
			if (!open_) return 0;
			// JOBOBJECT_BASIC_ACCOUNTING_INFORMATION is 48 bytes; ActiveProcesses is at offset 40.
			let accounting = new Uint8Array(48);
			if (!calls.QueryInformationJobObject(job, ACCOUNTING, ptr(accounting), 48, null)) return 0;
			return new DataView(accounting.buffer).getUint32(40, true);
		},
		close() {
			if (!open_) return;
			open_ = false;
			calls.CloseHandle(job);
		},
	};
}

/** What the pool's job calls of kernel32: the library's own unless said. */
export type JobCalls = Pick<
	Kernel32,
	| "CreateJobObjectW"
	| "SetInformationJobObject"
	| "QueryInformationJobObject"
	| "OpenProcess"
	| "AssignProcessToJobObject"
	| "CloseHandle"
>;

/**
 * `JOBOBJECT_EXTENDED_LIMIT_INFORMATION`, 144 bytes on x64, holding a job's processes to `bytes` of
 * committed memory together: `JOB_OBJECT_LIMIT_JOB_MEMORY` in LimitFlags, at offset 16, and the
 * limit in JobMemoryLimit, at 120.
 */
export function jobMemoryLimit(bytes: number) {
	let limits = new Uint8Array(144);
	let view = new DataView(limits.buffer);
	view.setUint32(16, JOB_MEMORY, true);
	view.setBigUint64(120, BigInt(Math.floor(bytes)), true);
	return limits;
}

/**
 * `JOBOBJECT_CPU_RATE_CONTROL_INFORMATION`, 8 bytes: a hard cap of `rate` cycles in every 10,000 of
 * all the processors' (ControlFlags at 0, CpuRate at 4), or rate control off.
 */
export function jobCpuRate(rate?: number) {
	let control = new Uint8Array(8);
	let view = new DataView(control.buffer);
	if (rate !== undefined) {
		view.setUint32(0, CPU_HARD_CAP, true);
		view.setUint32(4, rate, true);
	}
	return control;
}

/** The job every agent's microVM runs in, which holds them to the machine's limits together. */
export type PoolJob = {
	/** Holds the job to `memoryBytes`, and to `cpuRate` cycles in 10,000 where given. */
	limit(memoryBytes: number, cpuRate?: number): boolean;
	/**
	 * Puts process `pid`, just started, in the job, before its own job (`killJob`), which is then
	 * nested in this one.
	 */
	adopt(pid: number): boolean;
	/** The memory its processes have committed now, in bytes; undefined where it can't be read. */
	used(): number | undefined;
};

/**
 * A job for the pool of agents' microVMs. It ends nothing when it closes: each launch's own job
 * does. Undefined where it can't be made, or off Windows.
 */
export function poolJob(given?: JobCalls): PoolJob | undefined {
	let calls = given;
	if (!calls) {
		if (process.platform !== "win32") return undefined;
		try {
			calls = api();
		} catch {
			return undefined;
		}
	}
	let job = calls.CreateJobObjectW(null, null);
	if (!job) return undefined;
	let rated = false;
	return {
		limit(memoryBytes, cpuRate) {
			let memory = jobMemoryLimit(memoryBytes);
			if (!calls.SetInformationJobObject(job, EXTENDED_LIMITS, ptr(memory), memory.length)) {
				return false;
			}
			// Rate control is never turned on only to be turned off.
			if (cpuRate === undefined && !rated) return true;
			let rate = jobCpuRate(cpuRate);
			if (!calls.SetInformationJobObject(job, CPU_RATE, ptr(rate), rate.length)) return false;
			rated = cpuRate !== undefined;
			return true;
		},
		adopt(pid) {
			let child = calls.OpenProcess(ASSIGN, 0, pid);
			if (!child) return false;
			let done = !!calls.AssignProcessToJobObject(job, child);
			calls.CloseHandle(child);
			return done;
		},
		used() {
			// JOBOBJECT_MEMORY_USAGE_INFORMATION: JobMemory, then PeakJobMemoryUsed.
			let usage = new Uint8Array(16);
			if (!calls.QueryInformationJobObject(job, MEMORY_USAGE, ptr(usage), usage.length, null)) {
				return undefined;
			}
			return Number(new DataView(usage.buffer).getBigUint64(0, true));
		},
	};
}
