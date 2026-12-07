//! The idle lanes' offers to the host, apart from Windows. The bridge hands a host connection to a lane's offer, and
//! sets the lane's event, only while the lane hasn't taken its offer back, in one step the take-back can't come
//! between. So once a lane has taken an offer back, nothing of that offer reaches the lane again, and the reset before
//! its next offer clears every wake the old one had. The offers wait in a pool, oldest first, which the bridge takes
//! from only until a host connection's wait for a lane has passed.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Instant;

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

/// The idle lanes' offers, oldest first.
pub struct Pool<T> {
	idle: Mutex<VecDeque<Arc<T>>>,
	more: Condvar,
}

impl<T> Pool<T> {
	pub fn new() -> Self {
		Pool { idle: Mutex::new(VecDeque::new()), more: Condvar::new() }
	}

	/// Puts `lane` last, and wakes a host connection waiting for one.
	pub fn offer(&self, lane: Arc<T>) {
		self.idle.lock().unwrap_or_else(|e| e.into_inner()).push_back(lane);
		self.more.notify_one();
	}

	/// Takes the oldest idle lane, waiting until one is there, until `deadline` or until `stopping` is set; none once
	/// `deadline` has passed or `stopping` is set, even if one is there. The host's connections wait their turn behind
	/// it, which at 4 lanes is at most 5 s each.
	pub fn take(&self, deadline: Instant, stopping: &AtomicBool) -> Option<Arc<T>> {
		let mut idle = self.idle.lock().unwrap_or_else(|e| e.into_inner());
		loop {
			let left = deadline.saturating_duration_since(Instant::now());
			if left.is_zero() || stopping.load(Ordering::SeqCst) {
				return None;
			}
			if let Some(lane) = idle.pop_front() {
				return Some(lane);
			}
			idle = self.more.wait_timeout(idle, left).unwrap_or_else(|e| e.into_inner()).0;
		}
	}

	/// Takes `lane` out of the pool, answering whether it was still there, so the host can no longer take it.
	pub fn withdraw(&self, lane: &Arc<T>) -> bool {
		let mut idle = self.idle.lock().unwrap_or_else(|e| e.into_inner());
		let before = idle.len();
		idle.retain(|other| !Arc::ptr_eq(other, lane));
		idle.len() != before
	}

	/// Wakes every host connection waiting for a lane, to see the bridge is stopping.
	pub fn wake_all(&self) {
		self.more.notify_all();
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::cell::Cell;
	use std::time::Duration;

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
	fn no_lane_is_taken_once_the_wait_for_one_has_passed_or_the_bridge_is_stopping() {
		let pool = Pool::new();
		let lane = Arc::new("lane");
		pool.offer(lane.clone());
		let stopping = AtomicBool::new(false);
		// A host connection whose 5 s have passed, as it tries the next lane: none, though one is there.
		assert!(pool.take(Instant::now(), &stopping).is_none());
		stopping.store(true, Ordering::SeqCst);
		assert!(pool.take(Instant::now() + Duration::from_secs(5), &stopping).is_none());
		stopping.store(false, Ordering::SeqCst);
		assert!(pool
			.take(Instant::now() + Duration::from_secs(5), &stopping)
			.is_some_and(|got| Arc::ptr_eq(&got, &lane)));
		assert!(!pool.withdraw(&lane));
	}

	#[test]
	fn a_lane_offered_while_a_host_connection_waits_is_taken_at_once() {
		let pool = Arc::new(Pool::new());
		let offering = {
			let pool = pool.clone();
			std::thread::spawn(move || {
				std::thread::sleep(Duration::from_millis(50));
				pool.offer(Arc::new("lane"));
			})
		};
		let started = Instant::now();
		assert!(pool.take(started + Duration::from_secs(5), &AtomicBool::new(false)).is_some());
		assert!(started.elapsed() < Duration::from_secs(1));
		offering.join().unwrap();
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
