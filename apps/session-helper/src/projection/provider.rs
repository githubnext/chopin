//! The ProjFS provider: callbacks that answer from the checkout, and a watcher that keeps what was
//! projected fresh. Every path it is asked about is opened, links followed, and refused unless the
//! file it opened is inside the checkout; what it answers comes from that same open file, so a link
//! changed meanwhile can't lead it outside.

use std::collections::{BTreeMap, HashMap};
use std::ffi::OsString;
use std::fs::File;
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::sync::{mpsc, Mutex, OnceLock};

use windows::core::{GUID, HRESULT, PCWSTR};
use windows::Win32::Foundation::{
	CloseHandle, ERROR_ACCESS_DENIED, ERROR_DIR_NOT_EMPTY, ERROR_FILE_NOT_FOUND, ERROR_HANDLE_EOF,
	ERROR_INSUFFICIENT_BUFFER, ERROR_IO_PENDING, ERROR_LOCK_VIOLATION, ERROR_NOTIFY_ENUM_DIR, ERROR_OPERATION_ABORTED,
	ERROR_PATH_NOT_FOUND, ERROR_READ_FAULT, ERROR_SHARING_VIOLATION, E_OUTOFMEMORY, HANDLE, S_OK, WAIT_OBJECT_0,
	WAIT_TIMEOUT,
};
use windows::Win32::Storage::FileSystem::{
	CreateFileW, FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx, GetFinalPathNameByHandleW,
	ReadDirectoryChangesW, BY_HANDLE_FILE_INFORMATION, FILE_ACTION_ADDED, FILE_ACTION_RENAMED_NEW_NAME,
	FILE_ATTRIBUTE_DIRECTORY, FILE_BASIC_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OVERLAPPED, FILE_LIST_DIRECTORY,
	FILE_NAME_NORMALIZED, FILE_NOTIFY_CHANGE_ATTRIBUTES, FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME,
	FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SIZE, FILE_NOTIFY_INFORMATION, FILE_SHARE_DELETE,
	FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows::Win32::Storage::ProjectedFileSystem::*;
use windows::Win32::System::Threading::{CreateEventW, ResetEvent, SetEvent, WaitForMultipleObjects, INFINITE};
use windows::Win32::System::IO::{CancelIoEx, GetOverlappedResult, OVERLAPPED};

use crate::paths::{inside, under};

/// Maximum aligned chunk streamed per `PrjWriteFileData` call (1 MiB).
const MAX_CHUNK_BYTES: u32 = 1024 * 1024;
/// How often pending refreshes (blocked by an open file handle) are retried while non-empty.
const RETRY_WAIT_MS: u32 = 100;

struct Enumeration {
	entries: Vec<(Vec<u16>, PRJ_FILE_BASIC_INFO)>,
	next: usize,
	pattern: Option<Vec<u16>>,
}

#[derive(Clone)]
struct KnownEntry {
	name: Vec<u16>,
	is_dir: bool,
	/// Folded checkout target path when this projected path came through a link to another path.
	alias_of: Option<String>,
}

#[derive(Default)]
struct Track {
	/// Every path given a placeholder, keyed by folded projected path.
	known: BTreeMap<String, KnownEntry>,
	/// Folded checkout path -> projected paths (folded -> UTF-16) whose content came from it through
	/// a link. Pruned whenever the projected path is forgotten or its target changes.
	aliases: BTreeMap<String, BTreeMap<String, Vec<u16>>>,
	/// Projected paths whose update/delete failed with a retryable error (e.g. open file handle).
	pending: BTreeMap<String, Vec<u16>>,
}

impl Track {
	fn note(&mut self, name: &[u16], from: &[u16], is_dir: bool) {
		let key = fold(name);
		let from_key = fold(from);
		let new_alias = (from_key != key).then_some(from_key);
		let old_target =
			self.known.get(&key).and_then(|prev| (prev.alias_of != new_alias).then(|| prev.alias_of.clone()).flatten());
		if let Some(old_target) = old_target {
			self.remove_alias(&old_target, &key);
		}
		if let Some(target) = &new_alias {
			self.aliases.entry(target.clone()).or_default().insert(key.clone(), name.to_vec());
		}
		self.known.insert(key, KnownEntry { name: name.to_vec(), is_dir, alias_of: new_alias });
	}

	fn forget(&mut self, name: &[u16]) {
		let key = fold(name);
		if let Some(old) = self.known.remove(&key) {
			if let Some(target) = old.alias_of {
				self.remove_alias(&target, &key);
			}
		}
		self.pending.remove(&key);
	}

	fn remove_alias(&mut self, target: &str, key: &str) {
		let empty = if let Some(set) = self.aliases.get_mut(target) {
			set.remove(key);
			set.is_empty()
		} else {
			false
		};
		if empty {
			self.aliases.remove(target);
		}
	}

	fn mark_pending(&mut self, name: &[u16]) {
		self.pending.insert(fold(name), name.to_vec());
	}

	fn clear_pending(&mut self, name: &[u16]) {
		self.pending.remove(&fold(name));
	}

	fn is_dir(&self, name: &[u16]) -> Option<bool> {
		self.known.get(&fold(name)).map(|entry| entry.is_dir)
	}

	fn has_pending(&self) -> bool {
		!self.pending.is_empty()
	}

	/// Pending paths, deepest first, so a child clears before its parent directory.
	fn pending_paths(&self) -> Vec<Vec<u16>> {
		self.pending.values().rev().cloned().collect()
	}

	fn paths_for_tree(&self, name: &[u16]) -> Vec<Vec<u16>> {
		let key = fold(name);
		let mut paths: Vec<Vec<u16>> = under_key(&self.known, &key).into_iter().map(|e| e.name).collect();
		if paths.last().is_none_or(|last| fold(last) != key) {
			paths.push(name.to_vec());
		}
		for linked in under_key(&self.aliases, &key) {
			paths.extend(linked.into_values());
		}
		paths
	}

	fn all_paths(&self) -> Vec<Vec<u16>> {
		let mut paths: Vec<Vec<u16>> = self.known.values().rev().map(|e| e.name.clone()).collect();
		for linked in self.aliases.values() {
			paths.extend(linked.values().cloned());
		}
		paths.extend(self.pending.values().rev().cloned());
		paths
	}
}

struct Provider {
	/// The checkout, with every link in its own path followed.
	source: PathBuf,
	enums: Mutex<HashMap<u128, Enumeration>>,
	track: Mutex<Track>,
	chunk_size: OnceLock<u32>,
}

static PROVIDER: OnceLock<Provider> = OnceLock::new();

fn provider() -> Option<&'static Provider> {
	PROVIDER.get()
}

