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

/// What a launch is, as the connector let it in: a document's Planner, or one of its builds (every
/// run of a coding agent: a build, a prototype, an investigation).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
	Planner,
	Build,
}

impl Kind {
	pub fn name(self) -> &'static str {
		match self {
			Kind::Planner => "planner",
			Kind::Build => "build",
		}
	}

	pub fn parse(name: &str) -> Option<Kind> {
		match name {
			"planner" => Some(Kind::Planner),
			"build" => Some(Kind::Build),
			_ => None,
		}
	}
}

/// A launch's job: its name, which the launcher opens it by, the share it holds the launch to, and
/// what the launch is, where the connector said (only a pool with a shared budget asks).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Job {
	pub name: String,
	pub share: Share,
	pub kind: Option<Kind>,
}

/// One Chopin's limits for its launches together: its memory, and its processors, where its owner
/// gave fewer than the machine has (as Linux sets `cpu.max` then only); and whether they share the
/// pool as one budget (a pool runner: one document's Planner and its builds), rather than each held
/// to its own share.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Pool {
	pub memory_mib: u32,
	pub cpus: Option<u32>,
	pub shared: bool,
}

/// How a job's processes get the CPU: held to a rate of the machine (`FULL_RATE` is no cap), or
/// given a weight among the machine's other jobs, with no cap at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Cpu {
	Rate(u32),
	Weight(u32),
}

/// The limits a job holds its launch to now: the memory it may commit, in bytes; its CPU; and the
/// commit past which Windows tells the helper, where it should hear (`notice`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
	pub memory: u64,
	pub cpu: Cpu,
	pub notice: Option<u64>,
}

impl Limits {
	/// A launch's own share of a machine of `host` processors: no notice.
	pub fn share(share: Share, host: u32) -> Limits {
		Limits { memory: u64::from(share.memory_mib) * MIB, cpu: Cpu::Rate(rate_of(share.cpus, host)), notice: None }
	}
}

pub const MIB: u64 = 1024 * 1024;
pub const GIB: u64 = 1024 * MIB;

/// A shared pool's Planner's weight against its builds', when they share the CPU by weight (Windows'
/// weights run from 1 to 9, 5 for a job given none).
pub const PLANNER_WEIGHT: u32 = 9;
pub const BUILD_WEIGHT: u32 = 5;

/// How close to its limit a build's job tells the helper it is there: its next allocation fails.
pub const AT_LIMIT: u64 = MIB;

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
/// the lower of the two, memory and CPU rate each (a weight caps nothing, so it is the new one). Set
/// all of these, then `new`, and the jobs' limits together never pass both what they were and what
/// they will be.
pub fn lowered(old: &[Limits], new: &[Limits]) -> Vec<Limits> {
	old.iter()
		.zip(new)
		.map(|(old, new)| Limits {
			memory: old.memory.min(new.memory),
			cpu: match (old.cpu, new.cpu) {
				(Cpu::Rate(old), Cpu::Rate(new)) => Cpu::Rate(old.min(new)),
				(_, new) => new,
			},
			notice: match (old.notice, new.notice) {
				(Some(old), Some(new)) => Some(old.min(new)),
				(_, new) => new,
			},
		})
		.collect()
}

/// The memory a shared pool's Planner may always grow to, its builds never taking it: a quarter of the
/// pool, at most 4 GiB.
pub fn planner_floor(cap: u64) -> u64 {
	(4 * GIB).min(cap / 4)
}

/// The room above a shared pool's Planner's use that its builds never take, and how close the
/// Planner comes to the memory its builds hold before the helper ends one: a sixteenth of the pool,
/// at most 512 MiB. A Planner that grows by more than this before the helper has ended a build can
/// have an allocation fail.
pub fn planner_margin(cap: u64) -> u64 {
	(512 * MIB).min(cap / 16)
}

/// What Windows told the helper of a job's memory.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MemoryEvent {
	/// Its processes passed the commit the helper asked to hear of (`Limits::notice`).
	Notice,
	/// Its limit stopped an allocation of one of its processes.
	Limit,
}

/// One launch of a shared pool, at one reading: what it is (`None`: attached before its connector
/// said), what it commits, and whether the helper has ended it already.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Member {
	pub kind: Option<Kind>,
	pub used: u64,
	pub ended: bool,
}

