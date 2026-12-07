import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { implementationBridge } from "./implementation";
import { remote } from "./mcp";
import { background } from "./background";

/**
 * A run's MCP bridge as its sandbox runs it, under Node: Chopin's tools for the run, through the
 * sandbox's proxy, and `upload_image_file` for an image in the run's repository, which is in the
 * sandbox. Bundled for Node into `chopin-guest-bridge.mjs` (see `guestBridge`).
 */
// `run.ts` always routes the bridge through `/<key>/bridge` without `CHOPIN_BRIDGE_TOKEN`;
// the token branch stays only for direct-origin invocations (such as tests) that still supply it.
let rawOrigin = process.env.CHOPIN_BRIDGE_ORIGIN!;
let rawToken = process.env.CHOPIN_BRIDGE_TOKEN;
let api = rawToken
	? await remote(new URL(rawOrigin).origin, rawToken)
	: await remote(rawOrigin);
let server = await implementationBridge(api, process.env.CHOPIN_BRIDGE_ROOT);
await server.connect(new StdioServerTransport());
let close = () =>
	background("close the run's MCP bridge", async () => {
		try {
			await server.close();
			await api.close();
		} finally {
			process.exit(0);
		}
	});
process.stdin.once("end", close);
process.once("SIGTERM", close);