struct OwnedHandle(HANDLE);
impl Drop for OwnedHandle {
	fn drop(&mut self) {
		if !self.0.is_invalid() {
			unsafe {
				let _ = CloseHandle(self.0);
			}
		}
	}
}

struct AlignedBuf(*mut core::ffi::c_void);
impl Drop for AlignedBuf {
	fn drop(&mut self) {
		if !self.0.is_null() {
			unsafe { PrjFreeAlignedBuffer(self.0) };
		}
	}
}

fn wide(text: &std::ffi::OsStr) -> Vec<u16> {
	text.encode_wide().chain(std::iter::once(0)).collect()
}

fn relative(name: PCWSTR) -> PathBuf {
	if name.is_null() {
		return PathBuf::new();
	}
	PathBuf::from(OsString::from_wide(unsafe { name.as_wide() }))
}

fn basic(meta: &std::fs::Metadata) -> PRJ_FILE_BASIC_INFO {
	PRJ_FILE_BASIC_INFO {
		IsDirectory: meta.is_dir(),
		FileSize: if meta.is_dir() { 0 } else { meta.len() as i64 },
		CreationTime: meta.creation_time() as i64,
		LastAccessTime: meta.last_access_time() as i64,
		LastWriteTime: meta.last_write_time() as i64,
		ChangeTime: meta.last_write_time() as i64,
		FileAttributes: meta.file_attributes(),
	}
}

/// Where an open file or folder is, every link on its way followed.
fn final_path(file: &File) -> Option<PathBuf> {
	let handle = HANDLE(file.as_raw_handle());
	let mut buffer = vec![0u16; 512];
	loop {
		let length = unsafe { GetFinalPathNameByHandleW(handle, &mut buffer, FILE_NAME_NORMALIZED) } as usize;
		match length {
			0 => return None,
			n if n < buffer.len() => return Some(PathBuf::from(OsString::from_wide(&buffer[..n]))),
			n => buffer.resize(n + 1, 0),
		}
	}
}

/// The checkout's `relative`, opened, if what it opened (links followed) is inside the checkout;
/// with where that is, relative to the checkout.
fn open_inside(relative: &Path) -> Option<(File, Vec<u16>)> {
	let source = &provider()?.source;
	let file = std::fs::OpenOptions::new()
		.read(true)
		.custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0)
		.open(under(source, relative)?)
		.ok()?;
	let opened = final_path(&file)?;
	let within = opened.strip_prefix(source).ok()?.as_os_str().encode_wide().collect();
	inside(source, &opened).then_some((file, within))
}

/// A path as Windows compares names: without case.
fn fold(name: &[u16]) -> String {
	String::from_utf16_lossy(name).to_lowercase()
}

/// Notes that `name` is projected, with its content from `from` in the checkout, which a link may
/// make another path.
fn note(name: &[u16], from: &[u16], is_dir: bool) {
	if let Some(p) = provider() {
		p.track.lock().unwrap_or_else(|e| e.into_inner()).note(name, from, is_dir);
	}
}

fn name_of(name: PCWSTR) -> Vec<u16> {
	if name.is_null() {
		return Vec::new();
	}
	unsafe { name.as_wide() }.to_vec()
}