/// Each shared pool member's memory limit, and the commit past which the helper hears of it, from one
/// reading of `cap` and what each uses. The builds (and a launch of no kind) share what the Planners'
/// use, its margin and its floor leave, each given what it uses and the rest shared out as
/// `memory_limits` does; an ended one gets no more than it uses. The Planners share what the builds'
/// limits leave of the pool, so the limits together never pass it while what they use doesn't, and a
/// Planner always has its margin, or its floor, to grow into. The helper hears of a Planner half its
/// margin before its limit, while there is a build to make room from (one ended still holds memory
/// until it has gone): then it moves room the builds don't use to the Planner, or ends builds that
/// use it (`victims`). A build is heard of at its limit,
/// where its next allocation fails.
pub fn shared_limits(cap: u64, members: &[Member]) -> Vec<(u64, Option<u64>)> {
	let planner = |m: &Member| m.kind == Some(Kind::Planner);
	// A build to make room from: one live, or one ended whose memory hasn't gone yet.
	let endable =
		members.iter().any(|m| (m.kind == Some(Kind::Build) && !m.ended) || (m.ended && m.used > 0 && !planner(m)));
	let planners: u64 = members.iter().filter(|m| planner(m)).map(|m| m.used).sum();
	let margin = planner_margin(cap);
	let room = cap.saturating_sub((planners + margin).max(planner_floor(cap)));
	// One ended grows no more: it is held to what it uses, never to nothing, which Windows refuses; the
	// live ones share the rest of the room.
	let held = |m: &Member| m.used.max(AT_LIMIT);
	let ended: u64 = members.iter().filter(|m| !planner(m) && m.ended).map(held).sum();
	let wanted: Vec<(u64, u64)> =
		members.iter().filter(|m| !planner(m) && !m.ended).map(|m| (cap.max(m.used), m.used)).collect();
	let mut live = memory_limits(room.saturating_sub(ended), &wanted).into_iter();
	let build_limits: Vec<u64> = members
		.iter()
		.filter(|m| !planner(m))
		.map(|m| if m.ended { held(m) } else { live.next().unwrap_or(m.used) })
		.collect();
	// What the builds' limits leave, shared out evenly where there is more than one Planner, as while
	// one is ending and another starts, so they never take the same room twice.
	let count = members.iter().filter(|m| planner(m)).count().max(1) as u64;
	let left = cap.saturating_sub(build_limits.iter().sum::<u64>() + planners) / count;
	let mut build_limits = build_limits.into_iter();
	members
		.iter()
		.map(|m| {
			if planner(m) {
				let limit = m.used + left;
				(limit, endable.then(|| limit.saturating_sub(margin / 2).max(m.used)))
			} else {
				let limit = build_limits.next().unwrap_or(m.used);
				let heard = m.kind == Some(Kind::Build) && !m.ended;
				(limit, heard.then(|| limit.saturating_sub(AT_LIMIT)))
			}
		})
		.collect()
}

/// The builds a shared pool's helper ends, by index, largest first, so the builds left hold no more
/// than the room its Planners leave them (what `shared_limits` gives builds: the pool less the
/// Planners' use and margin, or less their floor): none while they fit, as builds held to their limits
/// do, and none without a Planner. They don't fit once a Planner grows into its margin, or a smaller
/// pool leaves builds holding its floor. Never a Planner, nor a launch of no kind (it may be the
/// Planner); an ended build isn't counted, as it is going.
pub fn victims(cap: u64, members: &[Member]) -> Vec<usize> {
	let planner = |m: &Member| m.kind == Some(Kind::Planner);
	if !members.iter().any(planner) {
		return Vec::new();
	}
	let live = |m: &Member| !m.ended && !planner(m);
	let planners: u64 = members.iter().filter(|m| planner(m)).map(|m| m.used).sum();
	let room = cap.saturating_sub((planners + planner_margin(cap)).max(planner_floor(cap)));
	let mut used: u64 = members.iter().filter(|m| live(m)).map(|m| m.used).sum();
	let mut builds: Vec<usize> =
		(0..members.len()).filter(|&i| live(&members[i]) && members[i].kind == Some(Kind::Build)).collect();
	builds.sort_by(|&a, &b| members[b].used.cmp(&members[a].used).then(a.cmp(&b)));
	let mut ended = Vec::new();
	for i in builds {
		if used <= room {
			break;
		}
		used -= members[i].used;
		ended.push(i);
	}
	ended
}

