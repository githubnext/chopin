//! How a launch is held to its share of the machine: one Windows job object per launch, which every
//! process of the launch's account in its session joins (the launcher as it starts, the sweep for any
//! started otherwise), and limits that keep each launch to its own share and all of one Chopin's
//! launches together to the machine's limits.
//!
//! A job holds processes of one Windows session only, the first one assigned fixing which, and every
//! launch has a session of its own, so no job can hold a whole pool: the pool's limits are kept by
//! the launches' own limits, which together never pass them. These are the decisions, as pure
//! functions; `crate::windows::jobs` carries them out.

/// What a job's CPU rate counts in: hundredths of a percent of every processor of the machine.
pub const FULL_RATE: u32 = 10_000;

/// A launch's share of the machine, as the connector let it in: its memory, and its processors.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Share {
	pub memory_mib: u32,
	pub cpus: u32,
}

/// A launch's job: its name, which the launcher opens it by, and the share it holds the launch to.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Job {
	pub name: String,
	pub share: Share,
}

/// One Chopin's limits for its launches together: its memory, and its processors, where its owner
/// gave fewer than the machine has (as Linux sets `cpu.max` then only).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Pool {
	pub memory_mib: u32,
	pub cpus: Option<u32>,
}

/// The limits a job holds its launch to now: the memory it may commit, in bytes, and its CPU rate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
	pub memory: u64,
	pub rate: u32,
}

pub const MIB: u64 = 1024 * 1024;

/// A job's name: `Global\chopin-launch-` and 32 lowercase hex digits, random, so no one can make a
/// job of that name before the helper does.
pub fn job_name(random: u128) -> String {
	format!("Global\\chopin-launch-{random:032x}")
}

/// Whether `name` is one `job_name` makes.
pub fn is_job_name(name: &str) -> bool {
	name.strip_prefix("Global\\chopin-launch-")
		.is_some_and(|hex| hex.len() == 32 && hex.bytes().all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c)))
}

/// A share of `cpus` processors of a machine of `host`, as a job's CPU rate: never none, never more
/// than the whole machine.
pub fn rate_of(cpus: u32, host: u32) -> u32 {
	let host = host.max(1);
	((u64::from(cpus) * u64::from(FULL_RATE)) / u64::from(host)).clamp(1, u64::from(FULL_RATE)) as u32
}

/// The memory each of a pool's launches may commit, in bytes: at most its share, and together at
/// most `cap`, or, where they already use more, no more than they use. Each is given what it uses,
/// and the pool's room left over is shared out evenly, none given more than its share lets it grow
/// (water-filling): what one can't take goes to the others. `members` is each launch's share and use,
/// in bytes.
pub fn memory_limits(cap: u64, members: &[(u64, u64)]) -> Vec<u64> {
	let used: u64 = members.iter().map(|(_, used)| *used).sum();
	let mut free = cap.saturating_sub(used);
	let mut given = vec![0u64; members.len()];
	// Each launch's room to grow within its share, smallest first.
	let mut order: Vec<usize> = (0..members.len()).collect();
	let room = |i: usize| members[i].0.saturating_sub(members[i].1);
	order.sort_by_key(|&i| room(i));
	let mut left = order.len() as u64;
	for i in order {
		let even = free / left;
		let take = room(i).min(even);
		given[i] = take;
		free -= take;
		left -= 1;
	}
	members.iter().zip(given).map(|((share, used), more)| (*share).min(used + more)).collect()
}

/// Each of a pool's launches' CPU rate: its share, or, where the shares together pass the pool's
/// processors, each scaled down alike so they don't. A pool of the whole machine scales nothing:
/// the machine holds them to it.
pub fn cpu_rates(host: u32, pool: Option<u32>, shares: &[u32]) -> Vec<u32> {
	let wanted: Vec<u32> = shares.iter().map(|&cpus| rate_of(cpus, host)).collect();
	let Some(cpus) = pool.filter(|&cpus| cpus < host) else { return wanted };
	let cap = u64::from(rate_of(cpus, host));
	let total: u64 = wanted.iter().map(|&rate| u64::from(rate)).sum();
	if total <= cap {
		return wanted;
	}
	wanted.iter().map(|&rate| ((u64::from(rate) * cap) / total).max(1) as u32).collect()
}

/// What to set each job's limits to first, while they change from `old` to `new` one job at a time:
/// the lower of the two, memory and CPU each. Set all of these, then `new`, and the jobs' limits
/// together never pass both what they were and what they will be.
pub fn lowered(old: &[Limits], new: &[Limits]) -> Vec<Limits> {
	old.iter()
		.zip(new)
		.map(|(old, new)| Limits { memory: old.memory.min(new.memory), rate: old.rate.min(new.rate) })
		.collect()
}