fn not_found() -> HRESULT {
	HRESULT::from_win32(ERROR_FILE_NOT_FOUND.0)
}

unsafe extern "system" fn start_enum(data: *const PRJ_CALLBACK_DATA, id: *const GUID) -> HRESULT {
	let Some(p) = provider() else { return not_found() };
	let data = &*data;
	let asked = relative(data.FilePathName);
	let Some((folder, _)) = open_inside(&asked) else { return not_found() };
	let Some(dir) = final_path(&folder) else { return not_found() };
	let Ok(read) = std::fs::read_dir(&dir) else { return not_found() };
	// The folder is inside, so its entries are too, except a link, which is shown as what it leads to
	// and only if that is inside the checkout.
	let mut entries: Vec<(Vec<u16>, PRJ_FILE_BASIC_INFO)> = read
		.filter_map(|e| e.ok())
		.filter_map(|e| {
			let meta = if e.file_type().ok()?.is_symlink() {
				open_inside(&asked.join(e.file_name()))?.0.metadata().ok()?
			} else {
				e.metadata().ok()?
			};
			Some((wide(&e.file_name()), basic(&meta)))
		})
		.collect();
	entries.sort_by(|a, b| PrjFileNameCompare(PCWSTR(a.0.as_ptr()), PCWSTR(b.0.as_ptr())).cmp(&0));
	p.enums
		.lock()
		.unwrap_or_else(|e| e.into_inner())
		.insert((*id).to_u128(), Enumeration { entries, next: 0, pattern: None });
	S_OK
}

unsafe extern "system" fn end_enum(_data: *const PRJ_CALLBACK_DATA, id: *const GUID) -> HRESULT {
	if let Some(p) = provider() {
		p.enums.lock().unwrap_or_else(|e| e.into_inner()).remove(&(*id).to_u128());
	}
	S_OK
}

unsafe extern "system" fn get_enum(
	data: *const PRJ_CALLBACK_DATA,
	id: *const GUID,
	search: PCWSTR,
	handle: PRJ_DIR_ENTRY_BUFFER_HANDLE,
) -> HRESULT {
	let Some(p) = provider() else { return not_found() };
	let data = &*data;
	let mut enums = p.enums.lock().unwrap_or_else(|e| e.into_inner());
	let Some(en) = enums.get_mut(&(*id).to_u128()) else { return not_found() };
	if (data.Flags.0 & PRJ_CB_DATA_FLAG_ENUM_RESTART_SCAN.0) != 0 {
		en.next = 0;
		en.pattern = None;
	}
	if en.pattern.is_none() {
		let mut pattern: Vec<u16> = if search.is_null() { vec![] } else { search.as_wide().to_vec() };
		if pattern.is_empty() {
			pattern.push('*' as u16);
		}
		pattern.push(0);
		en.pattern = Some(pattern);
	}
	let pattern = en.pattern.as_ref().cloned().unwrap_or_else(|| vec!['*' as u16, 0]);
	let single = (data.Flags.0 & PRJ_CB_DATA_FLAG_ENUM_RETURN_SINGLE_ENTRY.0) != 0;
	let mut filled = 0;
	while en.next < en.entries.len() {
		let (name, info) = &en.entries[en.next];
		if PrjFileNameMatch(PCWSTR(name.as_ptr()), PCWSTR(pattern.as_ptr())) {
			if PrjFillDirEntryBuffer(PCWSTR(name.as_ptr()), Some(info), handle).is_err() {
				if filled == 0 {
					return HRESULT::from_win32(ERROR_INSUFFICIENT_BUFFER.0);
				}
				break;
			}
			filled += 1;
			en.next += 1;
			if single {
				break;
			}
		} else {
			en.next += 1;
		}
	}
	S_OK
}

/// Provider-level read-only veto: refuses in-place edits, deletes, renames, and hardlinks on
/// projected entries even if the caller holds write permission on the folder.
unsafe extern "system" fn notify(
	_callback_data: *const PRJ_CALLBACK_DATA,
	_is_directory: bool,
	notification: PRJ_NOTIFICATION,
	_destination_file_name: PCWSTR,
	_operation_parameters: *mut PRJ_NOTIFICATION_PARAMETERS,
) -> HRESULT {
	match notification {
		PRJ_NOTIFICATION_PRE_DELETE
		| PRJ_NOTIFICATION_PRE_RENAME
		| PRJ_NOTIFICATION_PRE_SET_HARDLINK
		| PRJ_NOTIFICATION_FILE_PRE_CONVERT_TO_FULL => HRESULT::from_win32(ERROR_ACCESS_DENIED.0),
		_ => S_OK,
	}
}

