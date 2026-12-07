//! The program as its caller runs it: given any argument, it refuses, does nothing, and exits 2.
//! It refuses before it reads or purges anything, so this runs on any OS, Windows CI included.

use std::process::Command;

#[test]
fn an_argument_is_refused_with_exit_2_and_nothing_on_standard_output() {
	for argument in ["--help", "now", ""] {
		let output = Command::new(env!("CARGO_BIN_EXE_chopin-standby-purge")).arg(argument).output().unwrap();
		assert_eq!(output.status.code(), Some(2), "{argument:?}");
		assert_eq!(String::from_utf8_lossy(&output.stdout), "", "{argument:?}");
		assert_eq!(
			String::from_utf8_lossy(&output.stderr),
			"chopin-standby-purge takes no arguments: run it with none, as SYSTEM.\n",
			"{argument:?}"
		);
	}
}