/// Each shared pool member's CPU: by weight, the Planner's above its builds', where the pool is the
/// whole machine; else each held to its share's rate as `cpu_rates` scales them (a job can't have both).
pub fn shared_cpus(host: u32, pool: Option<u32>, members: &[(Option<Kind>, u32)]) -> Vec<Cpu> {
	if pool.is_none_or(|cpus| cpus >= host) {
		return members
			.iter()
			.map(|(kind, _)| Cpu::Weight(if *kind == Some(Kind::Planner) { PLANNER_WEIGHT } else { BUILD_WEIGHT }))
			.collect();
	}
	let shares: Vec<u32> = members.iter().map(|(_, cpus)| *cpus).collect();
	cpu_rates(host, pool, &shares).into_iter().map(Cpu::Rate).collect()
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

/// What the launcher writes last on its stderr when its program exited with `code` and that code
/// doesn't fit a byte, as a crash's NTSTATUS doesn't: `chopin-session-helper: exit <DWORD>`, on a
/// line of its own whether or not the program's own last line was finished. The connector runs on
/// Bun, which keeps only an exit code's low byte, and reads the rest from this line
/// (apps/connector/src/windows-exit.ts); a code that fits a byte, which Bun keeps whole, has none.
pub fn exit_marker(code: i32) -> Option<String> {
	let whole = code as u32;
	(whole > 255).then(|| format!("\nchopin-session-helper: exit {whole}\n"))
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
		let l = |memory, rate| Limits { memory, cpu: Cpu::Rate(rate), notice: None };
		let old = [l(4, 100), l(2, 100), l(3, 100)];
		let new = [l(5, 50), l(1, 100), l(3, 150)];
		assert_eq!(lowered(&old, &new), [l(4, 50), l(1, 100), l(3, 100)]);
		// A weight caps nothing: it is set as it will be, the memory still through the lower.
		let weighted = Limits { memory: 2, cpu: Cpu::Weight(9), notice: Some(1) };
		assert_eq!(lowered(&[l(4, 100)], &[weighted]), [weighted]);
		assert_eq!(lowered(&[weighted], &[l(1, 100)]), [Limits { memory: 1, cpu: Cpu::Rate(100), notice: None }]);
	}

	fn planner(used: u64) -> Member {
		Member { kind: Some(Kind::Planner), used, ended: false }
	}

	fn build(used: u64) -> Member {
		Member { kind: Some(Kind::Build), used, ended: false }
	}

	#[test]
	fn a_shared_pool_gives_its_builds_what_the_planners_use_margin_and_floor_leave() {
		// A pool of 28 GiB: the Planner's floor is 4 GiB, its margin 512 MiB.
		let cap = 28 * GIB;
		assert_eq!((planner_floor(cap), planner_margin(cap)), (4 * GIB, 512 * MIB));
		// A Planner of 2 GiB and a build of 3: the build may grow to 28 - 4 = 24 GiB, and the Planner
		// to the 4 GiB its limit leaves, the helper hearing of it 256 MiB before.
		let limits = shared_limits(cap, &[planner(2 * GIB), build(3 * GIB)]);
		assert_eq!(limits, [(4 * GIB, Some(4 * GIB - 256 * MIB)), (24 * GIB, Some(24 * GIB - AT_LIMIT))]);
		// A Planner of 10 GiB: the build keeps 10 GiB and a margin out of its reach, which the Planner
		// may grow into.
		let limits = shared_limits(cap, &[planner(10 * GIB), build(3 * GIB)]);
		assert_eq!((limits[0].0, limits[1].0), (10 * GIB + 512 * MIB, 28 * GIB - 10 * GIB - 512 * MIB));
		// Two builds share what is left, as in any pool.
		let limits = shared_limits(cap, &[planner(GIB), build(2 * GIB), build(6 * GIB)]);
		assert_eq!((limits[1].0, limits[2].0), (2 * GIB + 8 * GIB, 6 * GIB + 8 * GIB));
		// An ended build grows no more, and isn't heard of again; a launch of no kind is held as a build
		// but never heard of as one. The Planner is heard of while the ended build's memory is going.
		let ended = Member { kind: Some(Kind::Build), used: 3 * GIB, ended: true };
		let unknown = Member { kind: None, used: GIB, ended: false };
		let limits = shared_limits(cap, &[planner(GIB), ended, unknown]);
		assert_eq!(limits, [(4 * GIB, Some(4 * GIB - 256 * MIB)), (3 * GIB, None), (GIB + 20 * GIB, None)]);
		// With no build to make room from, the helper needn't hear of the Planner.
		let gone = Member { kind: Some(Kind::Build), used: 0, ended: true };
		assert_eq!(shared_limits(cap, &[planner(GIB), gone, unknown])[0], (4 * GIB, None));
		// No Planner yet: its floor is kept for it all the same.
		assert_eq!(shared_limits(cap, &[build(0)]), [(24 * GIB, Some(24 * GIB - AT_LIMIT))]);
		// Two Planners, as while one ends and the next starts, share what the build's limit leaves.
		let limits = shared_limits(cap, &[planner(2 * GIB), planner(4 * GIB), build(6 * GIB)]);
		assert_eq!((limits[0].0, limits[1].0), (2 * GIB + 256 * MIB, 4 * GIB + 256 * MIB));
		// No build left but one going: the Planner may take all the rest.
		assert_eq!(
			shared_limits(cap, &[planner(2 * GIB), ended]),
			[(25 * GIB, Some(25 * GIB - 256 * MIB)), (3 * GIB, None)]
		);
		assert_eq!(shared_limits(cap, &[planner(2 * GIB)]), [(cap, None)]);
	}

	#[test]
	fn a_shared_pools_limits_never_pass_it_and_leave_its_planner_its_margin_or_floor() {
		let values = [0u64, 1, 2, 3, 5, 9, 16];
		for cap in [4u64, 12, 28, 64] {
			let cap = cap * GIB;
			for &p in &values {
				for &a in &values {
					for &b in &values {
						let members = [planner(p * GIB), build(a * GIB), build(b * GIB)];
						let limits = shared_limits(cap, &members);
						let used = (a + b) * GIB;
						let kept = (p * GIB + planner_margin(cap)).max(planner_floor(cap));
						let builds = limits[1].0 + limits[2].0;
						assert!(builds <= used.max(cap.saturating_sub(kept)), "{cap} {members:?} {limits:?}");
						for (limit, member) in limits.iter().zip(members) {
							assert!(limit.0 >= member.used, "a launch is never held below what it uses");
							assert!(limit.0 <= cap.max(member.used), "none is given more than the pool");
						}
						// The jobs' limits together never pass the pool, while what they use doesn't.
						assert!(limits[0].0 + builds <= cap.max(p * GIB + used), "{cap} {members:?} {limits:?}");
						// While the builds fit the room it leaves them, the Planner has its margin, or its
						// floor, to grow into, and the pool is all given out.
						if used <= cap.saturating_sub(kept) {
							assert!(limits[0].0 >= kept.min(cap), "{cap} {members:?} {limits:?}");
							assert_eq!(limits[0].0 + builds, cap.max(p * GIB + used));
						}
						let notice = limits[0].1.unwrap();
						assert_eq!(notice, limits[0].0.saturating_sub(planner_margin(cap) / 2).max(p * GIB));
					}
				}
			}
		}
	}

	#[test]
	fn a_shared_pools_builds_are_ended_largest_first_only_while_it_is_over() {
		let cap = 28 * GIB;
		let within = cap - 512 * MIB;
		// It fits: none.
		assert_eq!(victims(cap, &[planner(4 * GIB), build(20 * GIB)]), Vec::<usize>::new());
		assert_eq!(victims(cap, &[planner(within - 20 * GIB), build(20 * GIB)]), Vec::<usize>::new());
		// The Planner pressed into its margin: the build goes, never the Planner.
		assert_eq!(victims(cap, &[planner(within - 20 * GIB + 1), build(20 * GIB)]), [1]);
		// The largest first, and only as many as it takes.
		assert_eq!(victims(cap, &[build(9 * GIB), planner(8 * GIB), build(12 * GIB)]), [2]);
		assert_eq!(victims(cap, &[build(3 * GIB), planner(25 * GIB), build(3 * GIB)]), [0, 2]);
		// A Planner alone at the cap: nothing to end.
		assert_eq!(victims(cap, &[planner(cap)]), Vec::<usize>::new());
		// A pool made smaller under a build leaves it holding the Planner's floor: it goes, though
		// together they're inside the pool less the margin. Without a Planner, nothing goes.
		assert_eq!(victims(cap, &[planner(GIB), build(26 * GIB)]), [1]);
		let gone = Member { kind: Some(Kind::Build), used: 0, ended: true };
		assert_eq!(shared_limits(cap, &[planner(GIB), gone])[0], (cap - AT_LIMIT, None));
		// An ended build is held to 1 MiB at least, even where the live builds would take all the room.
		let limits = shared_limits(cap, &[planner(GIB), gone, build(20 * GIB)]);
		assert_eq!((limits[1], limits[2].0), ((AT_LIMIT, None), 24 * GIB - AT_LIMIT));
		// That 1 MiB is the one way the limits pass the pool: by it, where the Planner uses all of it.
		let limits = shared_limits(cap, &[planner(cap), gone]);
		assert_eq!(limits, [(cap, None), (AT_LIMIT, None)]);
		assert_eq!(victims(cap, &[build(27 * GIB)]), Vec::<usize>::new());
		// An ended build isn't counted, and a launch of no kind is never ended.
		let ended = Member { kind: Some(Kind::Build), used: 20 * GIB, ended: true };
		assert_eq!(victims(cap, &[planner(10 * GIB), ended]), Vec::<usize>::new());
		let unknown = Member { kind: None, used: 20 * GIB, ended: false };
		assert_eq!(victims(cap, &[planner(10 * GIB), unknown, build(GIB)]), [2]);
	}

	#[test]
	fn the_builds_left_fit_the_room_their_planner_leaves_after_any_pass() {
		let values = [0u64, 1, 2, 4, 7, 12, 20, 30];
		for cap in [8u64, 28] {
			let cap = cap * GIB;
			for &p in &values {
				for &a in &values {
					for &b in &values {
						let members = [planner(p * GIB), build(a * GIB), build(b * GIB)];
						let ended = victims(cap, &members);
						let left: u64 = (1..3).filter(|i| !ended.contains(i)).map(|i| members[i].used).sum();
						let fits = |builds: u64| {
							builds <= cap.saturating_sub((p * GIB + planner_margin(cap)).max(planner_floor(cap)))
						};
						assert!(fits(left) || left == 0, "{members:?} {ended:?}");
						assert!(!ended.contains(&0), "never the Planner");
						// Each one ended had to go: without the last, it wouldn't fit.
						if let Some(&last) = ended.last() {
							assert!(!fits(left + members[last].used), "{members:?} {ended:?}");
						}
						// None ended is smaller than one kept.
						for &gone in &ended {
							for kept in (1..3).filter(|i| !ended.contains(i)) {
								assert!(members[kept].used <= members[gone].used, "{members:?} {ended:?}");
							}
						}
					}
				}
			}
		}
	}

	#[test]
	fn a_shared_pool_shares_the_cpu_by_weight_the_planner_first_unless_its_pool_is_less_than_the_machine() {
		let members = [(Some(Kind::Planner), 8), (Some(Kind::Build), 8), (None, 8)];
		let weights = [Cpu::Weight(PLANNER_WEIGHT), Cpu::Weight(BUILD_WEIGHT), Cpu::Weight(BUILD_WEIGHT)];
		assert_eq!(shared_cpus(8, None, &members), weights);
		assert_eq!(shared_cpus(8, Some(8), &members), weights);
		// A pool of 4 of 8 processors: each is held to its rate, as before.
		let rates = cpu_rates(8, Some(4), &[8, 8, 8]);
		assert_eq!(shared_cpus(8, Some(4), &members), rates.into_iter().map(Cpu::Rate).collect::<Vec<_>>());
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
		// On a line of its own, whether or not the program's last line was finished.
		assert_eq!(exit_marker(0xC000_0005_u32 as i32).as_deref(), Some("\nchopin-session-helper: exit 3221225477\n"));
		assert_eq!(exit_marker(0xC000_0409_u32 as i32).as_deref(), Some("\nchopin-session-helper: exit 3221226505\n"));
		assert_eq!(exit_marker(256).as_deref(), Some("\nchopin-session-helper: exit 256\n"));
		assert_eq!(exit_marker(-1).as_deref(), Some("\nchopin-session-helper: exit 4294967295\n"));
		for code in [0, 1, 127, 255] {
			assert_eq!(exit_marker(code), None, "{code}");
		}
	}
}
