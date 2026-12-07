//! Chopin's standby purge: asks Windows to move a guest's standby list, its file cache, to the free
//! list, so the memory a host is about to save holds that much less cache. It is meant to run in the
//! guest as SYSTEM just before the save; nothing in this repository runs it.
//!
//! It does nothing while the standby list holds less than 1.5 GiB. Otherwise it purges the list, then
//! waits 100 ms and reads the lists, again and again, until free and zeroed memory stops rising. It
//! starts no new round once 5 s have passed since it started, so the last reading can end a little
//! later; the purge call itself has no time limit. Run with no arguments, it prints one JSON line,
//! with "error" set when something went wrong, and exits 0 when it purged or had nothing to do, and 1
//! when it failed: Windows refused the purge, didn't grant SeProfileSingleProcessPrivilege, or a
//! reading of the lists failed. It takes no arguments, and refuses any with exit 2 and a line on
//! standard error before doing anything, printing no JSON line. The host should log the exit code and
//! what was printed, and save the guest's memory whatever the code is, so a purge never stops a save.
//!
//! Usage: chopin-standby-purge

#![cfg_attr(not(windows), allow(dead_code))]

mod settle;

#[cfg(windows)]
mod windows {
	use crate::settle::Lists;

	#[link(name = "ntdll")]
	extern "system" {
		fn NtQuerySystemInformation(class: u32, info: *mut core::ffi::c_void, len: u32, returned: *mut u32) -> i32;
		fn NtSetSystemInformation(class: u32, info: *mut core::ffi::c_void, len: u32) -> i32;
		fn RtlAdjustPrivilege(privilege: u32, enable: u8, current_thread: u8, was_enabled: *mut u8) -> i32;
	}

	/// SystemMemoryListInformation: the memory lists' page counts to query, and the list command to set.
	const MEMORY_LIST_INFORMATION: u32 = 80;
	/// MemoryPurgeStandbyList.
	const PURGE_STANDBY_LIST: u32 = 4;
	/// SeProfileSingleProcessPrivilege, which reading and purging the lists need.
	const PROFILE_SINGLE_PROCESS: u32 = 13;
	const PAGE: u64 = 4096;

	/// SYSTEM_MEMORY_LIST_INFORMATION.
	#[repr(C)]
	#[derive(Default)]
	struct MemoryLists {
		zero: usize,
		free: usize,
		modified: usize,
		modified_no_write: usize,
		bad: usize,
		standby_by_priority: [usize; 8],
		repurposed_by_priority: [usize; 8],
		modified_page_file: usize,
	}

	/// Turns on SeProfileSingleProcessPrivilege, which SYSTEM holds.
	pub fn enable_privilege() -> Result<(), String> {
		let mut was = 0u8;
		match unsafe { RtlAdjustPrivilege(PROFILE_SINGLE_PROCESS, 1, 0, &mut was) } {
			0 => Ok(()),
			status => {
				Err(format!("Windows didn't grant SeProfileSingleProcessPrivilege (0x{status:08x}): run it as SYSTEM."))
			}
		}
	}

	/// How the memory lists stand now.
	pub fn lists() -> Result<Lists, String> {
		let mut info = MemoryLists::default();
		let mut returned = 0u32;
		let status = unsafe {
			NtQuerySystemInformation(
				MEMORY_LIST_INFORMATION,
				&mut info as *mut _ as *mut _,
				std::mem::size_of::<MemoryLists>() as u32,
				&mut returned,
			)
		};
		if status != 0 {
			return Err(format!("Windows didn't say how much memory is on its lists (0x{status:08x})."));
		}
		Ok(Lists {
			standby: info.standby_by_priority.iter().map(|&pages| pages as u64).sum::<u64>() * PAGE,
			free: (info.zero as u64 + info.free as u64) * PAGE,
		})
	}

	/// Moves every page of the standby list to the free list.
	pub fn purge() -> Result<(), String> {
		let mut command = PURGE_STANDBY_LIST;
		match unsafe { NtSetSystemInformation(MEMORY_LIST_INFORMATION, &mut command as *mut _ as *mut _, 4) } {
			0 => Ok(()),
			status => Err(format!("Windows refused to purge the standby list (0x{status:08x}).")),
		}
	}
}

#[cfg(windows)]
fn main() {
	use settle::{needed, report, Lists, Settle};
	use std::time::{Duration, Instant};

	refuse_arguments();
	let started = Instant::now();
	let none = Lists { standby: 0, free: 0 };
	let before = match windows::enable_privilege().and_then(|()| windows::lists()) {
		Ok(lists) => lists,
		Err(error) => {
			println!("{}", report(false, none, none, started.elapsed().as_millis(), Some(&error)));
			std::process::exit(1);
		}
	};
	if !needed(before) {
		println!("{}", report(false, before, before, started.elapsed().as_millis(), None));
		return;
	}
	if let Err(error) = windows::purge() {
		println!("{}", report(false, before, before, started.elapsed().as_millis(), Some(&error)));
		std::process::exit(1);
	}
	let deadline = started + Duration::from_secs(5);
	let mut settle = Settle::new(before.free);
	let mut after = before;
	while Instant::now() < deadline {
		std::thread::sleep(Duration::from_millis(100));
		match windows::lists() {
			Ok(lists) => after = lists,
			Err(error) => {
				println!("{}", report(true, before, after, started.elapsed().as_millis(), Some(&error)));
				std::process::exit(1);
			}
		}
		if settle.poll(after.free) {
			break;
		}
	}
	println!("{}", report(true, before, after, started.elapsed().as_millis(), None));
}

#[cfg(not(windows))]
fn main() {
	refuse_arguments();
	eprintln!("chopin-standby-purge runs on Windows only.");
	std::process::exit(1);
}

/// Ends the program with exit 2 when it was given any argument: it takes none, so one means it was
/// called wrongly.
fn refuse_arguments() {
	if std::env::args_os().len() > 1 {
		eprintln!("chopin-standby-purge takes no arguments: run it with none, as SYSTEM.");
		std::process::exit(2);
	}
}
