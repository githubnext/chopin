/**
 * Every port the browser suite binds, by name, with the files (from the
 * repository's root) that may name it: the suite's own servers, which many files
 * reach, and each port a spec starts a server of its own on, which that spec
 * alone names. No two names share a port, and no other file names one
 * (`ports.test.ts`), so specs running side by side never bind one port.
 */
export const PORTS = {
	plain: {
		port: 8788,
		files: [
			"scripts/e2e.ts",
			"e2e/servers.ts",
			"e2e/database.ts",
			"e2e/research-recovery-database.ts",
			"e2e/sidecar-spacing-database.ts",
		],
	},
	fixtures: {
		port: 8789,
		files: [
			"scripts/e2e.ts",
			"e2e/servers.ts",
			"e2e/database.ts",
			"e2e/research-recovery-database.ts",
			"e2e/sidecar-spacing-database.ts",
			"e2e/conversation-plan-runtime.e2e.ts",
			"e2e/conversation-plan-stress.e2e.ts",
		],
	},
	// Its specs take turns: the config's auth project runs them on one worker.
	auth: {
		port: 8791,
		files: [
			"scripts/e2e.ts",
			"e2e/playwright.config.ts",
			"e2e/auth-lifecycle.e2e.ts",
			"e2e/demo-server.ts",
		],
	},
	harness: { port: 8792, files: ["scripts/e2e.ts", "e2e/servers.ts", "e2e/database.ts"] },
	"planner-attachment": { port: 8793, files: ["e2e/planner-attachment.e2e.ts"] },
	"planner-picker": { port: 8794, files: ["e2e/planner-picker.e2e.ts"] },
	restart: { port: 8796, files: ["e2e/restart.e2e.ts"] },
	"fake-mcp": { port: 8797, files: ["e2e/harness/fixtures.ts"] },
	steering: { port: 8798, files: ["e2e/steering.e2e.ts"] },
	"connection-banner": { port: 8799, files: ["e2e/connection-banner.e2e.ts"] },
	"connection-banner-slots": { port: 8800, files: ["e2e/connection-banner-slots.e2e.ts"] },
	"handover-proxy": { port: 8801, files: ["e2e/handover.e2e.ts"] },
	"handover-a": { port: 8802, files: ["e2e/handover.e2e.ts"] },
	"handover-b": { port: 8803, files: ["e2e/handover.e2e.ts"] },
	"chat-agent-commands": { port: 8804, files: ["e2e/chat-agent-commands.e2e.ts"] },
	"chat-attachments-planner": { port: 8805, files: ["e2e/chat-attachments-planner.e2e.ts"] },
	"chat-thread-replies": { port: 8806, files: ["e2e/chat-thread-replies.e2e.ts"] },
	"planner-spare": { port: 8807, files: ["e2e/planner-spare.e2e.ts"] },
	"model-picker": { port: 8808, files: ["e2e/model-picker.e2e.ts"] },
} as const satisfies Record<string, { port: number; files: readonly string[] }>;

export type PortName = keyof typeof PORTS;

const FIRST = PORTS.plain.port;

/**
 * The port named `name`. With `E2E_PORT_BASE` unset it is the port the registry
 * writes. With `E2E_PORT_BASE=9950` the whole suite moves together, 8788 to 9950
 * and 8808 to 9970, so a machine that shares its ports can give the suite its
 * own range.
 */
export function e2ePort(name: PortName): number {
	let port: number = PORTS[name].port;
	let base = process.env.E2E_PORT_BASE;
	if (!base) return port;
	let moved = Number(base) + (port - FIRST);
	if (!Number.isInteger(moved) || moved < 1 || moved > 65535) {
		throw new Error(`chopin: E2E_PORT_BASE=${base} is not a usable port base`);
	}
	return moved;
}

/**
 * A database a spec creates and drops for itself, on the cluster of
 * `E2E_DATABASE_URL_3`. With `E2E_DATABASE_SUFFIX` set the name carries it, so a
 * cluster that other runs share never has their database of the same name
 * dropped.
 */
export function e2eDatabaseName(name: string): string {
	let suffix = process.env.E2E_DATABASE_SUFFIX;
	return suffix ? `${name}_${suffix}` : name;
}
