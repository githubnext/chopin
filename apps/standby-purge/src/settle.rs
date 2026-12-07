//! What the purge decides from what Windows reports, apart from asking Windows: whether a purge is
//! needed, when the freed memory has settled, and the line it prints.

/// A standby list smaller than this isn't worth a purge: 1.5 GiB.
pub const THRESHOLD: u64 = 3 << 29;

/// How the memory lists stood: bytes on the standby list, and on the free and zeroed lists.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Lists {
	pub standby: u64,
	pub free: u64,
}

/// Whether the standby list is large enough to purge.
pub fn needed(lists: Lists) -> bool {
	lists.standby >= THRESHOLD
}

/// Free and zeroed memory rises as the purged pages reach those lists. It has settled once two polls
/// in a row show no rise over the most seen so far.
pub struct Settle {
	most: u64,
	still: u32,
}

impl Settle {
	pub fn new(free: u64) -> Self {
		Settle { most: free, still: 0 }
	}

	/// Takes one poll's free and zeroed bytes, and says whether the memory has settled.
	pub fn poll(&mut self, free: u64) -> bool {
		if free > self.most {
			self.most = free;
			self.still = 0;
		} else {
			self.still += 1;
		}
		self.still >= 2
	}
}

/// The one JSON line the program prints: what it did, the lists before and after, how long it took,
/// and what went wrong, if anything did.
pub fn report(purged: bool, before: Lists, after: Lists, ms: u128, error: Option<&str>) -> String {
	let mut line = format!(
		"{{\"purged\":{purged},\"standbyBefore\":{},\"standbyAfter\":{},\"freeZeroBefore\":{},\"freeZeroAfter\":{},\"ms\":{ms}",
		before.standby, after.standby, before.free, after.free
	);
	if let Some(error) = error {
		line.push_str(",\"error\":\"");
		for c in error.chars() {
			match c {
				'"' => line.push_str("\\\""),
				'\\' => line.push_str("\\\\"),
				c if (c as u32) < 0x20 => line.push_str(&format!("\\u{:04x}", c as u32)),
				c => line.push(c),
			}
		}
		line.push('"');
	}
	line.push('}');
	line
}

#[cfg(test)]
mod tests {
	use super::*;

	const GIB: u64 = 1 << 30;

	#[test]
	fn a_purge_is_needed_from_one_and_a_half_gib_of_standby_on() {
		assert!(!needed(Lists { standby: 352_878_592, free: 7 * GIB }));
		assert!(!needed(Lists { standby: 3 * GIB / 2 - 1, free: 0 }));
		assert!(needed(Lists { standby: 3 * GIB / 2, free: 0 }));
		assert!(needed(Lists { standby: 4_650_147_840, free: 2_725_974_016 }));
	}

	#[test]
	fn freed_memory_settles_after_two_polls_in_a_row_with_no_rise() {
		let mut settle = Settle::new(2_725_974_016);
		assert!(!settle.poll(6_000_000_000));
		assert!(!settle.poll(7_403_106_304));
		assert!(!settle.poll(7_403_106_304));
		assert!(settle.poll(7_400_000_000));
	}

	#[test]
	fn a_rise_after_a_still_poll_starts_the_count_again() {
		let mut settle = Settle::new(100);
		assert!(!settle.poll(100));
		assert!(!settle.poll(200));
		assert!(!settle.poll(200));
		assert!(settle.poll(150));
	}

	#[test]
	fn the_line_holds_the_lists_and_any_error_as_json() {
		let before = Lists { standby: 4_650_147_840, free: 2_725_974_016 };
		let after = Lists { standby: 4096, free: 7_403_106_304 };
		assert_eq!(
			report(true, before, after, 742, None),
			"{\"purged\":true,\"standbyBefore\":4650147840,\"standbyAfter\":4096,\"freeZeroBefore\":2725974016,\"freeZeroAfter\":7403106304,\"ms\":742}"
		);
		assert_eq!(
			report(false, before, before, 3, Some("Windows refused \"x\"\\\n")),
			"{\"purged\":false,\"standbyBefore\":4650147840,\"standbyAfter\":4650147840,\"freeZeroBefore\":2725974016,\"freeZeroAfter\":2725974016,\"ms\":3,\"error\":\"Windows refused \\\"x\\\"\\\\\\u000a\"}"
		);
	}
}