/// What the sweep does with a process of a launch's account it found.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sweep {
	/// In its job already.
	Keep,
	/// In no job, in the launch's session: it joins the job.
	Assign,
	/// It can't join: in another session (a job holds one session only), or in a job of another
	/// hierarchy (one it made, or a scheduled task's). It would run outside its launch's share, so it
	/// ends.
	End,
}

/// What the sweep does with a process, from where it is: its session, the launch's, and whether it
/// is in the launch's job, or in a job at all; and whether its launch is ending, whose processes all
/// end, in its job or not (a stop can leave some, which could start more outside any job).
pub fn sweep(session: u32, launch_session: u32, in_launch_job: bool, in_a_job: bool, ending: bool) -> Sweep {
	if ending {
		Sweep::End
	} else if in_launch_job {
		Sweep::Keep
	} else if session != launch_session || in_a_job {
		Sweep::End
	} else {
		Sweep::Assign
	}
}

/// The environment variable a launch's program is given to the launcher in, as a JSON array of its
/// words: never on the launcher's own command line, which the session's runner may hand to cmd.exe,
/// whose quoting would change it. The launcher takes it out of the program's environment.
pub const LAUNCH_ENV: &str = "CHOPIN_LAUNCH";

/// A launch's program and its arguments, from `LAUNCH_ENV`'s value; `None` if it isn't a JSON array
/// of strings, the first not empty.
pub fn launch_words(value: &str) -> Option<Vec<String>> {
	let words: Vec<String> = serde_json::from_str(value).ok()?;
	words.first().is_some_and(|program| !program.is_empty()).then_some(words)
}

/// The line the launcher writes last on its stderr when its program exited with `code` and that code
/// doesn't fit a byte, as a crash's NTSTATUS doesn't: `chopin-session-helper: exit <DWORD>`. The
/// connector runs on Bun, which keeps only an exit code's low byte, and reads the rest from this
/// line (apps/connector/src/windows-exit.ts); a code that fits a byte, which Bun keeps whole, has none.
pub fn exit_marker(code: i32) -> Option<String> {
	let whole = code as u32;
	(whole > 255).then(|| format!("chopin-session-helper: exit {whole}"))
}

/// The extensions of the programs Windows starts: what `PATHEXT` may add, whatever else it names.
pub const RUNNABLE: [&str; 4] = [".COM", ".EXE", ".BAT", ".CMD"];

/// Whether `path` is absolute: from a drive's root (`C:\\`) or a share (`\\\\server\\share`), never
/// from the working directory or a drive's.
fn absolute(path: &str) -> bool {
	let bytes = path.as_bytes();
	path.starts_with("\\\\")
		|| (bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && matches!(bytes[2], b'\\' | b'/'))
}

/// Whether `name` ends in one of `RUNNABLE`'s extensions.
fn runnable(name: &str) -> bool {
	RUNNABLE.iter().any(|ext| name.len() > ext.len() && name[name.len() - ext.len()..].eq_ignore_ascii_case(ext))
}

/// Where `program` is, as a launch's session finds it: an absolute path as it is; a name on `path`
/// (the session's `Path`), in its folders in order; as it is where it ends in a runnable extension,
/// else with each of `pathext`'s runnable ones (`RUNNABLE`), as cmd.exe finds an npm `.cmd` shim.
/// Never in the working directory, which a repository fills: a relative path, and a folder of `path`
/// that isn't absolute, are passed over. `exists` says whether a file is there.
pub fn resolve(program: &str, path: &str, pathext: &str, exists: impl Fn(&str) -> bool) -> Option<String> {
	let mut extensions: Vec<&str> = if runnable(program) { vec![""] } else { Vec::new() };
	extensions
		.extend(pathext.split(';').map(str::trim).filter(|ext| RUNNABLE.iter().any(|r| r.eq_ignore_ascii_case(ext))));
	let candidates = |base: String| extensions.iter().map(move |ext| format!("{base}{ext}"));
	if program.contains(['\\', '/', ':']) {
		if !absolute(program) {
			return None;
		}
		return candidates(program.to_string()).find(|candidate| exists(candidate));
	}
	path.split(';')
		.map(|folder| folder.trim().trim_matches('"'))
		.filter(|folder| absolute(folder))
		.flat_map(|folder| candidates(format!("{}\\{program}", folder.trim_end_matches(['\\', '/']))))
		.find(|candidate| exists(candidate))
}

#[cfg(test)]
mod tests {
	use super::*;

	const GIB: u64 = 1024 * MIB;

