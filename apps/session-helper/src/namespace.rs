//! Making a launch's network namespace (see `crate::helper::Platform::create_compartment`), in the
//! steps Windows' Host Compute Network service takes, so that what fails partway is undone.

/// What making a namespace takes of the Host Compute Network service.
pub trait Hcn {
	/// An open namespace.
	type Namespace;
	/// Makes the namespace `id`.
	fn create(&self, id: &str) -> Result<Self::Namespace, String>;
	/// What Windows says of `namespace`, as JSON.
	fn properties(&self, namespace: &Self::Namespace) -> Result<String, String>;
	fn close(&self, namespace: Self::Namespace);
	/// Deletes the namespace `id` before it answers: gone already is done.
	fn delete(&self, id: &str) -> Result<(), String>;
}

/// Makes the namespace `id` and answers its compartment. Whatever fails once Windows made it deletes
/// it again before it answers, so no caller, an attach or a probe, is left holding half a namespace.
pub fn create_compartment(hcn: &impl Hcn, id: &str) -> Result<u32, String> {
	let namespace = hcn.create(id)?;
	let read = hcn.properties(&namespace);
	hcn.close(namespace);
	let made = read.and_then(|text| compartment_of(&text));
	if let Err(error) = &made {
		if let Err(kept) = hcn.delete(id) {
			return Err(format!("{error} Windows couldn't delete the namespace again either: {kept}"));
		}
	}
	made
}

/// The compartment Windows' properties of a namespace name.
fn compartment_of(text: &str) -> Result<u32, String> {
	let value: serde_json::Value =
		serde_json::from_str(text).map_err(|_| format!("Windows said of the namespace: {text}"))?;
	value["CompartmentId"]
		.as_u64()
		.and_then(|compartment| u32::try_from(compartment).ok())
		.ok_or_else(|| format!("Windows gave the namespace no compartment: {text}"))
}

#[cfg(test)]
mod tests {
	use super::*;
	use std::cell::RefCell;

	/// A Host Compute Network service that answers each step as told, and says what it was asked.
	struct Fake {
		create: Result<(), String>,
		properties: Result<String, String>,
		delete: Result<(), String>,
		asked: RefCell<Vec<String>>,
	}

	impl Fake {
		fn new(properties: Result<&str, &str>) -> Fake {
			Fake {
				create: Ok(()),
				properties: properties.map(String::from).map_err(String::from),
				delete: Ok(()),
				asked: RefCell::new(Vec::new()),
			}
		}
	}

	impl Hcn for Fake {
		type Namespace = String;
		fn create(&self, id: &str) -> Result<String, String> {
			self.asked.borrow_mut().push(format!("create {id}"));
			self.create.clone().map(|()| id.to_string())
		}
		fn properties(&self, namespace: &String) -> Result<String, String> {
			self.asked.borrow_mut().push(format!("properties {namespace}"));
			self.properties.clone()
		}
		fn close(&self, namespace: String) {
			self.asked.borrow_mut().push(format!("close {namespace}"));
		}
		fn delete(&self, id: &str) -> Result<(), String> {
			self.asked.borrow_mut().push(format!("delete {id}"));
			self.delete.clone()
		}
	}

	#[test]
	fn a_namespace_made_answers_its_compartment_and_stays() {
		let hcn = Fake::new(Ok(r#"{"CompartmentId":7}"#));
		assert_eq!(create_compartment(&hcn, "ns"), Ok(7));
		assert_eq!(*hcn.asked.borrow(), ["create ns", "properties ns", "close ns"]);
	}

	#[test]
	fn whatever_fails_once_windows_made_the_namespace_deletes_it_again() {
		for (properties, said) in [
			(Err("The service stopped."), "The service stopped."),
			(Ok("not json"), "Windows said of the namespace: not json"),
			(Ok(r#"{"Id":"x"}"#), r#"Windows gave the namespace no compartment: {"Id":"x"}"#),
			(
				Ok(r#"{"CompartmentId":4294967296}"#),
				r#"Windows gave the namespace no compartment: {"CompartmentId":4294967296}"#,
			),
		] {
			let hcn = Fake::new(properties);
			assert_eq!(create_compartment(&hcn, "ns"), Err(said.to_string()));
			assert_eq!(*hcn.asked.borrow(), ["create ns", "properties ns", "close ns", "delete ns"]);
		}
	}

	#[test]
	fn a_namespace_that_cant_be_deleted_again_says_both() {
		let mut hcn = Fake::new(Err("The service stopped."));
		hcn.delete = Err("It is in use.".into());
		assert_eq!(
			create_compartment(&hcn, "ns"),
			Err("The service stopped. Windows couldn't delete the namespace again either: It is in use.".into())
		);
	}

	#[test]
	fn a_namespace_windows_didnt_make_isnt_deleted() {
		let mut hcn = Fake::new(Ok(r#"{"CompartmentId":7}"#));
		hcn.create = Err("The Host Networking Service isn't running.".into());
		assert_eq!(create_compartment(&hcn, "ns"), Err("The Host Networking Service isn't running.".into()));
		assert_eq!(*hcn.asked.borrow(), ["create ns"]);
	}
}