/// The placeholder of an open file. It names its content by which file it is (its volume and
/// index), when its data and its attributes last changed, and its size, since ProjFS refreshes a
/// placeholder only when that id differs, never by its times: a file replaced by another, or edited
/// keeping its size and last write time, is still refreshed.
fn placeholder(file: &File) -> Option<PRJ_PLACEHOLDER_INFO> {
	let handle = HANDLE(file.as_raw_handle());
	let mut times = FILE_BASIC_INFO::default();
	let mut which = BY_HANDLE_FILE_INFORMATION::default();
	unsafe {
		GetFileInformationByHandleEx(
			handle,
			FileBasicInfo,
			(&mut times as *mut FILE_BASIC_INFO).cast(),
			size_of::<FILE_BASIC_INFO>() as u32,
		)
		.ok()?;
		GetFileInformationByHandle(handle, &mut which).ok()?;
	}
	let directory = times.FileAttributes & FILE_ATTRIBUTE_DIRECTORY.0 != 0;
	let size = if directory { 0 } else { (u64::from(which.nFileSizeHigh) << 32) | u64::from(which.nFileSizeLow) };
	let index = (u64::from(which.nFileIndexHigh) << 32) | u64::from(which.nFileIndexLow);
	let mut info: PRJ_PLACEHOLDER_INFO = unsafe { std::mem::zeroed() };
	info.FileBasicInfo = PRJ_FILE_BASIC_INFO {
		IsDirectory: directory,
		FileSize: size as i64,
		CreationTime: times.CreationTime,
		LastAccessTime: times.LastAccessTime,
		LastWriteTime: times.LastWriteTime,
		ChangeTime: times.ChangeTime,
		FileAttributes: times.FileAttributes,
	};
	let id = &mut info.VersionInfo.ContentID;
	id[..8].copy_from_slice(&times.LastWriteTime.to_le_bytes());
	id[8..16].copy_from_slice(&times.ChangeTime.to_le_bytes());
	id[16..24].copy_from_slice(&size.to_le_bytes());
	id[24..28].copy_from_slice(&which.dwVolumeSerialNumber.to_le_bytes());
	id[28..36].copy_from_slice(&index.to_le_bytes());
	Some(info)
}

unsafe extern "system" fn get_placeholder(data: *const PRJ_CALLBACK_DATA) -> HRESULT {
	let data = &*data;
	let Some((file, from)) = open_inside(&relative(data.FilePathName)) else { return not_found() };
	let Some(info) = placeholder(&file) else { return not_found() };
	note(&name_of(data.FilePathName), &from, info.FileBasicInfo.IsDirectory);
	match PrjWritePlaceholderInfo(
		data.NamespaceVirtualizationContext,
		data.FilePathName,
		&info,
		size_of::<PRJ_PLACEHOLDER_INFO>() as u32,
	) {
		Ok(()) => S_OK,
		Err(e) => e.code(),
	}
}

unsafe extern "system" fn get_data(data: *const PRJ_CALLBACK_DATA, offset: u64, length: u32) -> HRESULT {
	let Some(p) = provider() else { return not_found() };
	let data = &*data;
	let Some((mut file, from)) = open_inside(&relative(data.FilePathName)) else { return not_found() };
	note(&name_of(data.FilePathName), &from, false);
	if length == 0 {
		return S_OK;
	}
	if let Err(err) = file.seek(SeekFrom::Start(offset)) {
		return io_error_hresult(&err);
	}
	let chunk_limit = *p.chunk_size.get().unwrap_or(&MAX_CHUNK_BYTES);
	let buf_len = length.min(chunk_limit) as usize;
	let buffer = AlignedBuf(PrjAllocateAlignedBuffer(data.NamespaceVirtualizationContext, buf_len));
	if buffer.0.is_null() {
		return E_OUTOFMEMORY;
	}
	let slice = std::slice::from_raw_parts_mut(buffer.0 as *mut u8, buf_len);
	let mut done = 0u32;
	while done < length {
		let want = (length - done).min(buf_len as u32) as usize;
		let mut read = 0usize;
		while read < want {
			match file.read(&mut slice[read..want]) {
				Ok(0) => return HRESULT::from_win32(ERROR_HANDLE_EOF.0),
				Ok(n) => read += n,
				Err(err) if err.kind() == ErrorKind::Interrupted => continue,
				Err(err) => return io_error_hresult(&err),
			}
		}
		if let Err(err) = PrjWriteFileData(
			data.NamespaceVirtualizationContext,
			&data.DataStreamId,
			buffer.0,
			offset + u64::from(done),
			want as u32,
		) {
			return err.code();
		}
		done += want as u32;
	}
	S_OK
}

fn io_error_hresult(err: &std::io::Error) -> HRESULT {
	let code = err.raw_os_error().filter(|&c| c > 0).map_or(ERROR_READ_FAULT.0, |c| c as u32);
	HRESULT::from_win32(code)
}

fn update_flags() -> PRJ_UPDATE_TYPES {
	PRJ_UPDATE_TYPES(
		PRJ_UPDATE_ALLOW_DIRTY_METADATA.0
			| PRJ_UPDATE_ALLOW_DIRTY_DATA.0
			| PRJ_UPDATE_ALLOW_TOMBSTONE.0
			| PRJ_UPDATE_ALLOW_READ_ONLY.0,
	)
}

