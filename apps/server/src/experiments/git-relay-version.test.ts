import { afterEach, expect, test } from "bun:test";
import { serverGitRelay } from "../../../connector/src/machine";
import { Admission } from "../auth/admission";
import { AllowedTeams } from "../auth/teams";
import { Machines } from "../auth/machines";
import { Sessions } from "../auth/session";
import { Router } from "../http/router";
import { MemoryStorage } from "../storage/memory/adapter";
import { CONNECTOR_PROTOCOLS, registerExperimentRoutes } from "./routes";

let stops: Array<() => unknown> = [];
let now = () => new Date();
afterEach(async () => {
	for (let stop of stops.splice(0)) await stop();
});

async function serveVersion(
	durable: boolean,
	extra: {
		githubTools?: true;
		gitProxy?: { secret: string };
		gitProxyPush?: true;
		gitRelayOff?: true;
		app?: unknown;
	} = {},
) {
	let storage = new MemoryStorage();
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let config = {
		origin: "http://127.0.0.1",
		appSlug: "test",
		clientId: "test",
		clientSecret: "secret",
		encryptionKey: new Uint8Array(32).fill(3),
		...(extra.githubTools ? { githubTools: true as const } : {}),
		...(extra.gitProxy ? { gitProxy: extra.gitProxy } : {}),
		...(extra.gitProxyPush ? { gitProxyPush: true as const } : {}),
		...(extra.gitRelayOff ? { gitRelayOff: true as const } : {}),
	};
	let machines = new Machines(storage, now, {
		key: durable ? config.encryptionKey : undefined,
		lease: () => lease,
	});
	let router = new Router();
	let auth = {
		storage,
		sessions: new Sessions(storage, true),
		github: {} as never,
		config,
		admission: new Admission(config, {} as never),
		teams: new AllowedTeams([], {
			app: undefined,
			store: storage.allowedTeams,
			lease: () => lease,
		}),
		clock: now,
		machines,
	};
	registerExperimentRoutes(router, auth as never, {
		lease: () => lease,
		changed: () => {},
		context: async () => ({ source: "", revision: 0 }),
		canMutate: async () => true,
		connectorVersion: "0.1.3",
		...(extra.app ? { app: extra.app as never } : {}),
	});
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			return (await router.handle(request)) ?? new Response(null, { status: 404 });
		},
	});
	stops.push(() => server.stop(true));
	return `http://127.0.0.1:${server.port}`;
}

test("serverGitRelay agrees with the real GET /api/connector/version route with and without gitRelay", async () => {
	let capableUrl = await serveVersion(true);
	let legacyUrl = await serveVersion(false);

	let capableBody = await (await fetch(`${capableUrl}/api/connector/version`)).json();
	expect(capableBody).toEqual({
		protocol: CONNECTOR_PROTOCOLS,
		version: "0.1.3",
		gitRelay: true,
		poolMachineDeleted: true,
		poolVmScaleSet: true,
	});
	expect(await serverGitRelay(capableUrl, AbortSignal.timeout(5_000))).toBe(true);

	let legacyBody = await (await fetch(`${legacyUrl}/api/connector/version`)).json();
	expect(legacyBody).toEqual({
		protocol: CONNECTOR_PROTOCOLS,
		version: "0.1.3",
		poolMachineDeleted: true,
		poolVmScaleSet: true,
	});
	expect(await serverGitRelay(legacyUrl, AbortSignal.timeout(5_000))).toBe(false);

	let noProxyUrl = await serveVersion(true, { githubTools: true, app: {} });
	expect(await (await fetch(`${noProxyUrl}/api/connector/version`)).json()).toEqual({
		protocol: CONNECTOR_PROTOCOLS,
		version: "0.1.3",
		gitRelay: true,
		poolMachineDeleted: true,
		poolVmScaleSet: true,
	});

	let noProxyPushUrl = await serveVersion(true, {
		githubTools: true,
		gitProxy: { secret: "g".repeat(40) },
		app: {},
	});
	expect(await (await fetch(`${noProxyPushUrl}/api/connector/version`)).json()).toEqual({
		protocol: CONNECTOR_PROTOCOLS,
		version: "0.1.3",
		gitRelay: true,
		poolMachineDeleted: true,
		poolVmScaleSet: true,
	});

	let githubToolsUrl = await serveVersion(true, {
		githubTools: true,
		gitProxy: { secret: "g".repeat(40) },
		gitProxyPush: true,
		app: {},
	});
	expect(await (await fetch(`${githubToolsUrl}/api/connector/version`)).json()).toEqual({
		protocol: CONNECTOR_PROTOCOLS,
		version: "0.1.3",
		gitRelay: true,
		gitPush: true,
		githubTools: true,
		poolMachineDeleted: true,
		poolVmScaleSet: true,
	});

	let relayOffUrl = await serveVersion(true, {
		githubTools: true,
		gitProxy: { secret: "g".repeat(40) },
		gitProxyPush: true,
		gitRelayOff: true,
		app: {},
	});
	expect(await (await fetch(`${relayOffUrl}/api/connector/version`)).json()).toEqual({
		protocol: CONNECTOR_PROTOCOLS,
		version: "0.1.3",
		poolMachineDeleted: true,
		poolVmScaleSet: true,
	});
});
