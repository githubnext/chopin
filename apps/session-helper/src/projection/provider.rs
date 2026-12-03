//! The ProjFS provider: callbacks that answer from the checkout, and a watcher that keeps what was
//! projected fresh. Every path it is asked about is resolved, links followed, and refused unless it
//! leads inside the checkout.

use std::collections::HashMap;
use std::ffi::OsString;
use std::io::Read;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use windows::core::{GUID, HRESULT, PCWSTR};
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_INSUFFICIENT_BUFFER, E_OUTOFMEMORY, S_OK};
use windows::Win32::Storage::FileSystem::{
	CreateFileW, ReadDirectoryChangesW, FILE_ACTION_ADDED, FILE_ACTION_MODIFIED, FILE_ACTION_REMOVED,
	FILE_ACTION_RENAMED_NEW_NAME, FILE_ACTION_RENAMED_OLD_NAME, FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY,
	FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME, FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SIZE,
	FILE_NOTIFY_INFORMATION, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
};
use windows::Win32::Storage::ProjectedFileSystem::*;

use crate::paths::{inside, under};

struct Enumeration {
	entries: Vec<(Vec<u16>, PRJ_FILE_BASIC_INFO)>,
	next: usize,
	pattern: Option<Vec<u16>>,
}

struct Provider {
	/// The checkout, with every link in its own path followed.
	source: PathBuf,
	enums: Mutex<HashMap<u128, Enumeration>>,
	context: OnceLock<usize>,
}

static PROVIDER: OnceLock<Provider> = OnceLock::new();

fn provider() -> &'static Provider {
	PROVIDER.get().unwrap()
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

/// The checkout path ProjFS asks about, if it, links followed, is inside the checkout.
fn resolve(name: PCWSTR) -> Option<PathBuf> {
	let source = &provider().source;
	let path = under(source, &relative(name))?;
	let resolved = std::fs::canonicalize(&path).ok()?;
	inside(source, &resolved).then_some(resolved)
}

fn not_found() -> HRESULT {
	HRESULT::from_win32(ERROR_FILE_NOT_FOUND.0)
}

unsafe extern "system" fn start_enum(data: *const PRJ_CALLBACK_DATA, id: *const GUID) -> HRESULT {
	let data = &*data;
	let Some(dir) = resolve(data.FilePathName) else { return not_found() };
	let Ok(read) = std::fs::read_dir(&dir) else { return not_found() };
	let source = &provider().source;
	// A link is shown as what it leads to, and only if that is inside the checkout.
	let mut entries: Vec<(Vec<u16>, PRJ_FILE_BASIC_INFO)> = read
		.filter_map(|e| e.ok())
		.filter_map(|e| {
			let resolved = std::fs::canonicalize(e.path()).ok()?;
			inside(source, &resolved).then_some(())?;
			Some((wide(&e.file_name()), basic(&std::fs::metadata(&resolved).ok()?)))
		})
		.collect();
	entries.sort_by(|a, b| PrjFileNameCompare(PCWSTR(a.0.as_ptr()), PCWSTR(b.0.as_ptr())).cmp(&0));
	provider().enums.lock().unwrap().insert((*id).to_u128(), Enumeration { entries, next: 0, pattern: None });
	S_OK
}

unsafe extern "system" fn end_enum(_data: *const PRJ_CALLBACK_DATA, id: *const GUID) -> HRESULT {
	provider().enums.lock().unwrap().remove(&(*id).to_u128());
	S_OK
}

unsafe extern "system" fn get_enum(
	data: *const PRJ_CALLBACK_DATA,
	id: *const GUID,
	search: PCWSTR,
	handle: PRJ_DIR_ENTRY_BUFFER_HANDLE,
) -> HRESULT {
	let data = &*data;
	let mut enums = provider().enums.lock().unwrap();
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
	let pattern = en.pattern.clone().unwrap();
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
		}
		en.next += 1;
	}
	S_OK
}

/// A placeholder names its content by the source's last write and size, so an update with other
/// content is one ProjFS acts on (it compares this id, not the file's times).
fn placeholder(meta: &std::fs::Metadata) -> PRJ_PLACEHOLDER_INFO {
	let mut info: PRJ_PLACEHOLDER_INFO = unsafe { std::mem::zeroed() };
	info.FileBasicInfo = basic(meta);
	info.VersionInfo.ContentID[..8].copy_from_slice(&meta.last_write_time().to_le_bytes());
	info.VersionInfo.ContentID[8..16].copy_from_slice(&meta.len().to_le_bytes());
	info
}