	#[test]
	fn a_pools_room_is_shared_out_evenly_and_never_past_a_launchs_share() {
		// One launch alone: its share, or the pool where that is less.
		assert_eq!(memory_limits(58 * GIB, &[(16 * GIB, GIB)]), [16 * GIB]);
		assert_eq!(memory_limits(8 * GIB, &[(16 * GIB, GIB)]), [8 * GIB]);
		// Launches in a pool of 20 GiB: each keeps what it uses, and the 11 GiB left goes evenly, but
		// the one of 3 GiB can only grow by 2, and the others share what it couldn't take.
		let limits = memory_limits(20 * GIB, &[(16 * GIB, 2 * GIB), (3 * GIB, GIB), (16 * GIB, 6 * GIB)]);
		assert_eq!(limits, [2 * GIB + 9 * GIB / 2, 3 * GIB, 6 * GIB + 9 * GIB / 2]);
		assert_eq!(limits.iter().sum::<u64>(), 20 * GIB);
		// Using more than the pool already (its limit was lowered): none may grow.
		assert_eq!(memory_limits(4 * GIB, &[(16 * GIB, 3 * GIB), (16 * GIB, 2 * GIB)]), [3 * GIB, 2 * GIB]);
		// A launch using more than its share is held to its share.
		assert_eq!(memory_limits(64 * GIB, &[(2 * GIB, 3 * GIB)]), [2 * GIB]);
		assert_eq!(memory_limits(GIB, &[]), Vec::<u64>::new());
	}

	#[test]
	fn the_limits_together_never_pass_the_pool_while_its_launches_use_no_more() {
		// Every mix of a few shares and uses, in GiB.
		let values = [0u64, 1, 2, 5, 8, 16];
		for cap in [1u64, 4, 12, 30] {
			for &a in &values {
				for &b in &values {
					for &c in &values {
						let members = [(16 * GIB, a * GIB), (4 * GIB, b * GIB), (8 * GIB, c * GIB)];
						let limits = memory_limits(cap * GIB, &members);
						let used: u64 = members.iter().map(|m| m.1).sum();
						assert!(limits.iter().sum::<u64>() <= (cap * GIB).max(used), "{cap} {members:?} {limits:?}");
						for (limit, (share, used)) in limits.iter().zip(members) {
							assert!(*limit <= share);
							assert!(*limit >= used.min(share), "a launch is never held below what it uses");
						}
					}
				}
			}
		}
	}

	#[test]
	fn cpu_shares_are_rates_of_the_machine_scaled_to_the_pool_only_where_it_is_less() {
		assert_eq!(rate_of(2, 16), 1250);
		assert_eq!(rate_of(8, 16), 5000);
		assert_eq!(rate_of(32, 16), FULL_RATE);
		assert_eq!(rate_of(1, 20_000), 1);
		// The whole machine's pool: each its own share, whatever they add up to.
		assert_eq!(cpu_rates(16, None, &[8, 8, 8]), [5000, 5000, 5000]);
		assert_eq!(cpu_rates(16, Some(16), &[8, 8, 8]), [5000, 5000, 5000]);
		// A pool of 8 of 16: shares of 2 and 4 fit; three of 8 are scaled to a third of it each.
		assert_eq!(cpu_rates(16, Some(8), &[2, 4]), [1250, 2500]);
		assert_eq!(cpu_rates(16, Some(8), &[8, 8, 8]), [1666, 1666, 1666]);
		assert!(cpu_rates(16, Some(8), &[8, 8, 8]).iter().sum::<u32>() <= rate_of(8, 16));
	}

	#[test]
	fn limits_change_through_the_lower_of_old_and_new() {
		let l = |memory, rate| Limits { memory, rate };
		let old = [l(4, 100), l(2, 100), l(3, 100)];
		let new = [l(5, 50), l(1, 100), l(3, 150)];
		assert_eq!(lowered(&old, &new), [l(4, 50), l(1, 100), l(3, 100)]);
	}

	#[test]
	fn the_sweep_lets_in_or_ends_what_runs_outside_its_launchs_job() {
		assert_eq!(sweep(3, 3, true, true, false), Sweep::Keep);
		assert_eq!(sweep(3, 3, false, false, false), Sweep::Assign);
		// A job of its own, or a scheduled task's: it can't join, so it ends.
		assert_eq!(sweep(3, 3, false, true, false), Sweep::End);
		// The account's process in another session, as a scheduled task can start one.
		assert_eq!(sweep(0, 3, false, false, false), Sweep::End);
		// An ending launch's processes all end, even in its job.
		for (session, in_launch, in_any) in [(3, true, true), (3, false, false), (0, false, true)] {
			assert_eq!(sweep(session, 3, in_launch, in_any, true), Sweep::End);
		}
	}