fn is_not_found(err: &windows::core::Error) -> bool {
	let code = err.code();
	code == HRESULT::from_win32(ERROR_FILE_NOT_FOUND.0) || code == HRESULT::from_win32(ERROR_PATH_NOT_FOUND.0)
}

fn is_retryable(err: &windows::core::Error) -> bool {
	let code = err.code();
	code == HRESULT::from_win32(ERROR_SHARING_VIOLATION.0)
		|| code == HRESULT::from_win32(ERROR_LOCK_VIOLATION.0)
		|| code == HRESULT::from_win32(ERROR_ACCESS_DENIED.0)
		|| code == HRESULT::from_win32(ERROR_DIR_NOT_EMPTY.0)
}

fn delete_projected(context: PRJ_NAMESPACE_VIRTUALIZATION_CONTEXT, name: &[u16], terminated: &[u16]) {
	let Some(p) = provider() else { return };
	let mut cause = PRJ_UPDATE_FAILURE_CAUSES(0);
	let result = unsafe { PrjDeleteFile(context, PCWSTR(terminated.as_ptr()), Some(update_flags()), Some(&mut cause)) };
	match result {
		Ok(()) => {
			p.track.lock().unwrap_or_else(|e| e.into_inner()).forget(name);
			let _ = unsafe { PrjClearNegativePathCache(context, None) };
		}
		Err(ref err) if is_not_found(err) => {
			p.track.lock().unwrap_or_else(|e| e.into_inner()).forget(name);
		}
		Err(ref err) if is_retryable(err) => {
			p.track.lock().unwrap_or_else(|e| e.into_inner()).mark_pending(name);
		}
		Err(err) => {
			eprintln!("Couldn't delete projected path {} (non-retryable): {err}", String::from_utf16_lossy(name));
			p.track.lock().unwrap_or_else(|e| e.into_inner()).clear_pending(name);
		}
	}
}

/// Brings one projected path in line with the checkout: updated if it changed, deleted if it went
/// or switched between file and directory, and queued for retry if an open handle blocked it.
fn refresh(context: PRJ_NAMESPACE_VIRTUALIZATION_CONTEXT, name: &[u16]) {
	let Some(p) = provider() else { return };
	let mut terminated: Vec<u16> = name.to_vec();
	terminated.push(0);
	let prev_is_dir = p.track.lock().unwrap_or_else(|e| e.into_inner()).is_dir(name);
	let found = open_inside(&PathBuf::from(OsString::from_wide(name))).and_then(|(file, _)| placeholder(&file));
	let mut cause = PRJ_UPDATE_FAILURE_CAUSES(0);
	match found {
		Some(info) if info.FileBasicInfo.IsDirectory => {
			// File replaced by a directory: delete the old file placeholder/hydrated file so the next
			// access projects the new directory.
			if prev_is_dir == Some(false) {
				delete_projected(context, name, &terminated);
			} else {
				p.track.lock().unwrap_or_else(|e| e.into_inner()).clear_pending(name);
			}
		}
		Some(info) => {
			// Directory replaced by a file: delete the directory placeholder (its children were
			// refreshed deepest-first) so the next access projects the file.
			if prev_is_dir == Some(true) {
				delete_projected(context, name, &terminated);
				return;
			}
			let result = unsafe {
				PrjUpdateFileIfNeeded(
					context,
					PCWSTR(terminated.as_ptr()),
					&info,
					size_of::<PRJ_PLACEHOLDER_INFO>() as u32,
					Some(update_flags()),
					Some(&mut cause),
				)
			};
			match result {
				Ok(()) => {
					p.track.lock().unwrap_or_else(|e| e.into_inner()).clear_pending(name);
				}
				Err(ref err) if is_not_found(err) => {
					p.track.lock().unwrap_or_else(|e| e.into_inner()).clear_pending(name);
				}
				Err(ref err) if is_retryable(err) => {
					p.track.lock().unwrap_or_else(|e| e.into_inner()).mark_pending(name);
				}
				Err(_) => {
					// On-disk kind mismatch (e.g. a directory placeholder replaced by a file before it
					// was recorded in `known`): fall back to deleting the stale placeholder.
					delete_projected(context, name, &terminated);
				}
			}
		}
		None => delete_projected(context, name, &terminated),
	}
}

/// The values of `map` whose keys are `key` or under it, deepest first.
fn under_key<T: Clone>(map: &BTreeMap<String, T>, key: &str) -> Vec<T> {
	let folder = format!("{key}\\");
	let mut found: Vec<T> =
		map.range(folder.clone()..).take_while(|(k, _)| k.starts_with(&folder)).map(|(_, v)| v.clone()).collect();
	// A folder's key starts each of its children's, so it sorts before them: reversed, it comes after.
	found.reverse();
	found.extend(map.get(key).cloned());
	found
}