unsafe extern "system" fn get_placeholder(data: *const PRJ_CALLBACK_DATA) -> HRESULT {
	let data = &*data;
	let Some(path) = resolve(data.FilePathName) else { return not_found() };
	let Ok(meta) = std::fs::metadata(&path) else { return not_found() };
	let info = placeholder(&meta);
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
	let data = &*data;
	let Some(path) = resolve(data.FilePathName) else { return not_found() };
	let Ok(mut file) = std::fs::File::open(&path) else { return not_found() };
	use std::io::{Seek, SeekFrom};
	if file.seek(SeekFrom::Start(offset)).is_err() {
		return not_found();
	}
	let buffer = PrjAllocateAlignedBuffer(data.NamespaceVirtualizationContext, length as usize);
	if buffer.is_null() {
		return E_OUTOFMEMORY;
	}
	let slice = std::slice::from_raw_parts_mut(buffer as *mut u8, length as usize);
	let mut read = 0;
	while read < slice.len() {
		match file.read(&mut slice[read..]) {
			Ok(0) => break,
			Ok(n) => read += n,
			Err(_) => break,
		}
	}
	let result = PrjWriteFileData(data.NamespaceVirtualizationContext, &data.DataStreamId, buffer, offset, read as u32);
	PrjFreeAlignedBuffer(buffer);
	match result {
		Ok(()) => S_OK,
		Err(e) => e.code(),
	}
}

fn update_flags() -> PRJ_UPDATE_TYPES {
	PRJ_UPDATE_TYPES(
		PRJ_UPDATE_ALLOW_DIRTY_METADATA.0
			| PRJ_UPDATE_ALLOW_DIRTY_DATA.0
			| PRJ_UPDATE_ALLOW_TOMBSTONE.0
			| PRJ_UPDATE_ALLOW_READ_ONLY.0,
	)
}

/// Brings one projected path in line with the checkout: updated if it changed, gone if it went.
fn refresh(context: PRJ_NAMESPACE_VIRTUALIZATION_CONTEXT, relative_name: &[u16]) {
	let mut name: Vec<u16> = relative_name.to_vec();
	name.push(0);
	let rel = PathBuf::from(OsString::from_wide(relative_name));
	let found = under(&provider().source, &rel)
		.and_then(|path| std::fs::canonicalize(path).ok())
		.filter(|resolved| inside(&provider().source, resolved))
		.and_then(|resolved| std::fs::metadata(resolved).ok());
	let mut cause = PRJ_UPDATE_FAILURE_CAUSES(0);
	unsafe {
		match found {
			Some(meta) if !meta.is_dir() => {
				let info = placeholder(&meta);
				let _ = PrjUpdateFileIfNeeded(
					context,
					PCWSTR(name.as_ptr()),
					&info,
					size_of::<PRJ_PLACEHOLDER_INFO>() as u32,
					Some(update_flags()),
					Some(&mut cause),
				);
			}
			Some(_) => {}
			None => {
				let _ = PrjDeleteFile(context, PCWSTR(name.as_ptr()), Some(update_flags()), Some(&mut cause));
			}
		}
	}
}

/// Every file of `root` that is on disk (projected so far), relative to it: what a full rescan
/// checks against the checkout. The provider's own reads of its root aren't projected.
fn on_disk(root: &Path, under_root: &Path, found: &mut Vec<Vec<u16>>) {
	let Ok(entries) = std::fs::read_dir(root.join(under_root)) else { return };
	for entry in entries.flatten() {
		let rel = under_root.join(entry.file_name());
		if entry.file_type().is_ok_and(|t| t.is_dir()) {
			on_disk(root, &rel, found);
		}
		found.push(rel.as_os_str().encode_wide().collect());
	}
}