	#[test]
	fn job_names_are_random_and_read_back() {
		let name = job_name(0x0123_4567_89ab_cdef_0011_2233_4455_6677);
		assert_eq!(name, "Global\\chopin-launch-0123456789abcdef0011223344556677");
		assert!(is_job_name(&name));
		for bad in [
			"Global\\chopin-launch-0123",
			"Local\\chopin-launch-0123456789abcdef0011223344556677",
			"Global\\chopin-launch-0123456789ABCDEF0011223344556677",
			"Global\\chopin-launch-0123456789abcdef0011223344556677 x",
		] {
			assert!(!is_job_name(bad), "{bad}");
		}
	}

	#[test]
	fn the_launcher_reads_its_programs_words_whole() {
		assert_eq!(
			launch_words(r#"["atomic","-p","a \"quoted\" (task) [x] & y"]"#),
			Some(vec!["atomic".into(), "-p".into(), r#"a "quoted" (task) [x] & y"#.into()])
		);
		for bad in ["", "[]", r#"[""]"#, r#"["node", 1]"#, r#""node""#, "node"] {
			assert_eq!(launch_words(bad), None, "{bad}");
		}
	}

	#[test]
	fn a_launchs_program_is_found_on_its_path_as_cmd_finds_it_and_never_in_its_folder() {
		let there = [
			"C:\\tools\\a\\node.exe",
			"C:\\tools\\b\\atomic.cmd",
			"C:\\tools\\b\\node.exe",
			"C:\\x y\\run.bat",
			"C:\\tools\\b\\python3.12.exe",
			"C:\\tools\\b\\notes.txt",
			"C:\\tools\\b\\evil.vbs",
			"bin\\tool.exe",
			".\\tool.exe",
		];
		let exists = |path: &str| there.iter().any(|t| t.eq_ignore_ascii_case(path));
		let path = "C:\\tools\\a;;.;bin;C:\\tools\\b\\;\"C:\\x y\"";
		let pathext = ".COM;.EXE;.BAT;.CMD;.VBS;.\\..\\evil.exe";
		let found = |program: &str| resolve(program, path, pathext, exists);
		// The first folder that has it, with the first runnable extension that fits; a quoted folder too.
		assert_eq!(found("node").as_deref(), Some("C:\\tools\\a\\node.EXE"));
		assert_eq!(found("atomic").as_deref(), Some("C:\\tools\\b\\atomic.CMD"));
		assert_eq!(found("node.exe").as_deref(), Some("C:\\tools\\a\\node.exe"));
		assert_eq!(found("run").as_deref(), Some("C:\\x y\\run.BAT"));
		// A name with a dot in it that isn't a runnable extension gets one.
		assert_eq!(found("python3.12").as_deref(), Some("C:\\tools\\b\\python3.12.EXE"));
		// Never a file Windows wouldn't start, whatever PATHEXT says.
		assert_eq!(found("notes.txt"), None);
		assert_eq!(found("evil"), None);
		// An absolute path is taken as it is; a relative one, the working directory's, never.
		assert_eq!(found("C:\\tools\\b\\node.exe").as_deref(), Some("C:\\tools\\b\\node.exe"));
		assert_eq!(found("C:\\tools\\b\\atomic").as_deref(), Some("C:\\tools\\b\\atomic.CMD"));
		for relative in ["bin\\tool", ".\\tool", "bin\\tool.exe", "C:tool.exe"] {
			assert_eq!(found(relative), None, "{relative}");
		}
		// Not on the path's absolute folders: not found, never looked for in the working directory.
		assert_eq!(found("tool"), None);
		assert_eq!(found("git"), None);
		assert_eq!(resolve("node", "", pathext, |_| true), None);
	}

	#[test]
	fn a_launchs_exit_code_past_a_byte_is_named_last_for_the_connector_and_one_that_fits_is_not() {
		assert_eq!(exit_marker(0xC000_0005_u32 as i32).as_deref(), Some("chopin-session-helper: exit 3221225477"));
		assert_eq!(exit_marker(0xC000_0409_u32 as i32).as_deref(), Some("chopin-session-helper: exit 3221226505"));
		assert_eq!(exit_marker(256).as_deref(), Some("chopin-session-helper: exit 256"));
		assert_eq!(exit_marker(-1).as_deref(), Some("chopin-session-helper: exit 4294967295"));
		for code in [0, 1, 127, 255] {
			assert_eq!(exit_marker(code), None, "{code}");
		}
	}
}
