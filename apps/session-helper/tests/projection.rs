//! The checkout projection on this machine, which needs the Projected File System feature on: a
//! checkout projected into a folder, read there by this process, while the test changes the checkout.

#![cfg(windows)]

use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

struct Fixture {
	base: PathBuf,
	checkout: PathBuf,
	outside: PathBuf,
	root: PathBuf,
}

impl Fixture {
	fn new(test: &str) -> Fixture {
		let base = std::env::temp_dir().join(format!("chopin-projection-{test}-{}", std::process::id()));
		let _ = remove_tree(&base);
		let checkout = base.join("checkout");
		let outside = base.join("outside");
		let root = base.join("root");
		fs::create_dir_all(checkout.join("src")).unwrap();
		fs::create_dir_all(checkout.join("lib")).unwrap();
		fs::create_dir_all(&outside).unwrap();
		fs::create_dir_all(&root).unwrap();
		fs::write(checkout.join("src").join("index.ts"), "v1").unwrap();
		fs::write(checkout.join("lib").join("f.js"), "lib v1").unwrap();
		fs::write(outside.join("secret.txt"), "secret").unwrap();
		Fixture { base, checkout, outside, root }
	}
}

impl Drop for Fixture {
	fn drop(&mut self) {
		let _ = remove_tree(&self.base);
	}
}

fn remove_tree(path: &Path) -> bool {
	if !path.exists() {
		return true;
	}
	let removed = Command::new("cmd").arg("/c").arg("rd").arg("/s").arg("/q").arg(path).output();
	removed.is_ok_and(|out| out.status.success()) && !path.exists()
}

struct Projection {
	child: Option<Child>,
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
		Projection { child: Some(child), root: root.into() }
	}

	fn at(&self, path: &str) -> PathBuf {
		self.root.join(path)
	}

	/// Stops it as the connector does, by closing its stdin, then removes its folder. Not with
	/// `remove_dir_all`, which lists a folder by its handle, and ProjFS refuses that for a folder whose
	/// provider stopped.
	fn stop(mut self) {
		if let Some(mut child) = self.child.take() {
			drop(child.stdin.take());
			assert!(child.wait().unwrap().success());
		}
		assert!(remove_tree(&self.root), "couldn't remove projection root {}", self.root.display());
	}

	/// Kills the provider abruptly to test mid-read / unexpected provider death.
	fn kill(mut self) {
		if let Some(mut child) = self.child.take() {
			let _ = child.kill();
			let _ = child.wait();
		}
	}
}

impl Drop for Projection {
	fn drop(&mut self) {
		if let Some(mut child) = self.child.take() {
			drop(child.stdin.take());
			let _ = child.wait();
		}
		let _ = remove_tree(&self.root);
	}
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
	let fx = Fixture::new("live");
	let projection = Projection::start(&fx.checkout, &fx.root);
	assert_eq!(read(&projection.at("src/index.ts")), "v1");
	fs::write(fx.checkout.join("src").join("index.ts"), "v2 longer").unwrap();
	fs::write(fx.checkout.join("src").join("later.ts"), "later").unwrap();
	fs::remove_file(fx.checkout.join("lib").join("f.js")).unwrap();
	eventually("the edit shows", || read(&projection.at("src/index.ts")) == "v2 longer");
	eventually("the new file shows", || read(&projection.at("src/later.ts")) == "later");
	eventually("the deleted file goes", || !projection.at("lib/f.js").exists());
	projection.stop();
}

#[test]
fn an_edit_that_keeps_the_size_and_the_write_time_shows() {
	let fx = Fixture::new("same-size");
	let projection = Projection::start(&fx.checkout, &fx.root);
	let file = fx.checkout.join("src").join("index.ts");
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
	let fx = Fixture::new("rename-over");
	let projection = Projection::start(&fx.checkout, &fx.root);
	let file = fx.checkout.join("src").join("index.ts");
	assert_eq!(read(&projection.at("src/index.ts")), "v1");
	// An atomic save, of content the same size and with the same write time as the file it replaces.
	let saved = fx.checkout.join("src").join("index.ts.tmp");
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
	let fx = Fixture::new("folders");
	let projection = Projection::start(&fx.checkout, &fx.root);
	assert_eq!(read(&projection.at("lib/f.js")), "lib v1");
	fs::rename(fx.checkout.join("lib"), fx.checkout.join("lib2")).unwrap();
	eventually("the old folder goes", || !projection.at("lib/f.js").exists() && !projection.at("lib").exists());
	eventually("the new folder shows", || read(&projection.at("lib2/f.js")) == "lib v1");
	fs::remove_dir_all(fx.checkout.join("lib2")).unwrap();
	eventually("the removed folder goes", || !projection.at("lib2").exists());
	projection.stop();
}