/// Keeps what was projected fresh: a changed file is turned back into a placeholder, so the next
/// read asks again; a removed one goes; a new one is found by the next enumeration. When Windows
/// drops changes (its buffer overflowed), everything projected so far is checked again.
fn watch(root: PathBuf) {
	let Some(context) = provider().context.get().map(|c| PRJ_NAMESPACE_VIRTUALIZATION_CONTEXT(*c as _)) else { return };
	let source = provider().source.clone();
	let Ok(dir) = (unsafe {
		CreateFileW(
			PCWSTR(wide(source.as_os_str()).as_ptr()),
			FILE_LIST_DIRECTORY.0,
			FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
			None,
			OPEN_EXISTING,
			FILE_FLAG_BACKUP_SEMANTICS,
			None,
		)
	}) else {
		eprintln!("Couldn't watch {} for changes.", source.display());
		return;
	};
	let mut buffer = vec![0u8; 64 * 1024];
	loop {
		let mut returned = 0u32;
		let read = unsafe {
			ReadDirectoryChangesW(
				dir,
				buffer.as_mut_ptr().cast(),
				buffer.len() as u32,
				true,
				FILE_NOTIFY_CHANGE_FILE_NAME
					| FILE_NOTIFY_CHANGE_DIR_NAME
					| FILE_NOTIFY_CHANGE_LAST_WRITE
					| FILE_NOTIFY_CHANGE_SIZE,
				Some(&mut returned),
				None,
				None,
			)
		};
		if read.is_err() {
			return;
		}
		if returned == 0 {
			let mut projected = Vec::new();
			on_disk(&root, Path::new(""), &mut projected);
			for name in projected {
				refresh(context, &name);
			}
			let _ = unsafe { PrjClearNegativePathCache(context, None) };
			continue;
		}
		let mut offset = 0usize;
		loop {
			let info = unsafe { &*(buffer.as_ptr().add(offset) as *const FILE_NOTIFY_INFORMATION) };
			let name = unsafe { std::slice::from_raw_parts(info.FileName.as_ptr(), info.FileNameLength as usize / 2) };
			match info.Action {
				a if a == FILE_ACTION_ADDED || a == FILE_ACTION_RENAMED_NEW_NAME => {
					let _ = unsafe { PrjClearNegativePathCache(context, None) };
				}
				a if a == FILE_ACTION_MODIFIED || a == FILE_ACTION_REMOVED || a == FILE_ACTION_RENAMED_OLD_NAME => {
					refresh(context, name);
				}
				_ => {}
			}
			if info.NextEntryOffset == 0 {
				break;
			}
			offset += info.NextEntryOffset as usize;
		}
	}
}

/// Projects `checkout` into `root` until stdin closes.
pub fn serve(checkout: &Path, root: &Path) -> Result<(), String> {
	let source =
		std::fs::canonicalize(checkout).map_err(|e| format!("Can't read the checkout {}: {e}", checkout.display()))?;
	std::fs::create_dir_all(root).map_err(|e| format!("Can't make {}: {e}", root.display()))?;
	let root_w = wide(root.as_os_str());
	let instance = GUID::from_u128(
		std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(1),
	);
	// A root marked before keeps its instance; marking it again fails, which is fine.
	let _ = unsafe { PrjMarkDirectoryAsPlaceholder(PCWSTR(root_w.as_ptr()), PCWSTR::null(), None, &instance) };
	if PROVIDER.set(Provider { source, enums: Mutex::default(), context: OnceLock::new() }).is_err() {
		return Err("The projection started twice.".into());
	}
	let callbacks = PRJ_CALLBACKS {
		StartDirectoryEnumerationCallback: Some(start_enum),
		EndDirectoryEnumerationCallback: Some(end_enum),
		GetDirectoryEnumerationCallback: Some(get_enum),
		GetPlaceholderInfoCallback: Some(get_placeholder),
		GetFileDataCallback: Some(get_data),
		QueryFileNameCallback: None,
		NotificationCallback: None,
		CancelCommandCallback: None,
	};
	let context = unsafe { PrjStartVirtualizing(PCWSTR(root_w.as_ptr()), &callbacks, None, None) }.map_err(|e| {
		format!("Windows couldn't project the checkout (is the Projected File System feature on?): {e}")
	})?;
	let _ = provider().context.set(context.0 as usize);
	println!("projecting");
	let watched = root.to_path_buf();
	std::thread::spawn(move || watch(watched));
	let mut rest = Vec::new();
	let _ = std::io::stdin().read_to_end(&mut rest);
	unsafe { PrjStopVirtualizing(context) };
	Ok(())
}
