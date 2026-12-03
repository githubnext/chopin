//! The ProjFS provider: callbacks that answer from the checkout, and a watcher that keeps what was
//! projected fresh. Every path it is asked about is opened, links followed, and refused unless the
//! file it opened is inside the checkout; what it answers comes from that same open file, so a link
//! changed meanwhile can't lead it outside.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::OsString;
use std::fs::File;
use std::io::Read;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::io::AsRawHandle;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use windows::core::{GUID, HRESULT, PCWSTR};
use windows::Win32::Foundation::{ERROR_FILE_NOT_FOUND, ERROR_INSUFFICIENT_BUFFER, E_OUTOFMEMORY, HANDLE, S_OK};
use windows::Win32::Storage::FileSystem::{
	CreateFileW, FileBasicInfo, GetFileInformationByHandle, GetFileInformationByHandleEx, GetFinalPathNameByHandleW,
	ReadDirectoryChangesW, BY_HANDLE_FILE_INFORMATION, FILE_ACTION_ADDED, FILE_ACTION_RENAMED_NEW_NAME,
	FILE_ATTRIBUTE_DIRECTORY, FILE_BASIC_INFO, FILE_FLAG_BACKUP_SEMANTICS, FILE_LIST_DIRECTORY, FILE_NAME_NORMALIZED,
	FILE_NOTIFY_CHANGE_ATTRIBUTES, FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME,
	FILE_NOTIFY_CHANGE_LAST_WRITE, FILE_NOTIFY_CHANGE_SIZE, FILE_NOTIFY_INFORMATION, FILE_SHARE_DELETE,
	FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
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
	/// Every path given a placeholder, by its name folded: what a change to a folder, or a rescan,
	/// brings in line with the checkout.
	known: Mutex<BTreeMap<String, Vec<u16>>>,
	/// For a checkout path (folded), the projected paths whose content came from it through a link: a
	/// change to it is one to them too, though Windows reports it for that path only.
	aliases: Mutex<BTreeMap<String, HashSet<Vec<u16>>>>,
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
	let source = &provider().source;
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
fn note(name: &[u16], from: &[u16]) {
	provider().known.lock().unwrap().insert(fold(name), name.to_vec());
	if fold(from) != fold(name) {
		provider().aliases.lock().unwrap().entry(fold(from)).or_default().insert(name.to_vec());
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
	note(&name_of(data.FilePathName), &from);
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
	let Some((mut file, from)) = open_inside(&relative(data.FilePathName)) else { return not_found() };
	note(&name_of(data.FilePathName), &from);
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
fn refresh(context: PRJ_NAMESPACE_VIRTUALIZATION_CONTEXT, name: &[u16]) {
	let mut terminated: Vec<u16> = name.to_vec();
	terminated.push(0);
	let found = open_inside(&PathBuf::from(OsString::from_wide(name))).and_then(|(file, _)| placeholder(&file));
	let mut cause = PRJ_UPDATE_FAILURE_CAUSES(0);
	unsafe {
		match found {
			Some(info) if !info.FileBasicInfo.IsDirectory => {
				let _ = PrjUpdateFileIfNeeded(
					context,
					PCWSTR(terminated.as_ptr()),
					&info,
					size_of::<PRJ_PLACEHOLDER_INFO>() as u32,
					Some(update_flags()),
					Some(&mut cause),
				);
			}
			Some(_) => {}
			None => {
				if PrjDeleteFile(context, PCWSTR(terminated.as_ptr()), Some(update_flags()), Some(&mut cause)).is_ok() {
					provider().known.lock().unwrap().remove(&fold(name));
				}
			}
		}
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
	let key = fold(name);
	let mut paths = under_key(&provider().known.lock().unwrap(), &key);
	if paths.last().is_none_or(|last| fold(last) != key) {
		paths.push(name.to_vec());
	}
	for linked in under_key(&provider().aliases.lock().unwrap(), &key) {
		paths.extend(linked);
	}
	for path in paths {
		refresh(context, &path);
	}
}

/// Brings everything projected so far in line with the checkout, deepest first.
fn refresh_all(context: PRJ_NAMESPACE_VIRTUALIZATION_CONTEXT) -> usize {
	let mut paths: Vec<Vec<u16>> = provider().known.lock().unwrap().values().rev().cloned().collect();
	for linked in provider().aliases.lock().unwrap().values() {
		paths.extend(linked.iter().cloned());
	}
	for path in &paths {
		refresh(context, path);
	}
	paths.len()
}

/// Keeps what was projected fresh: for each name Windows reports changed in the checkout, however it
/// changed, what was projected of it, under it and through links to it is brought in line (a changed
/// file is a placeholder again, so the next read asks again; one that went goes), and a new name is
/// found by the next enumeration. When Windows drops changes (its buffer overflowed), everything
/// projected so far is checked again.
fn watch() {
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
					| FILE_NOTIFY_CHANGE_ATTRIBUTES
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
			let started = std::time::Instant::now();
			let _ = unsafe { PrjClearNegativePathCache(context, None) };
			let checked = refresh_all(context);
			eprintln!(
				"Windows dropped some of the checkout's changes, so all {checked} projected paths were checked again ({} ms).",
				started.elapsed().as_millis()
			);
			continue;
		}
		let mut offset = 0usize;
		loop {
			let info = unsafe { &*(buffer.as_ptr().add(offset) as *const FILE_NOTIFY_INFORMATION) };
			let name = unsafe { std::slice::from_raw_parts(info.FileName.as_ptr(), info.FileNameLength as usize / 2) };
			if info.Action == FILE_ACTION_ADDED || info.Action == FILE_ACTION_RENAMED_NEW_NAME {
				let _ = unsafe { PrjClearNegativePathCache(context, None) };
			}
			refresh_tree(context, name);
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
	let instance = GUID::new().map_err(|e| format!("Can't make an id for the projection: {e}"))?;
	// A root marked before keeps its instance; marking it again fails, which is fine.
	let _ = unsafe { PrjMarkDirectoryAsPlaceholder(PCWSTR(root_w.as_ptr()), PCWSTR::null(), None, &instance) };
	if PROVIDER
		.set(Provider {
			source,
			enums: Mutex::default(),
			known: Mutex::default(),
			aliases: Mutex::default(),
			context: OnceLock::new(),
		})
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
		NotificationCallback: None,
		CancelCommandCallback: None,
	};
	let context = unsafe { PrjStartVirtualizing(PCWSTR(root_w.as_ptr()), &callbacks, None, None) }.map_err(|e| {
		format!("Windows couldn't project the checkout (is the Projected File System feature on?): {e}")
	})?;
	let _ = provider().context.set(context.0 as usize);
	println!("projecting");
	std::thread::spawn(watch);
	let mut rest = Vec::new();
	let _ = std::io::stdin().read_to_end(&mut rest);
	unsafe { PrjStopVirtualizing(context) };
	Ok(())
}
