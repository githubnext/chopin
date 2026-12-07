//! An idle lane's offer to the host, apart from Windows: the bridge hands the host's connection to the lane, and sets
//! the lane's event, only while the lane hasn't taken its offer back, in one step the take-back can't come between. So
//! once a lane has taken an offer back, nothing of that offer reaches the lane again, and the reset before its next
//! offer clears every wake the old one had.

use std::sync::Mutex;

/// One idle lane's offer: open until the bridge hands it a host's connection, or its lane takes it back.
pub struct Offer<T>(Mutex<State<T>>);

enum State<T> {
	Open,
	Paired(T),
	TakenBack,
}

impl<T> Offer<T> {
	pub fn new() -> Self {
		Offer(Mutex::new(State::Open))
	}

	/// Hands `host` to the lane and calls `wake` while the lane can't take the offer back, if it is still open; answers
	/// `host` back otherwise, for another lane, without calling `wake`.
	pub fn pair(&self, host: T, wake: impl FnOnce()) -> Result<(), T> {
		let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
		if !matches!(*state, State::Open) {
			return Err(host);
		}
		*state = State::Paired(host);
		wake();
		Ok(())
	}

	/// Takes the offer back, answering the host's connection handed to it, if one was: from then on `pair` hands it
	/// nothing and wakes nothing.
	pub fn take_back(&self) -> Option<T> {
		let mut state = self.0.lock().unwrap_or_else(|e| e.into_inner());
		match std::mem::replace(&mut *state, State::TakenBack) {
			State::Paired(host) => Some(host),
			State::Open | State::TakenBack => None,
		}
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::cell::Cell;

	#[test]
	fn a_pairing_that_comes_after_its_lane_took_the_offer_back_wakes_nothing_and_hands_the_host_back() {
		// The lane's one event, reset before each offer.
		let event = Cell::new(false);
		let old = Offer::new();
		// The bridge took the old offer from the pool; before it pairs, the old launcher leaves, and the lane takes
		// the offer back, resets its event and offers again, for the next launcher.
		assert_eq!(old.take_back(), None);
		event.set(false);
		let new = Offer::new();
		// The bridge's pairing of the old offer comes now: nothing is woken, and the host comes back for the new one.
		let host = old.pair("host", || event.set(true)).unwrap_err();
		assert!(!event.get());
		assert!(new.pair(host, || event.set(true)).is_ok());
		assert!(event.get());
		assert_eq!(new.take_back(), Some("host"));
	}

	#[test]
	fn a_lane_that_takes_its_offer_back_gets_the_host_handed_to_it_and_no_other() {
		let offer = Offer::new();
		let mut woken = 0;
		assert!(offer.pair("first", || woken += 1).is_ok());
		assert_eq!(offer.pair("second", || woken += 1), Err("second"));
		assert_eq!(woken, 1);
		assert_eq!(offer.take_back(), Some("first"));
		assert_eq!(offer.take_back(), None);
		assert_eq!(offer.pair("third", || woken += 1), Err("third"));
		assert_eq!(woken, 1);
	}
}
