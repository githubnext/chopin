//! The checkout projection on this machine, which needs the Projected File System feature on: a
//! checkout projected into a folder, read there by this process, while the test changes the checkout.

#![cfg(windows)]

use std::fs;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

struct Projection {
	child: Child,
	root: PathBuf,
}

impl Projection {
	fn start(checkout: &Path, root: &Path) -> Projection {
		let mut child = Command::new(env!("CARGO_BIN_EXE_chopin-checkout-projection"))
			.arg(checkout)
			.arg(root)
			.stdin(Stdio::piped())
			.stdout(Stdio::piped())
			.stderr(Stdio::inherit())
			.spawn()
			.unwrap();
		let mut line = String::new();
		BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
		assert_eq!(line.trim(), "projecting");
		Projection { child, root: root.into() }
	}

	fn at(&self, path: &str) -> PathBuf {
		self.root.join(path)
	}

	/// Stops it as the connector does, by closing its stdin, then removes its folder. Not with
	/// `remove_dir_all`, which lists a folder by its handle, and ProjFS refuses that for a folder whose
	/// provider stopped.
	fn stop(mut self) {
		drop(self.child.stdin.take());
		assert!(self.child.wait().unwrap().success());
		let removed = Command::new("cmd").arg("/c").arg("rd").arg("/s").arg("/q").arg(&self.root).output().unwrap();
		assert!(removed.status.success() && !self.root.exists(), "{}", String::from_utf8_lossy(&removed.stderr));
	}
}

/// A checkout, a folder outside it, and where it is projected: fresh for each test.
fn folders(test: &str) -> (PathBuf, PathBuf, PathBuf) {
	let base = std::env::temp_dir().join(format!("chopin-projection-{test}-{}", std::process::id()));
	let _ = fs::remove_dir_all(&base);
	let checkout = base.join("checkout");
	let outside = base.join("outside");
	fs::create_dir_all(checkout.join("src")).unwrap();
	fs::create_dir_all(checkout.join("lib")).unwrap();
	fs::create_dir_all(&outside).unwrap();
	fs::write(checkout.join("src").join("index.ts"), "v1").unwrap();
	fs::write(checkout.join("lib").join("f.js"), "lib v1").unwrap();
	fs::write(outside.join("secret.txt"), "secret").unwrap();
	(checkout, outside, base.join("root"))
}

fn eventually(what: &str, check: impl Fn() -> bool) {
	let start = Instant::now();
	while !check() {
		assert!(start.elapsed() < Duration::from_secs(10), "never: {what}");
		std::thread::sleep(Duration::from_millis(50));
	}
}

fn read(path: &Path) -> String {
	fs::read_to_string(path).unwrap_or_default()
}

fn junction(link: &Path, target: &Path) {
	let made = Command::new("cmd").arg("/c").arg("mklink").arg("/J").arg(link).arg(target).output().unwrap();
	assert!(made.status.success(), "{}", String::from_utf8_lossy(&made.stderr));
}

#[test]
fn edits_new_files_and_deletions_show_on_the_next_read() {
	let (checkout, _, root) = folders("live");
	let projection = Projection::start(&checkout, &root);
	assert_eq!(read(&projection.at("src/index.ts")), "v1");
	fs::write(checkout.join("src").join("index.ts"), "v2 longer").unwrap();
	fs::write(checkout.join("src").join("later.ts"), "later").unwrap();
	fs::remove_file(checkout.join("lib").join("f.js")).unwrap();
	eventually("the edit shows", || read(&projection.at("src/index.ts")) == "v2 longer");
	eventually("the new file shows", || read(&projection.at("src/later.ts")) == "later");
	eventually("the deleted file goes", || !projection.at("lib/f.js").exists());
	projection.stop();
}

#[test]
fn an_edit_that_keeps_the_size_and_the_write_time_shows() {
	let (checkout, _, root) = folders("same-size");
	let projection = Projection::start(&checkout, &root);
	let file = checkout.join("src").join("index.ts");
	let written = fs::metadata(&file).unwrap().modified().unwrap();
	assert_eq!(read(&projection.at("src/index.ts")), "v1");
	fs::write(&file, "v2").unwrap();
	fs::File::options().write(true).open(&file).unwrap().set_modified(written).unwrap();
	assert_eq!(fs::metadata(&file).unwrap().modified().unwrap(), written);
	eventually("the edit shows", || read(&projection.at("src/index.ts")) == "v2");
	projection.stop();
}

#[test]
fn a_file_replaced_by_a_rename_over_it_shows_its_new_content() {
	let (checkout, _, root) = folders("rename-over");
	let projection = Projection::start(&checkout, &root);
	let file = checkout.join("src").join("index.ts");
	assert_eq!(read(&projection.at("src/index.ts")), "v1");
	// An atomic save, of content the same size and with the same write time as the file it replaces.
	let saved = checkout.join("src").join("index.ts.tmp");
	fs::write(&saved, "v2").unwrap();
	let written = fs::metadata(&file).unwrap().modified().unwrap();
	fs::File::options().write(true).open(&saved).unwrap().set_modified(written).unwrap();
	fs::rename(&saved, &file).unwrap();
	assert_eq!(fs::metadata(&file).unwrap().modified().unwrap(), written);
	eventually("the replacement shows", || read(&projection.at("src/index.ts")) == "v2");
	projection.stop();
}

#[test]
fn a_folder_renamed_or_removed_takes_what_was_read_in_it_along() {
	let (checkout, _, root) = folders("folders");
	let projection = Projection::start(&checkout, &root);
	assert_eq!(read(&projection.at("lib/f.js")), "lib v1");
	fs::rename(checkout.join("lib"), checkout.join("lib2")).unwrap();
	eventually("the old folder goes", || !projection.at("lib/f.js").exists() && !projection.at("lib").exists());
	eventually("the new folder shows", || read(&projection.at("lib2/f.js")) == "lib v1");
	fs::remove_dir_all(checkout.join("lib2")).unwrap();
	eventually("the removed folder goes", || !projection.at("lib2").exists());
	projection.stop();
}

#[test]
fn a_link_shows_only_what_is_inside_the_checkout_and_follows_its_target() {
	let (checkout, outside, root) = folders("links");
	junction(&checkout.join("link-out"), &outside);
	junction(&checkout.join("link-in"), &checkout.join("lib"));
	let projection = Projection::start(&checkout, &root);
	let listed: Vec<String> =
		fs::read_dir(&root).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect();
	assert!(listed.contains(&"link-in".to_string()) && !listed.contains(&"link-out".to_string()), "{listed:?}");
	assert!(!projection.at("link-out/secret.txt").exists());
	assert_eq!(read(&projection.at("link-in/f.js")), "lib v1");
	fs::write(checkout.join("lib").join("f.js"), "lib v2").unwrap();
	eventually("the link's target's edit shows through it", || read(&projection.at("link-in/f.js")) == "lib v2");
	projection.stop();
}
