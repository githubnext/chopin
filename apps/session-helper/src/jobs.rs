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

/// Where the program the launcher starts begins in its own command line, as Windows reads command
/// lines: past its own path, `launch`, the job's name and `--`. Answers that program's command line,
/// exactly as the connector's was given to the session, and the job's name; or `None` where the line
/// isn't one the launcher reads.
pub fn launched(line: &str) -> Option<(&str, &str)> {
	let rest = skip_program(line);
	let (word, rest) = next_word(rest)?;
	if word != "launch" {
		return None;
	}
	let (job, rest) = next_word(rest)?;
	if !is_job_name(job) {
		return None;
	}
	let (dashes, rest) = next_word(rest)?;
	if dashes != "--" {
		return None;
	}
	let program = rest.trim_start_matches([' ', '\t']);
	(!program.is_empty()).then_some((program, job))
}

/// `line` past its first word, which Windows reads as a program's path: quoted up to the next quote,
/// or else up to the first space or tab.
fn skip_program(line: &str) -> &str {
	match line.strip_prefix('"') {
		Some(quoted) => quoted.find('"').map_or("", |end| &quoted[end + 1..]),
		None => line.find([' ', '\t']).map_or("", |end| &line[end..]),
	}
}

/// The next word of `line`, which has no quote in it (as no word before the program has), whether
/// or not it was quoted, and what follows it.
fn next_word(line: &str) -> Option<(&str, &str)> {
	let line = line.trim_start_matches([' ', '\t']);
	let (word, rest) = match line.strip_prefix('"') {
		Some(quoted) => {
			let end = quoted.find('"')?;
			let rest = &quoted[end + 1..];
			// A quoted word ends where its quote does.
			if !(rest.is_empty() || rest.starts_with([' ', '\t'])) {
				return None;
			}
			(&quoted[..end], rest)
		}
		None => {
			let end = line.find([' ', '\t']).unwrap_or(line.len());
			(&line[..end], &line[end..])
		}
	};
	(!word.is_empty() && !word.contains('"')).then_some((word, rest))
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
	fn the_launcher_starts_its_programs_command_line_as_it_was_given() {
		let job = "Global\\chopin-launch-0123456789abcdef0011223344556677";
		let line = format!(
			r#""C:\Program Files\Chopin\chopin-session-helper.exe" launch {job} -- "C:\tools\node\node.exe" "a b" c\"d"#
		);
		assert_eq!(launched(&line), Some((r#""C:\tools\node\node.exe" "a b" c\"d"#, job)));
		// Unquoted, with tabs and runs of spaces.
		let line = format!("C:\\Chopin\\helper.exe\tlaunch  {job}\t--  node.exe   x");
		assert_eq!(launched(&line), Some(("node.exe   x", job)));
		// Every word quoted, as a program that quotes them all writes it.
		let line = format!(r#""C:\Chopin\helper.exe" "launch" "{job}" "--" "node.exe" x"#);
		assert_eq!(launched(&line), Some((r#""node.exe" x"#, job)));
		for bad in [
			format!("helper.exe launch {job} node.exe"),
			format!("helper.exe launch {job} --"),
			format!("helper.exe run {job} -- node.exe"),
			"helper.exe launch Global\\other -- node.exe".to_string(),
			format!("helper.exe launch \"{job}\"x -- node.exe"),
			format!("helper.exe launch \"{job} -- node.exe"),
		] {
			assert_eq!(launched(&bad), None, "{bad}");
		}
	}
}
