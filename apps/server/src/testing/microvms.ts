import {
	CONNECTOR_GUESTS_HEADER,
	CONNECTOR_SANDBOX_HEADER,
	CONNECTOR_SANDBOX_HYPERVISOR_HEADER,
} from "@chopin/protocol/connector";

/**
 * What a current connector that takes only its owner's work says as it connects: its agents each
 * run in an NVX microVM, and it says nothing of running anyone else's launch apart, so the one line
 * gives it nobody else's work.
 */
export const OWN_MICROVMS = {
	[CONNECTOR_SANDBOX_HEADER]: "nvx",
	[CONNECTOR_SANDBOX_HYPERVISOR_HEADER]: "kvm",
};

/**
 * What a current connector says as it connects: its agents each run in an NVX microVM, and it runs
 * a teammate's launch apart from everything of its owner's.
 */
export const MICROVMS = { ...OWN_MICROVMS, [CONNECTOR_GUESTS_HEADER]: "1" };

/** What a connector whose agents each run in a Windows session of their own says as it connects. */
export const WINDOWS_SESSIONS = { [CONNECTOR_SANDBOX_HEADER]: "windows" };