/// Brings `name` in line with the checkout, with everything projected under it, deepest first so a
/// folder that went goes after what it held, and everything projected through a link to any of
/// them. A file replaced by a rename over it, or a folder renamed or removed, is one Windows reports
/// for that name alone.
fn refresh_tree(context: PRJ_NAMESPACE_VIRTUALIZATION_CONTEXT, name: &[u16]) {
	let Some(p) = provider() else { return };
	let paths = p.track.lock().unwrap_or_else(|e| e.into_inner()).paths_for_tree(name);
	for path in paths {
		refresh(context, &path);
	}
}

/// Brings everything projected so far in line with the checkout, deepest first.
fn refresh_all(context: PRJ_NAMESPACE_VIRTUALIZATION_CONTEXT) -> usize {
	let Some(p) = provider() else { return 0 };
	let paths = p.track.lock().unwrap_or_else(|e| e.into_inner()).all_paths();
	for path in &paths {
		refresh(context, path);
	}
	paths.len()
}

fn retry_pending(context: PRJ_NAMESPACE_VIRTUALIZATION_CONTEXT) {
	let Some(p) = provider() else { return };
	let paths = p.track.lock().unwrap_or_else(|e| e.into_inner()).pending_paths();
	for path in paths {
		refresh(context, &path);
	}
}

fn rescan_overflow(context: PRJ_NAMESPACE_VIRTUALIZATION_CONTEXT) {
	let started = std::time::Instant::now();
	let _ = unsafe { PrjClearNegativePathCache(context, None) };
	let checked = refresh_all(context);
	eprintln!(
		"Windows dropped some of the checkout's changes, so all {checked} projected paths were checked again ({} ms).",
		started.elapsed().as_millis()
	);
}

fn is_overflow(err: &windows::core::Error) -> bool {
	err.code() == HRESULT::from_win32(ERROR_NOTIFY_ENUM_DIR.0)
}

fn arm_watch(
	dir: HANDLE,
	buffer: &mut [u32],
	overlapped: &mut OVERLAPPED,
	io_event: HANDLE,
) -> Result<bool, windows::core::Error> {
	unsafe {
		let _ = ResetEvent(io_event);
	}
	*overlapped = OVERLAPPED { hEvent: io_event, ..Default::default() };
	let res = unsafe {
		ReadDirectoryChangesW(
			dir,
			buffer.as_mut_ptr().cast(),
			std::mem::size_of_val(buffer) as u32,
			true,
			FILE_NOTIFY_CHANGE_FILE_NAME
				| FILE_NOTIFY_CHANGE_DIR_NAME
				| FILE_NOTIFY_CHANGE_ATTRIBUTES
				| FILE_NOTIFY_CHANGE_LAST_WRITE
				| FILE_NOTIFY_CHANGE_SIZE,
			None,
			Some(overlapped),
			None,
		)
	};
	match res {
		Ok(()) => Ok(false),
		Err(ref err) if err.code() == HRESULT::from_win32(ERROR_IO_PENDING.0) => Ok(false),
		Err(ref err) if is_overflow(err) => Ok(true),
		Err(err) => Err(err),
	}
}

