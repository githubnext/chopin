//! Bounds-checked decoding of Windows DACL access control entries (ACEs) for agent lock folders.
//!
//! These pure functions validate the pointer offset, alignment, `ACE_HEADER.AceSize`, and embedded
//! variable-length `SID` bounds within a DACL byte slice; `crate::windows::agent_locks` reads the
//! security descriptor from Windows and formats validated SID bytes with `ConvertSidToStringSidW`.

/// Size and required Win32 DWORD alignment of a Windows `ACL` header (`AclRevision`, `Sbz1`,
/// `AclSize`, `AceCount`, `Sbz2`).
pub const ACL_HEADER_SIZE: usize = 8;
pub const ACL_ALIGN: usize = 4;

/// Size and alignment of a Windows `ACE_HEADER` (`AceType`, `AceFlags`, `AceSize`).
pub const ACE_HEADER_SIZE: usize = 4;
pub const ACE_HEADER_ALIGN: usize = 2;

/// Minimum size, alignment, and `SidStart` offset of a Windows `ACCESS_ALLOWED_ACE`.
pub const ACCESS_ALLOWED_ACE_MIN_SIZE: usize = 12;
pub const ACCESS_ALLOWED_ACE_ALIGN: usize = 4;
pub const ACCESS_ALLOWED_SID_OFFSET: usize = 8;

/// Windows `SID` header layout (`Revision`, `SubAuthorityCount`, 6-byte `IdentifierAuthority`) and
/// maximum length (`SECURITY_MAX_SID_SIZE`: 8 + 15 * 4 = 68 bytes).
pub const SID_REVISION: u8 = 1;
pub const SID_HEADER_SIZE: usize = 8;
pub const SID_MAX_SUB_AUTHORITIES: usize = 15;
pub const MAX_SID_SIZE: usize = SID_HEADER_SIZE + 4 * SID_MAX_SUB_AUTHORITIES;

const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
const ACCESS_DENIED_ACE_TYPE: u8 = 1;

/// One decoded ACE from a Windows DACL.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecodedAce<'a> {
	/// An `ACCESS_ALLOWED_ACE` (`AceType == 0`): its access mask and validated variable-length SID
	/// bytes (`8..=68` bytes, multiple of 4).
	Allowed { mask: u32, sid: &'a [u8] },
	/// An `ACCESS_DENIED_ACE` (`AceType == 1`), which grants nothing.
	Denied,
	/// Any other ACE kind, which the caller treats conservatively as allowing Everyone everything.
	Other,
}

/// Validates a Windows binary `SID` inside `bytes` and returns its exact slice (`8..=68` bytes,
/// multiple of 4).
fn validate_sid_bytes(bytes: &[u8]) -> Result<&[u8], String> {
	if bytes.len() < SID_HEADER_SIZE {
		return Err("Windows returned a truncated trustee SID for a lock folder.".into());
	}
	if bytes[0] != SID_REVISION {
		return Err("Windows returned an unsupported trustee SID revision for a lock folder.".into());
	}
	let sub_authorities = usize::from(bytes[1]);
	if sub_authorities > SID_MAX_SUB_AUTHORITIES {
		return Err("Windows returned an invalid trustee SID length for a lock folder.".into());
	}
	let sid_len = SID_HEADER_SIZE + 4 * sub_authorities;
	bytes
		.get(..sid_len)
		.ok_or_else(|| "Windows returned a trustee SID extending past its access entry for a lock folder.".into())
}

/// Validates a non-null DACL pointer's alignment and `GetAclInformation` size/count metadata,
/// returning the exact initialized in-use byte length (`AclBytesInUse`).
pub fn dacl_in_use_len(
	dacl_start: usize,
	acl_size: usize,
	bytes_in_use: usize,
	header_ace_count: u32,
	info_ace_count: u32,
) -> Result<usize, String> {
	if dacl_start == 0 {
		return Err("Windows returned an empty access list for a lock folder.".into());
	}
	if dacl_start % ACL_ALIGN != 0 {
		return Err("Windows returned a misaligned access list for a lock folder.".into());
	}
	if acl_size < ACL_HEADER_SIZE || bytes_in_use < ACL_HEADER_SIZE || bytes_in_use > acl_size {
		return Err("Windows returned a truncated access list for a lock folder.".into());
	}
	if header_ace_count != info_ace_count {
		return Err("Windows returned an inconsistent access list for a lock folder.".into());
	}
	dacl_start.checked_add(bytes_in_use).ok_or("Windows returned an invalid access list address for a lock folder.")?;
	Ok(bytes_in_use)
}

