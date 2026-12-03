//! Which paths a projection may show: only what resolves inside the checkout, links included.

use std::path::{Component, Path, PathBuf};

/// `relative`, a path ProjFS asks about, as a path under `checkout`; none for one that climbs out of
/// it or names a drive or root of its own.
pub fn under(checkout: &Path, relative: &Path) -> Option<PathBuf> {
	let mut path = checkout.to_path_buf();
	for part in relative.components() {
		match part {
			Component::Normal(name) => path.push(name),
			Component::CurDir => {}
			_ => return None,
		}
	}
	Some(path)
}

/// Whether `resolved`, a path with every link followed, is `checkout` (also resolved) or inside it.
pub fn inside(checkout: &Path, resolved: &Path) -> bool {
	resolved.starts_with(checkout)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn a_projected_path_never_climbs_out_of_the_checkout() {
		let checkout = Path::new("/home/ada/repo");
		assert_eq!(under(checkout, Path::new("src/a.ts")), Some(PathBuf::from("/home/ada/repo/src/a.ts")));
		assert_eq!(under(checkout, Path::new("")), Some(PathBuf::from("/home/ada/repo")));
		assert_eq!(under(checkout, Path::new("../secrets")), None);
		assert_eq!(under(checkout, Path::new("src/../../x")), None);
		assert_eq!(under(checkout, Path::new("/etc/passwd")), None);
	}

	#[test]
	fn a_link_counts_only_if_where_it_leads_is_inside() {
		let checkout = Path::new("/home/ada/repo");
		assert!(inside(checkout, Path::new("/home/ada/repo/node_modules/x")));
		assert!(inside(checkout, Path::new("/home/ada/repo")));
		assert!(!inside(checkout, Path::new("/home/ada/repo-other/x")));
		assert!(!inside(checkout, Path::new("/home/ada/.ssh/id")));
	}
}