/// Keeps what was projected fresh until `stop_event` is signaled. Opens the directory and arms the
/// first overlapped `ReadDirectoryChangesW` before sending `Ok(())` on `ready`, so changes made
/// immediately after startup are never missed, and exits cleanly before `PrjStopVirtualizing`.
fn watch(context_raw: usize, stop_event_raw: usize, ready: mpsc::Sender<Result<(), String>>) {
	let Some(p) = provider() else {
		let _ = ready.send(Err("The projection provider wasn't initialized.".into()));
		return;
	};
	let context = PRJ_NAMESPACE_VIRTUALIZATION_CONTEXT(context_raw as _);
	let stop_event = HANDLE(stop_event_raw as _);
	let source = p.source.clone();
	let dir = match unsafe {
		CreateFileW(
			PCWSTR(wide(source.as_os_str()).as_ptr()),
			FILE_LIST_DIRECTORY.0,
			FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
			None,
			OPEN_EXISTING,
			FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
			None,
		)
	} {
		Ok(handle) => OwnedHandle(handle),
		Err(err) => {
			let _ = ready.send(Err(format!("Couldn't watch {} for changes: {err}", source.display())));
			return;
		}
	};
	let io_event = match unsafe { CreateEventW(None, true, false, PCWSTR::null()) } {
		Ok(handle) => OwnedHandle(handle),
		Err(err) => {
			let _ = ready.send(Err(format!("Couldn't make the watcher event: {err}")));
			return;
		}
	};
	// ReadDirectoryChangesW requires a DWORD-aligned buffer.
	let mut buffer = vec![0u32; 16 * 1024];
	let mut overlapped = OVERLAPPED::default();
	let mut armed = match arm_watch(dir.0, &mut buffer, &mut overlapped, io_event.0) {
		Ok(overflowed) => {
			let _ = ready.send(Ok(()));
			if overflowed {
				rescan_overflow(context);
			}
			!overflowed
		}
		Err(err) => {
			let _ = ready.send(Err(format!("Couldn't start watching {} for changes: {err}", source.display())));
			return;
		}
	};
	let waits = [stop_event, io_event.0];
	loop {
		if !armed {
			match arm_watch(dir.0, &mut buffer, &mut overlapped, io_event.0) {
				Ok(true) => {
					rescan_overflow(context);
					continue;
				}
				Ok(false) => armed = true,
				Err(err) => {
					if unsafe { WaitForMultipleObjects(&[stop_event], false, 0) } == WAIT_OBJECT_0 {
						return;
					}
					eprintln!("Checkout watcher error on {}: {err}", source.display());
					rescan_overflow(context);
					std::thread::sleep(std::time::Duration::from_millis(100));
					continue;
				}
			}
		}
		let timeout =
			if p.track.lock().unwrap_or_else(|e| e.into_inner()).has_pending() { RETRY_WAIT_MS } else { INFINITE };
		let signaled = unsafe { WaitForMultipleObjects(&waits, false, timeout) };
		if signaled == WAIT_OBJECT_0 {
			// Stop requested: cancel pending overlapped I/O and drain completion before returning so
			// `overlapped` and `buffer` remain valid until the kernel finishes cancellation.
			unsafe {
				let _ = CancelIoEx(dir.0, Some(&overlapped));
				let mut transferred = 0u32;
				let _ = GetOverlappedResult(dir.0, &overlapped, &mut transferred, true);
			}
			return;
		}
		if signaled == WAIT_TIMEOUT {
			retry_pending(context);
			continue;
		}
		if signaled.0 != WAIT_OBJECT_0.0 + 1 {
			unsafe {
				let _ = CancelIoEx(dir.0, Some(&overlapped));
				let mut transferred = 0u32;
				let _ = GetOverlappedResult(dir.0, &overlapped, &mut transferred, true);
			}
			return;
		}
		armed = false;
		let mut returned = 0u32;
		match unsafe { GetOverlappedResult(dir.0, &overlapped, &mut returned, false) } {
			Err(ref err) if err.code() == HRESULT::from_win32(ERROR_OPERATION_ABORTED.0) => return,
			Err(ref err) if is_overflow(err) => {
				rescan_overflow(context);
				continue;
			}
			Err(err) => {
				eprintln!("Checkout watcher read error on {}: {err}", source.display());
				rescan_overflow(context);
				continue;
			}
			Ok(()) => {}
		}
		if returned == 0 {
			rescan_overflow(context);
			continue;
		}
		let bytes = buffer.as_ptr().cast::<u8>();
		let mut offset = 0usize;
		loop {
			if offset + size_of::<FILE_NOTIFY_INFORMATION>() > returned as usize {
				break;
			}
			let info = unsafe { &*(bytes.add(offset) as *const FILE_NOTIFY_INFORMATION) };
			let name_len = info.FileNameLength as usize / 2;
			let name = unsafe { std::slice::from_raw_parts(info.FileName.as_ptr(), name_len) };
			if info.Action == FILE_ACTION_ADDED || info.Action == FILE_ACTION_RENAMED_NEW_NAME {
				let _ = unsafe { PrjClearNegativePathCache(context, None) };
			}
			refresh_tree(context, name);
			if info.NextEntryOffset == 0 {
				break;
			}
			offset += info.NextEntryOffset as usize;
		}
		retry_pending(context);
	}
}