/// Decodes the ACE located at `ace_addr` inside `dacl` (whose base address is `dacl_start`),
/// checking pointer non-nullness, DACL bounds, alignment, `AceSize`, and (for `ACCESS_ALLOWED_ACE`)
/// embedded variable-length `SID` bounds without raw pointer dereferences.
pub fn decode_ace_at(dacl: &[u8], dacl_start: usize, ace_addr: usize) -> Result<DecodedAce<'_>, String> {
	if dacl_start == 0 || dacl.len() < ACL_HEADER_SIZE {
		return Err("Windows returned a truncated access list for a lock folder.".into());
	}
	if ace_addr == 0 {
		return Err("Windows returned an empty access entry for a lock folder.".into());
	}
	let aces_start = dacl_start
		.checked_add(ACL_HEADER_SIZE)
		.ok_or("Windows returned an invalid access list address for a lock folder.")?;
	let dacl_end = dacl_start
		.checked_add(dacl.len())
		.ok_or("Windows returned an invalid access list address for a lock folder.")?;
	if ace_addr < aces_start || ace_addr >= dacl_end {
		return Err("Windows returned an out-of-bounds access entry for a lock folder.".into());
	}
	if ace_addr % ACE_HEADER_ALIGN != 0 {
		return Err("Windows returned a misaligned access entry for a lock folder.".into());
	}
	let offset = ace_addr - dacl_start;
	let tail = dacl.get(offset..).ok_or("Windows returned an out-of-bounds access entry for a lock folder.")?;
	if tail.len() < ACE_HEADER_SIZE {
		return Err("Windows returned a truncated access entry header for a lock folder.".into());
	}
	let ace_type = tail[0];
	let ace_size = usize::from(u16::from_le_bytes([tail[2], tail[3]]));
	if ace_size < ACE_HEADER_SIZE {
		return Err("Windows returned a malformed access entry size for a lock folder.".into());
	}
	let ace = tail
		.get(..ace_size)
		.ok_or("Windows returned an access entry extending past its access list for a lock folder.")?;
	match ace_type {
		ACCESS_ALLOWED_ACE_TYPE => {
			if ace_addr % ACCESS_ALLOWED_ACE_ALIGN != 0 {
				return Err("Windows returned a misaligned allowing access entry for a lock folder.".into());
			}
			if ace.len() < ACCESS_ALLOWED_ACE_MIN_SIZE {
				return Err("Windows returned a truncated allowing access entry for a lock folder.".into());
			}
			let mask = u32::from_le_bytes([ace[4], ace[5], ace[6], ace[7]]);
			let sid = validate_sid_bytes(&ace[ACCESS_ALLOWED_SID_OFFSET..])?;
			Ok(DecodedAce::Allowed { mask, sid })
		}
		ACCESS_DENIED_ACE_TYPE => Ok(DecodedAce::Denied),
		_ => Ok(DecodedAce::Other),
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn sid_bytes(authority: u8, subs: &[u32]) -> Vec<u8> {
		let mut out = vec![SID_REVISION, subs.len() as u8, 0, 0, 0, 0, 0, authority];
		for &sub in subs {
			out.extend_from_slice(&sub.to_le_bytes());
		}
		out
	}

	fn allowed_ace(ace_size: u16, mask: u32, sid: &[u8]) -> Vec<u8> {
		let mut out = Vec::new();
		out.push(ACCESS_ALLOWED_ACE_TYPE);
		out.push(0); // AceFlags
		out.extend_from_slice(&ace_size.to_le_bytes());
		out.extend_from_slice(&mask.to_le_bytes());
		out.extend_from_slice(sid);
		out
	}

	fn build_dacl(ace_count: u16, body: &[u8]) -> Vec<u8> {
		let acl_size = (ACL_HEADER_SIZE + body.len()) as u16;
		let mut out = Vec::with_capacity(acl_size as usize);
		out.push(2); // ACL_REVISION
		out.push(0);
		out.extend_from_slice(&acl_size.to_le_bytes());
		out.extend_from_slice(&ace_count.to_le_bytes());
		out.extend_from_slice(&0u16.to_le_bytes());
		out.extend_from_slice(body);
		out
	}

	#[test]
	fn dacl_in_use_len_requires_dword_alignment_consistency_and_bounds_slice_to_in_use_bytes() {
		let base = 0x1000usize;
		// Exact-fit and sparse ACLs both return AclBytesInUse (never full AclSize capacity).
		assert_eq!(dacl_in_use_len(base, 28, 28, 1, 1), Ok(28));
		assert_eq!(dacl_in_use_len(base, 128, 28, 1, 1), Ok(28));
		assert_eq!(dacl_in_use_len(base, 128, 8, 0, 0), Ok(8));

		// Null, 1-byte-aligned, and 2-byte-only-aligned (non-DWORD) pointers are rejected.
		assert!(dacl_in_use_len(0, 28, 28, 1, 1).is_err());
		assert!(dacl_in_use_len(base + 1, 28, 28, 1, 1).is_err());
		assert!(dacl_in_use_len(base + 2, 28, 28, 1, 1).is_err());

		// Truncated or inconsistent lengths, AceCount mismatches, and address overflow are rejected.
		assert!(dacl_in_use_len(base, 4, 4, 0, 0).is_err());
		assert!(dacl_in_use_len(base, 128, 4, 0, 0).is_err());
		assert!(dacl_in_use_len(base, 28, 32, 1, 1).is_err());
		assert!(dacl_in_use_len(base, 28, 28, 1, 2).is_err());
		assert!(dacl_in_use_len(usize::MAX - 7, 28, 28, 1, 1).is_err());

		// Limiting the slice to AclBytesInUse ensures an ACE pointer into the unused trailing
		// capacity [AclBytesInUse, AclSize) is rejected by decode_ace_at.
		let sid = sid_bytes(5, &[18]);
		let ace = allowed_ace((ACCESS_ALLOWED_SID_OFFSET + sid.len()) as u16, 0x001f_01ff, &sid);
		let mut sparse = build_dacl(1, &ace);
		let in_use = dacl_in_use_len(base, 128, sparse.len(), 1, 1).unwrap();
		sparse.resize(128, 0);
		assert_eq!(in_use, 28);
		assert!(decode_ace_at(&sparse[..in_use], base, base + in_use).is_err());
	}

	#[test]
	fn truncated_allowed_ace_with_trailing_sid_bytes_is_rejected() {
		// AceSize is 12 (only 4 bytes after Mask), while valid SID bytes for S-1-5-18 sit right
		// behind it in the DACL buffer.
		let system_sid = sid_bytes(5, &[18]); // 12 bytes
		let ace = allowed_ace(12, 0x001f_01ff, &system_sid);
		let dacl = build_dacl(1, &ace);
		let base = 0x1000usize;
		assert!(
			decode_ace_at(&dacl, base, base + ACL_HEADER_SIZE).is_err(),
			"AceSize=12 must be rejected rather than reading past AceSize"
		);
	}

	#[test]
	fn allowed_ace_with_sid_extending_past_ace_size_is_rejected() {
		// AceSize=16 fits header + mask + 8-byte SID header, but SubAuthorityCount=5 (28-byte SID)
		// extends 20 bytes past AceSize into trailing buffer memory.
		let local_sid = sid_bytes(5, &[21, 1, 2, 3, 1001]); // 28 bytes
		let ace = allowed_ace(16, 0x0012_00a9, &local_sid);
		let dacl = build_dacl(1, &ace);
		let base = 0x1000usize;
		assert!(
			decode_ace_at(&dacl, base, base + ACL_HEADER_SIZE).is_err(),
			"SID whose SubAuthorityCount overflows AceSize must be rejected"
		);
	}

	#[test]
	fn null_out_of_bounds_and_misaligned_ace_addresses_are_rejected() {
		let system_sid = sid_bytes(5, &[18]);
		let ace = allowed_ace((ACCESS_ALLOWED_SID_OFFSET + system_sid.len()) as u16, 0x001f_01ff, &system_sid);
		let dacl = build_dacl(1, &ace);
		let base = 0x1000usize;
		// Null DACL base or null ACE pointer.
		assert!(decode_ace_at(&dacl, 0, ACL_HEADER_SIZE).is_err());
		assert!(decode_ace_at(&dacl, base, 0).is_err());
		// Before DACL buffer, inside the 8-byte ACL header, and at/past DACL end.
		assert!(decode_ace_at(&dacl, base, base - 4).is_err());
		assert!(decode_ace_at(&dacl, base, base).is_err());
		assert!(decode_ace_at(&dacl, base, base + 4).is_err());
		assert!(decode_ace_at(&dacl, base, base + dacl.len()).is_err());
		assert!(decode_ace_at(&dacl, base, base + dacl.len() + 4).is_err());
		// Odd address (misaligned for ACE_HEADER).
		assert!(decode_ace_at(&dacl, base, base + ACL_HEADER_SIZE + 1).is_err());
		// 2-byte aligned but not 4-byte aligned (misaligned for ACCESS_ALLOWED_ACE).
		let mut shifted = vec![0u8; 2];
		shifted.extend_from_slice(&ace);
		let shifted_dacl = build_dacl(1, &shifted);
		assert!(decode_ace_at(&shifted_dacl, base, base + ACL_HEADER_SIZE + 2).is_err());
		// Arithmetic overflow on dacl_start + len.
		assert!(decode_ace_at(&dacl, usize::MAX - 4, usize::MAX - 2).is_err());
	}

	#[test]
	fn malformed_headers_and_sids_are_rejected() {
		let base = 0x1000usize;
		// Truncated DACL buffer (< 8 bytes).
		assert!(decode_ace_at(&[0u8; 4], base, base).is_err());
		// Remaining bytes smaller than ACE_HEADER (4 bytes).
		let short_dacl = build_dacl(1, &[0, 0]);
		assert!(decode_ace_at(&short_dacl, base, base + ACL_HEADER_SIZE).is_err());
		// AceSize smaller than ACE_HEADER (0 and 2).
		for bad_size in [0u16, 2] {
			let dacl = build_dacl(1, &[1, 0, bad_size as u8, (bad_size >> 8) as u8, 0, 0, 0, 0]);
			assert!(decode_ace_at(&dacl, base, base + ACL_HEADER_SIZE).is_err());
		}
		// AceSize extends past DACL buffer.
		let overflow_dacl = build_dacl(1, &[1, 0, 64, 0, 0, 0, 0, 0]);
		assert!(decode_ace_at(&overflow_dacl, base, base + ACL_HEADER_SIZE).is_err());
		// ACCESS_ALLOWED_ACE with AceSize < 12 (8 bytes).
		let tiny_allowed = build_dacl(1, &[0, 0, 8, 0, 1, 0, 0, 0, 0, 0, 0, 0]);
		assert!(decode_ace_at(&tiny_allowed, base, base + ACL_HEADER_SIZE).is_err());
		// Invalid SID revision (0 and 2).
		for bad_rev in [0u8, 2] {
			let mut sid = sid_bytes(5, &[18]);
			sid[0] = bad_rev;
			let ace = allowed_ace((ACCESS_ALLOWED_SID_OFFSET + sid.len()) as u16, 0x1, &sid);
			let dacl = build_dacl(1, &ace);
			assert!(decode_ace_at(&dacl, base, base + ACL_HEADER_SIZE).is_err());
		}
		// Too many sub-authorities (16 > SID_MAX_SUB_AUTHORITIES).
		let too_many_subs = sid_bytes(5, &[1; 16]);
		let ace = allowed_ace((ACCESS_ALLOWED_SID_OFFSET + too_many_subs.len()) as u16, 0x1, &too_many_subs);
		let dacl = build_dacl(1, &ace);
		assert!(decode_ace_at(&dacl, base, base + ACL_HEADER_SIZE).is_err());
	}

	#[test]
	fn valid_aces_preserve_full_variable_length_sids_and_fail_closed_on_unknown_types() {
		let base = 0x1000usize;
		// 0-subauthority SID (8 bytes), SYSTEM (12 bytes), multi-subauthority local account
		// S-1-5-21-1-2-3-1001 (28 bytes, extends 24 bytes past SidStart), and max 15-subauthority
		// SID (68 bytes).
		for subs in [vec![], vec![18u32], vec![21, 1, 2, 3, 1001], (1u32..=15).collect()] {
			let sid = sid_bytes(5, &subs);
			let ace = allowed_ace((ACCESS_ALLOWED_SID_OFFSET + sid.len()) as u16, 0x001f_01ff, &sid);
			let dacl = build_dacl(1, &ace);
			assert_eq!(
				decode_ace_at(&dacl, base, base + ACL_HEADER_SIZE),
				Ok(DecodedAce::Allowed { mask: 0x001f_01ff, sid: &sid })
			);
		}
		// Padded ACCESS_ALLOWED_ACE (4 trailing pad bytes inside AceSize) returns the exact SID.
		let sid = sid_bytes(5, &[18]);
		let mut padded = allowed_ace((ACCESS_ALLOWED_SID_OFFSET + sid.len() + 4) as u16, 0x0012_00a9, &sid);
		padded.extend_from_slice(&[0u8; 4]);
		let dacl = build_dacl(1, &padded);
		assert_eq!(
			decode_ace_at(&dacl, base, base + ACL_HEADER_SIZE),
			Ok(DecodedAce::Allowed { mask: 0x0012_00a9, sid: &sid })
		);
		// ACCESS_DENIED_ACE (AceType == 1) is skipped.
		let deny_dacl = build_dacl(1, &[ACCESS_DENIED_ACE_TYPE, 0, 8, 0, 0, 0, 0, 0]);
		assert_eq!(decode_ace_at(&deny_dacl, base, base + ACL_HEADER_SIZE), Ok(DecodedAce::Denied));
		// Any other ACE type (object allow, callback allow, etc.) maps to DecodedAce::Other.
		for other_type in [2u8, 5, 9, 11, 255] {
			let other_dacl = build_dacl(1, &[other_type, 0, 8, 0, 0, 0, 0, 0]);
			assert_eq!(decode_ace_at(&other_dacl, base, base + ACL_HEADER_SIZE), Ok(DecodedAce::Other));
		}
	}
}