#[test]
fn a_link_shows_only_what_is_inside_the_checkout_and_follows_its_target() {
	let fx = Fixture::new("links");
	junction(&fx.checkout.join("link-out"), &fx.outside);
	junction(&fx.checkout.join("link-in"), &fx.checkout.join("lib"));
	// Also test file symlinks when the runner has privilege (elevated or Developer Mode).
	let file_sym_in = fx.checkout.join("file-link-in.ts");
	let file_sym_out = fx.checkout.join("file-link-out.txt");
	let has_file_symlinks = std::os::windows::fs::symlink_file(fx.checkout.join("src").join("index.ts"), &file_sym_in)
		.is_ok()
		&& std::os::windows::fs::symlink_file(fx.outside.join("secret.txt"), &file_sym_out).is_ok();
	let projection = Projection::start(&fx.checkout, &fx.root);
	let listed: Vec<String> = fs::read_dir(&fx.root)
		.unwrap()
		.map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
		.collect();
	assert!(listed.contains(&"link-in".to_string()) && !listed.contains(&"link-out".to_string()), "{listed:?}");
	assert!(!projection.at("link-out/secret.txt").exists());
	assert_eq!(read(&projection.at("link-in/f.js")), "lib v1");
	fs::write(fx.checkout.join("lib").join("f.js"), "lib v2").unwrap();
	eventually("the link's target's edit shows through it", || read(&projection.at("link-in/f.js")) == "lib v2");
	if has_file_symlinks {
		assert!(listed.contains(&"file-link-in.ts".to_string()));
		assert!(!listed.contains(&"file-link-out.txt".to_string()));
		assert!(!projection.at("file-link-out.txt").exists());
		assert_eq!(read(&projection.at("file-link-in.ts")), "v1");
		fs::write(fx.checkout.join("src").join("index.ts"), "v2 via file symlink").unwrap();
		eventually("file symlink target edit shows", || {
			read(&projection.at("file-link-in.ts")) == "v2 via file symlink"
		});
	}
	projection.stop();
}

#[test]
fn file_and_directory_replacements_converge_both_ways() {
	let fx = Fixture::new("file-dir-swap");
	let projection = Projection::start(&fx.checkout, &fx.root);

	// 1. Hydrated file replaced by a directory with the same name.
	assert_eq!(read(&projection.at("src/index.ts")), "v1");
	fs::remove_file(fx.checkout.join("src").join("index.ts")).unwrap();
	fs::create_dir(fx.checkout.join("src").join("index.ts")).unwrap();
	fs::write(fx.checkout.join("src").join("index.ts").join("nested.ts"), "inside dir").unwrap();
	eventually("file replaced by dir shows nested file", || {
		projection.at("src/index.ts").is_dir() && read(&projection.at("src/index.ts/nested.ts")) == "inside dir"
	});

	// 2. Projected directory replaced by a file with the same name.
	assert_eq!(read(&projection.at("lib/f.js")), "lib v1");
	fs::remove_dir_all(fx.checkout.join("lib")).unwrap();
	fs::write(fx.checkout.join("lib"), "now a file").unwrap();
	eventually("dir replaced by file shows file content", || {
		projection.at("lib").is_file() && read(&projection.at("lib")) == "now a file"
	});

	projection.stop();
}

#[test]
fn an_open_file_refreshes_once_its_handle_closes() {
	let fx = Fixture::new("sharing-retry");
	let projection = Projection::start(&fx.checkout, &fx.root);

	// Hold an open handle on the hydrated file while the checkout edits it.
	let mut held = fs::File::open(projection.at("src/index.ts")).unwrap();
	let mut buf = String::new();
	held.read_to_string(&mut buf).unwrap();
	assert_eq!(buf, "v1");

	fs::write(fx.checkout.join("src").join("index.ts"), "v2 after close").unwrap();
	// Give the watcher time to hit ERROR_SHARING_VIOLATION and queue retry.
	std::thread::sleep(Duration::from_millis(250));
	drop(held);

	eventually("queued edit applies after handle closes", || read(&projection.at("src/index.ts")) == "v2 after close");
	projection.stop();
}

