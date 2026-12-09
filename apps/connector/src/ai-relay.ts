import { createHash, randomBytes } from "node:crypto";
import {
	AI_LAUNCH_HEADER,
	AI_PROXY_PATH,
	type AiProvider,
	type AiProviderGrant,
} from "@chopin/protocol/ai-credentials";
import { background } from "./background";
import {
	closeHeldGit,
	createHeldGit,
	GIT_RELAY_KEY_HEADER,
	type GitRelayOptions,
	handleGitRelayRequest,
	type HeldGit,
	type RelayedGit,
} from "./git-relay";
import {
	type BridgeRelayOptions,
	closeHeldBridge,
	closeHeldMcp,
	closeHeldPlanner,
	createHeldBridge,
	createHeldMcp,
	createHeldPlanner,
	handleBridgeRelayRequest,
	handleMcpRelayRequest,
	handlePlannerRelayUpgrade,
	type HeldBridge,
	type HeldMcp,
	type HeldPlanner,
	MCP_STANDIN_PREFIX,
	type McpRelayOptions,
	mintStandIn,
	PLANNER_STANDIN_PREFIX,
	type PlannerRelayOptions,
	plannerRelayWebSocket,
	type PlannerSocketData,
	type RelayedBridge,
	type RelayedMcp,
	type RelayedPlanner,
} from "./credential-relay";

export type {
	BridgeRelayOptions,
	McpRelayOptions,
	McpRelayToken,
	PlannerRelayOptions,
	RelayedBridge,
	RelayedMcp,
	RelayedPlanner,
} from "./credential-relay";
export {
	type GitRelayOptions,
	type GitRelayToken,
	type RelayedGit,
	relayReach,
	useGitProxyPush,
} from "./git-relay";

/**
 * The headers a hop sets for itself, which the relay neither forwards nor passes back. A body the
 * relay's own fetch decoded is passed back decoded, so its coding and length go too.
 */
const HOP = new Set([
	"connection",
	"keep-alive",
	"proxy-authorization",
	"proxy-connection",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"host",
	"content-length",
]);
const DECODED = new Set(["content-encoding", "content-length", "transfer-encoding", "connection"]);

/** One launch's relayed base URLs, the agent's in place of Chopin's. */
export type RelayedLaunch = {
	/** Each granted provider's base URL on the relay, standing for its `baseUrl` on Chopin. */
	baseUrls: Partial<Record<AiProvider, string>>;
	/** The models.dev catalog's base URL on the relay, which answers a live launch alone. */
	catalogUrl: string;
	/**
	 * Relays the launch that replaced this one from now on, under the same base URLs: the agent keeps
	 * the stand-ins it was given, and the relay sends each request with the new launch's credential
	 * and, in place of a stand-in it was first given, the new stand-in for the same provider.
	 */
	replace(launch: string, providers: AiProviderGrant[], expiresAt?: number): void;
	/** Stops relaying for the launch. */
	close(): void;
};

/**
 * A loopback relay between a run's agent and Chopin's credential proxy. The agent sends each
 * provider's requests to the relay with the stand-in it was given; the relay adds the launch's own
 * credential (`x-chopin-launch`), which stays in the connector's memory, and forwards them to that
 * provider's base URL on Chopin and nowhere else. So the agent, its tools and its files never hold
 * the launch's credential, and a stand-in copied out of the agent's sandbox reaches nothing.
 */