/// Projects `checkout` into `root` (which must already exist, sealed by the caller) until stdin
/// closes.
pub fn serve(checkout: &Path, root: &Path) -> Result<(), String> {
	let source =
		std::fs::canonicalize(checkout).map_err(|e| format!("Can't read the checkout {}: {e}", checkout.display()))?;
	let root_meta = std::fs::metadata(root)
		.map_err(|e| format!("The projection root {} must exist beforehand: {e}", root.display()))?;
	if !root_meta.is_dir() {
		return Err(format!("The projection root {} isn't a directory.", root.display()));
	}
	let root_w = wide(root.as_os_str());
	let instance = GUID::new().map_err(|e| format!("Can't make an id for the projection: {e}"))?;
	// A root marked before keeps its instance; marking it again fails, which is fine.
	let _ = unsafe { PrjMarkDirectoryAsPlaceholder(PCWSTR(root_w.as_ptr()), PCWSTR::null(), None, &instance) };
	if PROVIDER
		.set(Provider { source, enums: Mutex::default(), track: Mutex::default(), chunk_size: OnceLock::new() })
		.is_err()
	{
		return Err("The projection started twice.".into());
	}
	let callbacks = PRJ_CALLBACKS {
		StartDirectoryEnumerationCallback: Some(start_enum),
		EndDirectoryEnumerationCallback: Some(end_enum),
		GetDirectoryEnumerationCallback: Some(get_enum),
		GetPlaceholderInfoCallback: Some(get_placeholder),
		GetFileDataCallback: Some(get_data),
		QueryFileNameCallback: None,
		NotificationCallback: Some(notify),
		CancelCommandCallback: None,
	};
	let empty = wide(std::ffi::OsStr::new(""));
	let mut mappings = [PRJ_NOTIFICATION_MAPPING {
		NotificationBitMask: PRJ_NOTIFY_PRE_DELETE
			| PRJ_NOTIFY_PRE_RENAME
			| PRJ_NOTIFY_PRE_SET_HARDLINK
			| PRJ_NOTIFY_FILE_PRE_CONVERT_TO_FULL,
		NotificationRoot: PCWSTR(empty.as_ptr()),
	}];
	let options = PRJ_STARTVIRTUALIZING_OPTIONS {
		Flags: PRJ_FLAG_NONE,
		PoolThreadCount: 0,
		ConcurrentThreadCount: 0,
		NotificationMappings: mappings.as_mut_ptr(),
		NotificationMappingsCount: mappings.len() as u32,
	};
	let context =
		unsafe { PrjStartVirtualizing(PCWSTR(root_w.as_ptr()), &callbacks, None, Some(&options)) }.map_err(|e| {
			format!("Windows couldn't project the checkout (is the Projected File System feature on?): {e}")
		})?;
	let mut instance_info = PRJ_VIRTUALIZATION_INSTANCE_INFO::default();
	let alignment = if unsafe { PrjGetVirtualizationInstanceInfo(context, &mut instance_info) }.is_ok()
		&& instance_info.WriteAlignment > 0
	{
		instance_info.WriteAlignment
	} else {
		4096
	};
	let chunk = (MAX_CHUNK_BYTES / alignment).max(1) * alignment;
	if let Some(p) = provider() {
		let _ = p.chunk_size.set(chunk);
	}
	let stop_event = match unsafe { CreateEventW(None, true, false, PCWSTR::null()) } {
		Ok(handle) => OwnedHandle(handle),
		Err(err) => {
			unsafe { PrjStopVirtualizing(context) };
			return Err(format!("Couldn't make the stop event: {err}"));
		}
	};
	let (ready_tx, ready_rx) = mpsc::channel();
	let context_raw = context.0 as usize;
	let stop_raw = stop_event.0 .0 as usize;
	let watcher = match std::thread::Builder::new()
		.name("projection-watch".into())
		.spawn(move || watch(context_raw, stop_raw, ready_tx))
	{
		Ok(handle) => handle,
		Err(err) => {
			unsafe { PrjStopVirtualizing(context) };
			return Err(format!("Couldn't start the checkout watcher: {err}"));
		}
	};
	match ready_rx.recv() {
		Ok(Ok(())) => {}
		Ok(Err(err)) => {
			let _ = watcher.join();
			unsafe { PrjStopVirtualizing(context) };
			return Err(err);
		}
		Err(_) => {
			let _ = watcher.join();
			unsafe { PrjStopVirtualizing(context) };
			return Err("The checkout watcher exited before it was ready.".into());
		}
	}
	println!("projecting");
	let _ = std::io::stdout().flush();
	// Drain stdin with a fixed stack buffer until the connector closes it.
	let mut drain = [0u8; 256];
	let mut stdin = std::io::stdin().lock();
	while let Ok(n) = stdin.read(&mut drain) {
		if n == 0 {
			break;
		}
	}
	// Stop and join the watcher before `PrjStopVirtualizing` so no callback uses a stopped context.
	unsafe {
		let _ = SetEvent(stop_event.0);
	}
	let _ = watcher.join();
	unsafe { PrjStopVirtualizing(context) };
	Ok(())
}

#[cfg(test)]
mod tests {
	use super::*;

	fn u16s(s: &str) -> Vec<u16> {
		s.encode_utf16().collect()
	}

	#[test]
	fn track_prunes_aliases_on_forget_and_retarget() {
		let mut track = Track::default();
		track.note(&u16s("link\\f.js"), &u16s("lib\\f.js"), false);
		assert_eq!(track.aliases.len(), 1);
		assert_eq!(track.is_dir(&u16s("link\\f.js")), Some(false));

		// Retargeting moves the alias and removes the empty old target key.
		track.note(&u16s("link\\f.js"), &u16s("other\\f.js"), false);
		assert!(!track.aliases.contains_key("lib\\f.js"));
		assert!(track.aliases.contains_key("other\\f.js"));

		// Forgetting removes the path from both known and aliases.
		track.forget(&u16s("link\\f.js"));
		assert!(track.known.is_empty());
		assert!(track.aliases.is_empty());
	}

	#[test]
	fn track_orders_pending_paths_deepest_first() {
		let mut track = Track::default();
		track.mark_pending(&u16s("dir"));
		track.mark_pending(&u16s("dir\\sub\\file.txt"));
		let ordered: Vec<String> = track.pending_paths().into_iter().map(|p| String::from_utf16_lossy(&p)).collect();
		assert_eq!(ordered, ["dir\\sub\\file.txt", "dir"]);
	}
}