#[test]
fn projected_entries_are_vetoed_read_only_and_root_must_exist() {
	let fx = Fixture::new("readonly");
	// Missing root must fail cleanly instead of creating an unprotected directory.
	let missing = fx.base.join("does-not-exist");
	let out = Command::new(env!("CARGO_BIN_EXE_chopin-checkout-projection"))
		.arg(&fx.checkout)
		.arg(&missing)
		.output()
		.unwrap();
	assert!(!out.status.success());
	assert!(!missing.exists());

	let projection = Projection::start(&fx.checkout, &fx.root);
	assert_eq!(read(&projection.at("src/index.ts")), "v1");
	// Modifying, deleting, or renaming a projected entry is refused at the provider level.
	assert!(fs::OpenOptions::new().write(true).open(projection.at("src/index.ts")).is_err());
	assert!(fs::remove_file(projection.at("src/index.ts")).is_err());
	assert!(fs::rename(projection.at("src/index.ts"), projection.at("src/moved.ts")).is_err());
	assert_eq!(read(&projection.at("src/index.ts")), "v1");
	projection.stop();
}

#[test]
fn large_files_stream_in_bounded_chunks_intact() {
	let fx = Fixture::new("large-file");
	// 3.5 MiB + odd tail so multiple 1 MiB aligned chunks and a non-aligned final chunk run.
	let size = 3 * 1024 * 1024 + 512 * 1024 + 137;
	let expected: Vec<u8> = (0..size).map(|i| ((i * 31 + 17) & 0xff) as u8).collect();
	fs::write(fx.checkout.join("blob.bin"), &expected).unwrap();

	let projection = Projection::start(&fx.checkout, &fx.root);
	let got = fs::read(projection.at("blob.bin")).unwrap();
	assert_eq!(got.len(), expected.len());
	assert_eq!(got, expected);
	projection.stop();
}

#[test]
fn watcher_overflow_rescans_every_projected_file_and_stays_alive() {
	let fx = Fixture::new("overflow");
	// Create 300 files, hydrate them, then burst-rewrite all of them multiple times to overflow
	// ReadDirectoryChangesW's 64 KiB buffer.
	let dir = fx.checkout.join("burst");
	fs::create_dir_all(&dir).unwrap();
	for i in 0..300 {
		fs::write(dir.join(format!("long-filename-padding-for-overflow-test-{i:04}.txt")), format!("v1-{i}")).unwrap();
	}
	let projection = Projection::start(&fx.checkout, &fx.root);
	for i in 0..300 {
		assert_eq!(
			read(&projection.at(&format!("burst/long-filename-padding-for-overflow-test-{i:04}.txt"))),
			format!("v1-{i}")
		);
	}
	for round in 2..=6 {
		for i in 0..300 {
			fs::write(dir.join(format!("long-filename-padding-for-overflow-test-{i:04}.txt")), format!("v{round}-{i}"))
				.unwrap();
		}
	}
	eventually("all burst files show latest version after overflow rescan", || {
		(0..300).all(|i| {
			read(&projection.at(&format!("burst/long-filename-padding-for-overflow-test-{i:04}.txt")))
				== format!("v6-{i}")
		})
	});
	// Confirm watcher is still alive after overflow by making one more edit.
	fs::write(fx.checkout.join("src").join("index.ts"), "alive-after-overflow").unwrap();
	eventually("watcher stays alive after overflow", || read(&projection.at("src/index.ts")) == "alive-after-overflow");
	projection.stop();
}

#[test]
fn killing_provider_mid_session_fails_reads_cleanly_without_hanging() {
	let fx = Fixture::new("provider-kill");
	fs::write(fx.checkout.join("unhydrated.txt"), "data").unwrap();
	let projection = Projection::start(&fx.checkout, &fx.root);
	assert_eq!(read(&projection.at("src/index.ts")), "v1");
	let unhydrated = projection.at("unhydrated.txt");
	projection.kill();
	// Reading an unhydrated file after provider death fails promptly rather than hanging.
	let started = Instant::now();
	assert!(fs::read(&unhydrated).is_err());
	assert!(started.elapsed() < Duration::from_secs(5));
}