export type AiRelay = {
	/** The relay's `host:port`, which a sandbox's proxy allows. */
	host: string;
	/**
	 * Relays one launch under a random path of its own. `ended` hears, once, that the launch has
	 * ended (an end, a revoked machine, an archived document, its deadline, its run ending), which
	 * the relay learns when Chopin's proxy refuses the agent a request as one for an ended or unknown
	 * stand-in and Chopin, asked with the credential of the launch the request was sent with, says
	 * that launch is no longer live (`GET /api/v1/ai/launch`). A provider's own refusal, a stand-in
	 * the agent got wrong on a live launch, and the end of a launch a renewal has since replaced end
	 * nothing. Once ended, the relay refuses the launch's requests itself.
	 */
	open(
		launch: string,
		providers: AiProviderGrant[],
		ended?: () => void,
		expiresAt?: number,
	): RelayedLaunch;
	openGit?(options: GitRelayOptions): RelayedGit;
	openBridge?(options: BridgeRelayOptions): RelayedBridge;
	openMcp?(options: McpRelayOptions): RelayedMcp;
	openPlanner?(options: PlannerRelayOptions): RelayedPlanner;
	close(): Promise<void>;
};

type Held = {
	launch: string;
	providers: AiProviderGrant[];
	/** The stand-in the agent was given for each provider, when the launch it relays now replaced it. */
	given: Map<string, string>;
	/**
	 * The launch's deadline, when the run renews it: past it, the run is still asking for the next
	 * one, so the agent is told to try again rather than the run ended.
	 */
	expiresAt?: number;
	ended?: () => void;
	told: boolean;
	/** Chopin being asked whether a launch is live, by its credential, once for every refusal meanwhile. */
	asking: Map<string, Promise<boolean>>;
};

/** The launch a request was sent with, which every decision about its answer is about. */
type Used = Pick<Held, "launch" | "providers" | "expiresAt">;

/** A relay key's SHA-256, by which a key given in a header finds its launch. */
const keyDigest = (key: string) => createHash("sha256").update(key).digest("base64url");

function refusal(status: number, code: string) {
	return Response.json({ code }, { status, headers: { "cache-control": "no-store" } });
}

/**
 * How far before a launch's deadline, by the connector's clock, a refusal that it ended is taken as
 * the deadline passing by Chopin's clock, which may run ahead: the run is renewing it, not over.
 */
export const DEADLINE_SKEW_MS = 5 * 60_000;

/** Whether a launch's deadline, when it has one, is `skew` or less away by the connector's clock. */
function lapsed(expiresAt: number | undefined, skew = 0) {
	return expiresAt !== undefined && Date.now() >= expiresAt - skew;
}

/**
 * What the relay answers while the run it relays for is renewing a launch past its deadline, in the
 * shape Chopin's proxy refuses in: a refusal an agent tries again, never the run's end.
 */
function renewing() {
	return Response.json(
		{
			error: {
				message: "This run's access to its AI models is being renewed. Try again in a moment.",
				type: "chopin_proxy",
				code: "launch-renewing",
			},
		},
		{ status: 503, headers: { "cache-control": "no-store", "retry-after": "30" } },
	);
}

/** What the relay answers for a launch it knows ended, in the shape Chopin's proxy refuses in. */
function ended() {
	return Response.json(
		{
			error: {
				message: "The launch this key was given to has ended.",
				type: "chopin_proxy",
				code: "launch-ended",
			},
		},
		{ status: 401, headers: { "cache-control": "no-store" } },
	);
}

/**
 * The code of a refusal Chopin's proxy answered, in the shape it answers in (`{ error: { type:
 * "chopin_proxy", code } }`), when it is one that may mean the launch ended: `launch-ended` or
 * `unknown-placeholder`. A provider's own answer, a 401 among them, is none.
 */
async function endRefusal(response: Response) {
	if (response.status !== 401) return undefined;
	try {
		let answer = await response.clone().json() as { error?: { type?: unknown; code?: unknown } };
		let code = answer?.error?.type === "chopin_proxy" ? answer.error.code : undefined;
		return code === "launch-ended" || code === "unknown-placeholder" ? code : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Starts the relay on loopback. The base URLs it hands out name it by `reachedAs`, the name its
 * agents reach this machine's loopback by (a sandbox's `HOST_NAME`, through its proxy), or else by
 * its loopback address.
 */
export function startAiRelay(options: { fetch?: typeof fetch; reachedAs?: string } = {}): AiRelay {
	let send = options.fetch ?? fetch;
	let launches = new Map<string, Held>();
	let gitLaunches = new Map<string, HeldGit>();
	/** The same launches by their key's SHA-256, for a request that carries the key in a header: the lookup times the digest, not the key. */
	let gitLaunchesByDigest = new Map<string, HeldGit>();
	let bridgeLaunches = new Map<string, HeldBridge>();
	let mcpLaunches = new Map<string, HeldMcp>();
	let plannerLaunches = new Map<string, HeldPlanner>();
	let uniqueKey = (): string => {
		for (;;) {
			let key = randomBytes(32).toString("base64url");
			if (
				!launches.has(key)
				&& !gitLaunches.has(key)
				&& !bridgeLaunches.has(key)
				&& !mcpLaunches.has(key)
				&& !plannerLaunches.has(key)
			) {
				return key;
			}
		}
	};
	/**
	 * Whether Chopin says the launch a request used is over, asked with its own credential after its
	 * proxy refused the request with `code`. A Chopin from before it answered this says nothing
	 * (404), and then only its `launch-ended` is taken at its word; one that can't be asked ends
	 * nothing.
	 */
	let over = async (used: Used, code: string): Promise<boolean> => {
		let first = used.providers[0];
		if (!first) return false;
		try {
			let answer = await send(`${new URL(first.baseUrl).origin}${AI_PROXY_PATH}/launch`, {
				headers: { [AI_LAUNCH_HEADER]: used.launch },
				redirect: "manual",
				signal: AbortSignal.timeout(10_000),
			});
			if (answer.status === 404) {
				await answer.body?.cancel();
				return code === "launch-ended";
			}
			if (!answer.ok) {
				await answer.body?.cancel();
				return false;
			}
			let { state } = await answer.json() as { state?: unknown };
			return state === "ended";
		} catch {
			return false;
		}
	};
	let server = Bun.serve<PlannerSocketData>({
		hostname: "127.0.0.1",
		port: 0,
		// A model's answer can pause for minutes while it reasons.
		idleTimeout: 0,
		websocket: plannerRelayWebSocket,
		async fetch(request, bunServer) {
			let url = new URL(request.url);
			let [, key = "", provider = ""] = url.pathname.split("/");
			// A key is 43 base64url characters, never "git": `/git/…` is the keyless route, whose key is in a header.
			if (key === "git") {
				let heldGit = gitLaunchesByDigest.get(
					keyDigest(request.headers.get(GIT_RELAY_KEY_HEADER) ?? ""),
				);
				if (!heldGit) return refusal(404, "no-launch");
				return await handleGitRelayRequest(
					request,
					url,
					url.pathname.slice("/git".length),
					heldGit,
					send,
					{ redirects: false },
				);
			}
			if (provider === "git") {
				let heldGit = gitLaunches.get(key);
				if (!heldGit) return refusal(404, "no-launch");
				let rest = url.pathname.slice(`/${key}/git`.length);
				return await handleGitRelayRequest(request, url, rest, heldGit, send);
			}
			if (provider === "bridge") {
				let heldBridge = bridgeLaunches.get(key);
				if (!heldBridge) return refusal(404, "no-launch");
				let rest = url.pathname.slice(`/${key}/bridge`.length);
				return await handleBridgeRelayRequest(request, url, rest, heldBridge, send);
			}
			if (provider === "mcp") {
				let heldMcp = mcpLaunches.get(key);
				if (!heldMcp) return refusal(404, "no-launch");
				let rest = url.pathname.slice(`/${key}/mcp`.length);
				return await handleMcpRelayRequest(request, url, rest, heldMcp, send);
			}
			if (provider === "planner") {
				let heldPlanner = plannerLaunches.get(key);
				if (!heldPlanner) return refusal(404, "no-launch");
				let rest = url.pathname.slice(`/${key}/planner`.length);
				return await handlePlannerRelayUpgrade(request, url, rest, heldPlanner, bunServer);
			}
			let held = launches.get(key);
			if (!held) return refusal(404, "no-launch");
			if (held.told) return ended();
			if (lapsed(held.expiresAt)) return renewing();
			let used: Used = {
				launch: held.launch,
				providers: held.providers,
				...(held.expiresAt !== undefined ? { expiresAt: held.expiresAt } : {}),
			};
			let rest = url.pathname.slice(`/${key}/${provider}`.length);
			if (rest && !rest.startsWith("/")) return refusal(404, "route");
			let current = (text: string) => {
				for (let [provider, given] of held.given) {
					let now = held.providers.find(grant => grant.provider === provider)?.placeholder;
					if (now && now !== given) text = text.replaceAll(given, now);
				}
				return text;
			};
			let headers = new Headers();
			for (let [name, value] of request.headers) {
				if (!HOP.has(name) && name !== AI_LAUNCH_HEADER) headers.set(name, current(value));
			}
			headers.set(AI_LAUNCH_HEADER, held.launch);
			headers.set("accept-encoding", "identity");
			let target: string;
			if (provider === "models.dev") {
				let first = held.providers[0];
				if (!first) return refusal(404, "no-launch");
				target = `${new URL(first.baseUrl).origin}${AI_PROXY_PATH}/models.dev${rest}`;
				headers.set("authorization", `Bearer ${first.placeholder}`);
			} else {
				let grant = held.providers.find(value => value.provider === provider);
				if (!grant) return refusal(404, "other-provider");
				target = `${grant.baseUrl}${rest}`;
			}
			let answer: Response;
			try {
				answer = await send(`${target}${current(url.search)}`, {
					method: request.method,
					headers,
					...(request.method === "GET" || request.method === "HEAD"
						? {}
						: { body: request.body, duplex: "half" as const }),
					redirect: "manual",
					signal: request.signal,
				});
			} catch {
				return refusal(502, "chopin-unreachable");
			}
			let code = held.told ? undefined : await endRefusal(answer);
			if (code) {
				let replaced = () => held.launch !== used.launch;
				let asking = replaced() ? undefined : held.asking.get(used.launch);
				if (!asking && !replaced()) {
					let asked = over(used, code);
					let done = () => held.asking.delete(used.launch);
					background("forget an ended launch's question", asked.then(done, done));
					asking = asked;
					held.asking.set(used.launch, asking);
				}
				let gone = !!await asking;
				// A launch a renewal replaced since the request was sent may well have ended: the agent
				// tries again with the one that replaced it. A launch that only reached its deadline, by
				// Chopin's clock, is being renewed. Neither ends the run.
				if (replaced() || gone && lapsed(used.expiresAt, DEADLINE_SKEW_MS)) {
					await answer.body?.cancel();
					return renewing();
				}
				if (gone && !held.told) {
					held.told = true;
					held.ended?.();
				}
			}
			let returned = new Headers();
			for (let [name, value] of answer.headers) {
				if (!DECODED.has(name)) returned.append(name, value);
			}
			return new Response(answer.body, { status: answer.status, headers: returned });
		},
	});
	let host = `127.0.0.1:${server.port}`;
	return {
		host,
		open(launch, providers, ended, expiresAt) {
			let key = uniqueKey();
			let held: Held = {
				launch,
				providers,
				given: new Map(providers.map(grant => [grant.provider, grant.placeholder])),
				...(expiresAt !== undefined ? { expiresAt } : {}),
				...(ended ? { ended } : {}),
				told: false,
				asking: new Map(),
			};
			launches.set(key, held);
			let base = `http://${options.reachedAs ?? "127.0.0.1"}:${server.port}/${key}`;
			return {
				baseUrls: Object.fromEntries(
					providers.map(grant => [grant.provider, `${base}/${grant.provider}`]),
				),
				catalogUrl: `${base}/models.dev`,
				replace(next, nextProviders, nextExpiresAt) {
					held.launch = next;
					held.providers = nextProviders;
					if (nextExpiresAt === undefined) delete held.expiresAt;
					else held.expiresAt = nextExpiresAt;
				},
				// A request still asking Chopin about the launch tells the run nothing once it is closed.
				close: () => {
					held.told = true;
					launches.delete(key);
				},
			};
		},
		openGit(gitOptions) {
			let held = createHeldGit(gitOptions);
			let key = uniqueKey();
			gitLaunches.set(key, held);
			gitLaunchesByDigest.set(keyDigest(key), held);
			let headerBaseUrl = `http://${options.reachedAs ?? "127.0.0.1"}:${server.port}/git`;
			let hostHeaderBaseUrl = `http://127.0.0.1:${server.port}/git`;
			let baseUrl = `http://${options.reachedAs ?? "127.0.0.1"}:${server.port}/${key}/git`;
			let hostBaseUrl = `http://127.0.0.1:${server.port}/${key}/git`;
			let repository = `${held.owner}/${held.name}`;
			return {
				url: `${baseUrl}/${repository}`,
				baseUrl,
				hostUrl: `${hostBaseUrl}/${repository}`,
				hostBaseUrl,
				headerBaseUrl,
				hostHeaderBaseUrl,
				key,
				proxyPush: held.proxyPush,
				close() {
					closeHeldGit(held);
					gitLaunches.delete(key);
					gitLaunchesByDigest.delete(keyDigest(key));
				},
			};
		},
		openBridge(bridgeOptions) {
			let held = createHeldBridge(bridgeOptions);
			let key = uniqueKey();
			bridgeLaunches.set(key, held);
			let url = `http://${options.reachedAs ?? "127.0.0.1"}:${server.port}/${key}/bridge`;
			let hostUrl = `http://127.0.0.1:${server.port}/${key}/bridge`;
			return {
				url,
				hostUrl,
				key,
				close() {
					closeHeldBridge(held);
					bridgeLaunches.delete(key);
				},
			};
		},
		openMcp(mcpOptions) {
			let standIn = mintStandIn(MCP_STANDIN_PREFIX);
			let held = createHeldMcp(mcpOptions, standIn);
			let key = uniqueKey();
			mcpLaunches.set(key, held);
			let url = `http://${options.reachedAs ?? "127.0.0.1"}:${server.port}/${key}/mcp`;
			let hostUrl = `http://127.0.0.1:${server.port}/${key}/mcp`;
			return {
				url,
				hostUrl,
				key,
				standIn,
				close() {
					closeHeldMcp(held);
					mcpLaunches.delete(key);
				},
			};
		},
		openPlanner(plannerOptions) {
			let standIn = mintStandIn(PLANNER_STANDIN_PREFIX);
			let held = createHeldPlanner(plannerOptions, standIn);
			let key = uniqueKey();
			plannerLaunches.set(key, held);
			let url = `http://${options.reachedAs ?? "127.0.0.1"}:${server.port}/${key}/planner`;
			let hostUrl = `http://127.0.0.1:${server.port}/${key}/planner`;
			return {
				url,
				hostUrl,
				key,
				standIn,
				close() {
					closeHeldPlanner(held);
					plannerLaunches.delete(key);
				},
			};
		},
		close: async () => {
			launches.clear();
			for (let held of gitLaunches.values()) {
				closeHeldGit(held);
			}
			gitLaunches.clear();
			gitLaunchesByDigest.clear();
			for (let held of bridgeLaunches.values()) {
				closeHeldBridge(held);
			}
			bridgeLaunches.clear();
			for (let held of mcpLaunches.values()) {
				closeHeldMcp(held);
			}
			mcpLaunches.clear();
			for (let held of plannerLaunches.values()) {
				closeHeldPlanner(held);
			}
			plannerLaunches.clear();
			await server.stop(true);
		},
	};
}