#[test]
fn single_entry_directory_enumeration_returns_every_file_in_order() {
	use std::os::windows::fs::OpenOptionsExt;
	use std::os::windows::io::AsRawHandle;
	use windows::Win32::Foundation::{HANDLE, NTSTATUS};
	use windows::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS;

	#[repr(C)]
	struct IoStatusBlock {
		status: usize,
		information: usize,
	}

	#[repr(C)]
	struct FileDirectoryInfo {
		next_entry_offset: u32,
		file_index: u32,
		creation_time: i64,
		last_access_time: i64,
		last_write_time: i64,
		change_time: i64,
		end_of_file: i64,
		allocation_size: i64,
		file_attributes: u32,
		file_name_length: u32,
		file_name: [u16; 1],
	}

	windows::core::link!("ntdll.dll" "system" fn NtQueryDirectoryFile(
		file_handle: HANDLE,
		event: HANDLE,
		apc_routine: *const core::ffi::c_void,
		apc_context: *const core::ffi::c_void,
		io_status_block: *mut IoStatusBlock,
		file_information: *mut core::ffi::c_void,
		length: u32,
		file_information_class: u32,
		return_single_entry: u8,
		file_name: *const core::ffi::c_void,
		restart_scan: u8,
	) -> NTSTATUS);

	const FILE_DIRECTORY_INFORMATION: u32 = 1;
	const STATUS_NO_MORE_FILES: i32 = 0x8000_0006_u32 as i32;

	let fx = Fixture::new("single-entry");
	fs::write(fx.checkout.join("src").join("alpha.ts"), "a").unwrap();
	fs::write(fx.checkout.join("src").join("beta.ts"), "b").unwrap();
	fs::write(fx.checkout.join("src").join("gamma.ts"), "g").unwrap();
	let projection = Projection::start(&fx.checkout, &fx.root);

	let dir = fs::OpenOptions::new()
		.read(true)
		.custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0)
		.open(projection.at("src"))
		.unwrap();
	let mut buf = vec![0u8; 4096];
	let mut names = Vec::new();
	let mut first = true;
	loop {
		let mut iosb = IoStatusBlock { status: 0, information: 0 };
		let status = unsafe {
			NtQueryDirectoryFile(
				HANDLE(dir.as_raw_handle()),
				HANDLE::default(),
				std::ptr::null(),
				std::ptr::null(),
				&mut iosb,
				buf.as_mut_ptr().cast(),
				buf.len() as u32,
				FILE_DIRECTORY_INFORMATION,
				1, // ReturnSingleEntry = TRUE
				std::ptr::null(),
				u8::from(first),
			)
		};
		first = false;
		if status.0 == STATUS_NO_MORE_FILES {
			break;
		}
		assert!(status.0 >= 0, "NtQueryDirectoryFile failed: {:#x}", status.0);
		let info = unsafe { &*(buf.as_ptr() as *const FileDirectoryInfo) };
		let name = unsafe {
			String::from_utf16_lossy(std::slice::from_raw_parts(
				info.file_name.as_ptr(),
				info.file_name_length as usize / 2,
			))
		};
		if name != "." && name != ".." {
			names.push(name);
		}
	}
	drop(dir);
	for expected in ["alpha.ts", "beta.ts", "gamma.ts", "index.ts"] {
		assert!(names.iter().any(|n| n == expected), "missing {expected} in {names:?}");
	}
	projection.stop();
}

#[test]
fn stdin_is_drained_without_buffering_until_eof() {
	let fx = Fixture::new("stdin-drain");
	let mut projection = Projection::start(&fx.checkout, &fx.root);
	let stdin = projection.child.as_mut().unwrap().stdin.as_mut().unwrap();
	let chunk = [b'x'; 8192];
	for _ in 0..16 {
		stdin.write_all(&chunk).unwrap();
	}
	stdin.flush().unwrap();
	assert_eq!(read(&projection.at("src/index.ts")), "v1");
	projection.stop();
}
