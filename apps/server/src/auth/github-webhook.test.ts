import { describe, expect, it } from "bun:test";
import { createHmac } from "node:crypto";

import { GitHubError, GitHubTokenError } from "../github/client";
import { Router } from "../http/router";
import { StorageError } from "../storage/errors";
import { MemoryStorage } from "../storage/memory/adapter";
import {
	basePush,
	registerGitHubWebhook,
	signedBy,
	WEBHOOK_MAX_BYTES,
	WEBHOOK_READS_AT_ONCE,
} from "./github-webhook";
import { registerAuthRoutes } from "./routes";
import { Sessions } from "./session";

import type { AuthConfig } from "./config";
import type { SessionEnd } from "./session";
import type { GitHub, GitHubTokenGrant, GitHubUser } from "../github/client";
import type { StorageAdapter } from "../storage/port";

const ORIGIN = "https://chopin.test";
const SECRET = "a-webhook-secret-of-at-least-32-characters";
const CONFIG: AuthConfig = {
	origin: ORIGIN,
	appSlug: "chopin-test",
	clientId: "client-id",
	clientSecret: "client-secret",
	encryptionKey: new Uint8Array(32).fill(7),
	webhookSecret: SECRET,
};
const DELIVERY = "72d3162e-cc78-11e3-81ab-4c9367dc0958";
const ANOTHER = "0b5c3a5e-8f6e-11f1-9b1e-1f2c3d4e5f60";

function cookies(response: Response): string[] {
	return (response.headers as Headers & { getSetCookie(): string[] }).getSetCookie()
		.map(cookie => cookie.split(";", 1)[0]!);
}

function signature(body: string, secret = SECRET): string {
	return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/** The payload of `login` revoking the App, as GitHub sends it. */
function revocation(login: string, action = "revoked") {
	return {
		action,
		sender: { login, id: 583231, node_id: `U_${login}`, type: "User", site_admin: false },
	};
}

/**
 * GitHub as sign-in sees it: `account` signs in next, each token names its account, and revoking a
 * person's authorization ends every token and refresh token they hold.
 */
function fakeGitHub() {
	let issued = 0;
	let revoked = new Set<string>();
	let github = {
		account: "alice",
		/** While set, GitHub can't say whether it takes a token. */
		down: false,
		/** The person revokes the App on GitHub: every token of theirs so far stops working. */
		revoke(login: string) {
			for (let n = 1; n <= issued; n++) {
				revoked.add(`ghu_${login}_${n}`);
				revoked.add(`ghr_${login}_${n}`);
			}
		},
		authorize(input: Parameters<GitHub["authorize"]>[0]) {
			let url = new URL("https://github.test/authorize");
			url.searchParams.set("state", input.state);
			return url.href;
		},
		async exchange(): Promise<GitHubTokenGrant> {
			issued++;
			return {
				accessToken: `ghu_${github.account}_${issued}`,
				accessExpiresIn: 28_800,
				refreshToken: `ghr_${github.account}_${issued}`,
				refreshExpiresIn: 15_897_600,
			};
		},
		async refresh(input: { refreshToken: string }): Promise<GitHubTokenGrant> {
			if (revoked.has(input.refreshToken)) {
				throw new GitHubTokenError("GitHub rejected the token refresh", 401, true);
			}
			return github.exchange();
		},
		async revokeToken() {},
		async checkToken(input: { accessToken: string }): Promise<boolean> {
			if (github.down) throw new GitHubError("GitHub token check is unavailable");
			return !revoked.has(input.accessToken);
		},
		async user(token: string): Promise<GitHubUser> {
			if (revoked.has(token)) throw new GitHubError("Bad credentials", 401);
			let login = token.split("_")[1]!;
			return { id: `U_${login}`, login, avatarUrl: "" };
		},
		invalidate() {},
	};
	return github;
}

/** One Chopin server process over `storage`, as it serves `/auth` and the webhook. */
function server(
	storage: MemoryStorage,
	github: ReturnType<typeof fakeGitHub>,
	clock: { now: Date },
	config: AuthConfig = CONFIG,
) {
	let router = new Router();
	let lease = { writing: true };
	let ended: (SessionEnd & { id: string })[] = [];
	/** Each ended sign-in waits on this before its end is done, as Planner work winds down. */
	let ending = { wait: Promise.resolve() };
	let revoked: { userId: string; before: Date }[] = [];
	let auth = registerAuthRoutes(router, {
		config,
		storage,
		github: github as Partial<GitHub> as GitHub,
		clock: () => clock.now,
		writer: () => lease.writing,
		onSessionRevoked: async (id, end) => {
			if (end) ended.push({ id, ...end });
			await ending.wait;
		},
		onGitHubRevoked: (userId, before) => revoked.push({ userId, before }),
	});
	let handle = async (path: string, init: RequestInit = {}) =>
		(await router.handle(new Request(new URL(path, ORIGIN), init)))!;

	/** `login` signs in through GitHub: their new login's cookie. */
	async function signIn(login: string): Promise<string> {
		github.account = login;
		let started = await handle("/auth/github");
		let state = new URL(started.headers.get("location")!).searchParams.get("state")!;
		let back = await handle(`/auth/github/callback?code=code&state=${state}`, {
			headers: { cookie: cookies(started)[0]! },
		});
		expect(back.status).toBe(303);
		return cookies(back).find(value => value.startsWith("__Host-chopin_session="))!;
	}

	/** Posts a delivery GitHub signed with `secret`. */
	async function deliver(
		event: string,
		payload: unknown,
		{ delivery = DELIVERY, secret = SECRET }: { delivery?: string; secret?: string } = {},
	): Promise<Response> {
		let body = JSON.stringify(payload);
		return handle("/api/github/webhook", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				// As GitHub sends every delivery.
				"content-length": String(Buffer.byteLength(body)),
				"x-github-event": event,
				"x-github-delivery": delivery,
				"x-hub-signature-256": signature(body, secret),
			},
			body,
		});
	}

	return { auth, lease, ended, ending, revoked, handle, signIn, deliver };
}

/** The login id `cookie` names. */
function idOf(cookie: string): string {
	return cookie.split("=")[1]!.split(".")[0]!;
}

function setup(config: AuthConfig = CONFIG) {
	let storage = new MemoryStorage();
	let github = fakeGitHub();
	let clock = { now: new Date("2026-09-01T09:00:00.000Z") };
	let one = server(storage, github, clock, config);
	let advance = (ms = 60_000) => {
		clock.now = new Date(clock.now.getTime() + ms);
	};
	return {
		...one,
		storage,
		github,
		clock,
		advance,
		another: () => server(storage, github, clock, config),
	};
}

/** A body that arrives a chunk at a time and never ends; `pulled` counts what was read of it. */
function endless() {
	let pulled = { chunks: 0 };
	let chunk = new Uint8Array(1024).fill(32);
	let stream = new ReadableStream<Uint8Array>({
		async pull(controller) {
			pulled.chunks++;
			if (pulled.chunks > 1) await Bun.sleep(10);
			controller.enqueue(chunk);
		},
	}, { highWaterMark: 0 });
	return { stream, pulled };
}

describe("the GitHub App's webhook", () => {
	it("checks a signature as GitHub computes it", () => {
		// GitHub's published example: secret "It's a Secret to Everybody", body "Hello, World!".
		let secret = "It's a Secret to Everybody";
		let body = new TextEncoder().encode("Hello, World!");
		let header = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
		expect(signedBy(secret, body, header)).toBe(true);
		expect(signedBy(secret, body, header.toUpperCase().replace("SHA256=", "sha256="))).toBe(true);
		expect(signedBy(secret, new TextEncoder().encode("Hello, World?"), header)).toBe(false);
		expect(signedBy("another secret", body, header)).toBe(false);
		expect(signedBy(secret, body, header.slice(0, -1))).toBe(false);
		expect(signedBy(secret, body, header.replace("sha256=", "sha1="))).toBe(false);
		expect(signedBy(secret, body, null)).toBe(false);
	});

	it("ends every sign-in of a person who revoked the App, and records their refusal", async () => {
		let { storage, github, ended, revoked, signIn, deliver, auth } = setup();
		let laptop = await signIn("alice");
		let phone = await signIn("alice");
		await signIn("bob");
		github.revoke("alice");

		let response = await deliver("github_app_authorization", revocation("alice"));
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ result: "refused" });
		expect(auth.sessions.signedIn("U_alice")).toBe(false);
		expect(auth.sessions.signedIn("U_bob")).toBe(true);
		let at = new Date("2026-09-01T09:00:00.000Z");
		expect(ended).toEqual([
			{ id: idOf(laptop), userId: "U_alice", because: "refused", before: at },
			{ id: idOf(phone), userId: "U_alice", because: "refused", before: at },
		]);
		expect(revoked).toEqual([{ userId: "U_alice", before: at }]);
		expect(await storage.githubRefusals.refusedAt("U_alice")).toEqual(
			new Date("2026-09-01T09:00:00.000Z"),
		);
		expect(await storage.githubRefusals.refusedAt("U_bob")).toBeUndefined();
		// Nothing a later process restores is left of either login.
		for (let cookie of [laptop, phone]) {
			expect(await storage.sessions.get(idOf(cookie), new Date("2026-09-01T09:00:00.000Z")))
				.toBeUndefined();
		}
	});

	it("records a refusal on the database's clock, and ends what was minted here by then on this process's clock, a minute ahead of it", async () => {
		let { storage, github, ended, revoked, signIn, deliver, clock } = setup();
		// The database's clock, which every process reads alike, a minute behind this one's.
		let adapter: StorageAdapter = storage;
		adapter.now = async () => new Date(clock.now.getTime() - 60_000);
		let laptop = await signIn("alice");
		github.revoke("alice");
		expect((await deliver("github_app_authorization", revocation("alice"))).status).toBe(200);
		expect(await storage.githubRefusals.refusedAt("U_alice")).toEqual(
			new Date("2026-09-01T08:59:00.000Z"),
		);
		let here = new Date("2026-09-01T09:00:00.000Z");
		expect(revoked).toEqual([{ userId: "U_alice", before: here }]);
		expect(ended).toEqual([{
			id: idOf(laptop),
			userId: "U_alice",
			because: "refused",
			before: here,
		}]);
	});

	it("changes nothing, reading nothing, for a delivery without a well-formed signature", async () => {
		let { storage, github, handle, signIn, deliver, auth } = setup();
		await signIn("alice");
		github.revoke("alice");
		expect(
			(await deliver("github_app_authorization", revocation("alice"), { secret: "a guess" }))
				.status,
		).toBe(401);
		for (
			let header of [
				undefined,
				"sha1=7d38cdd689735b008b3c702edd92eea23791c5f6",
				"sha256=1234",
				`sha256=${"g".repeat(64)}`,
			]
		) {
			let { stream, pulled } = endless();
			let response = await handle("/api/github/webhook", {
				method: "POST",
				headers: {
					"x-github-event": "github_app_authorization",
					"x-github-delivery": DELIVERY,
					...(header ? { "x-hub-signature-256": header } : {}),
				},
				body: stream,
			});
			expect(response.status).toBe(401);
			expect(pulled.chunks).toBe(0);
		}
		let body = JSON.stringify(revocation("alice"));
		for (
			let headers of [
				{ "x-github-delivery": DELIVERY },
				{ "x-github-event": "github_app_authorization" },
				{ "x-github-event": "github_app_authorization", "x-github-delivery": "../../x" },
			] as Record<string, string>[]
		) {
			let response = await handle("/api/github/webhook", {
				method: "POST",
				headers: { ...headers, "x-hub-signature-256": signature(body) },
				body,
			});
			expect(response.status).toBe(400);
		}
		expect(auth.sessions.signedIn("U_alice")).toBe(true);
		expect(await storage.githubRefusals.refusedAt("U_alice")).toBeUndefined();
		expect(await storage.githubRefusals.revocation(DELIVERY)).toBeUndefined();
		// None of it counts as the delivery: GitHub's own, sent later, does.
		expect((await deliver("github_app_authorization", revocation("alice"))).status).toBe(200);
		expect(auth.sessions.signedIn("U_alice")).toBe(false);
	});

	it("refuses a body larger than it reads, by its stated length or as it streams", async () => {
		let { storage, handle } = setup();
		let headers = {
			"x-github-event": "github_app_authorization",
			"x-github-delivery": DELIVERY,
			"x-hub-signature-256": signature(""),
		};
		let declared = endless();
		let refused = await handle("/api/github/webhook", {
			method: "POST",
			headers: { ...headers, "content-length": String(WEBHOOK_MAX_BYTES + 1) },
			body: declared.stream,
		});
		expect(refused.status).toBe(413);
		// Refused on its stated length, before any of it was read.
		expect(declared.pulled.chunks).toBeLessThanOrEqual(1);
		let chunk = new Uint8Array(64 * 1024).fill(32);
		let sent = 0;
		let streamed = await handle("/api/github/webhook", {
			method: "POST",
			headers,
			body: new ReadableStream<Uint8Array>({
				pull(controller) {
					if (sent > WEBHOOK_MAX_BYTES) return controller.close();
					sent += chunk.byteLength;
					controller.enqueue(chunk);
				},
			}),
		});
		expect(streamed.status).toBe(413);
		// It stopped reading once the stream passed the limit.
		expect(sent).toBeLessThanOrEqual(WEBHOOK_MAX_BYTES + 2 * chunk.byteLength);
		expect(await storage.githubRefusals.revocation(DELIVERY)).toBeUndefined();
	});

	it("stops reading a body that takes too long, and reads only so many at once", async () => {
		let storage = new MemoryStorage();
		let router = new Router();
		registerGitHubWebhook(router, {
			secret: SECRET,
			storage,
			sessions: new Sessions(storage, true),
			readMs: 300,
		});
		let post = (stream: ReadableStream<Uint8Array>) =>
			router.handle(
				new Request(`${ORIGIN}/api/github/webhook`, {
					method: "POST",
					headers: {
						"x-github-event": "github_app_authorization",
						"x-github-delivery": DELIVERY,
						"x-hub-signature-256": signature(""),
					},
					body: stream,
				}),
			) as Promise<Response>;
		let slow = Array.from({ length: WEBHOOK_READS_AT_ONCE }, () => post(endless().stream));
		await Bun.sleep(50);
		let extra = endless();
		let busy = await post(extra.stream);
		expect(busy.status).toBe(503);
		expect(busy.headers.get("retry-after")).toBe("1");
		expect(extra.pulled.chunks).toBe(0);
		for (let response of await Promise.all(slow)) expect(response.status).toBe(408);
	});

	it("reads a delivery of exactly the largest size it takes, by its stated length or streamed in pieces", async () => {
		let payload = (pad: number) => JSON.stringify({ ...revocation("alice"), pad: "p".repeat(pad) });
		let largest = payload(WEBHOOK_MAX_BYTES - payload(0).length);
		expect(Buffer.byteLength(largest)).toBe(WEBHOOK_MAX_BYTES);
		let headers = {
			"content-type": "application/json",
			"x-github-event": "github_app_authorization",
			"x-hub-signature-256": signature(largest),
		};
		for (let how of ["stated", "streamed"] as const) {
			let { github, signIn, handle, auth } = setup();
			await signIn("alice");
			github.revoke("alice");
			let bytes = new TextEncoder().encode(largest);
			let response = await handle("/api/github/webhook", {
				method: "POST",
				headers: how === "stated"
					? { ...headers, "x-github-delivery": DELIVERY, "content-length": String(bytes.length) }
					: { ...headers, "x-github-delivery": ANOTHER },
				body: how === "stated" ? bytes : new ReadableStream<Uint8Array>({
					start(controller) {
						let third = Math.floor(bytes.length / 3);
						controller.enqueue(bytes.slice(0, third));
						controller.enqueue(bytes.slice(third, 2 * third));
						controller.enqueue(bytes.slice(2 * third));
						controller.close();
					},
				}),
			});
			expect([how, response.status, await response.json()]).toEqual([how, 200, {
				result: "refused",
			}]);
			expect(auth.sessions.signedIn("U_alice")).toBe(false);
		}
	});

	it("answers 503 to come back, taking nothing, while storage is unavailable, and 500 when it fails otherwise", async () => {
		for (let [failure, status] of [["unavailable", 503], ["corrupt", 500]] as const) {
			let { storage, github, signIn, deliver, auth } = setup();
			await signIn("alice");
			github.revoke("alice");
			storage.githubRefusals.revocation = async () => {
				throw new StorageError(failure, "storage failed");
			};
			let response = await deliver("github_app_authorization", revocation("alice"));
			expect([failure, response.status, response.headers.get("retry-after")]).toEqual([
				failure,
				status,
				status === 503 ? "1" : null,
			]);
			expect(auth.sessions.signedIn("U_alice")).toBe(true);
		}
	});

	it("answers within GitHub's wait whatever is slow, saying how far it got, and a redelivery confirms it", async () => {
		let storage = new MemoryStorage();
		let now = new Date("2026-09-01T09:00:00.000Z");
		await storage.users.put({ id: "U_alice", login: "alice", avatarUrl: "", now });
		let ending = Promise.withResolvers<void>();
		let sessions = new Sessions(storage, true, () => now, { onRevoked: () => ending.promise });
		await sessions.issue("U_alice", {
			accessToken: "ghu_alice",
			accessExpiresIn: 28_800,
			refreshToken: "ghr_alice",
			refreshExpiresIn: 15_897_600,
		});
		let router = new Router();
		registerGitHubWebhook(router, {
			secret: SECRET,
			storage,
			sessions,
			answerMs: 50,
		});
		let post = async () => {
			let body = JSON.stringify(revocation("alice"));
			let response = (await router.handle(
				new Request(`${ORIGIN}/api/github/webhook`, {
					method: "POST",
					headers: {
						"x-github-event": "github_app_authorization",
						"x-github-delivery": DELIVERY,
						"x-hub-signature-256": signature(body),
					},
					body,
				}),
			))!;
			return { status: response.status, body: await response.json() };
		};
		// Taking the delivery is slow: nothing is confirmed yet.
		let take = storage.githubRefusals.revoked.bind(storage.githubRefusals);
		let taking = Promise.withResolvers<void>();
		storage.githubRefusals.revoked = async (...taken) => {
			await taking.promise;
			return take(...taken);
		};
		expect(await post()).toEqual({
			status: 503,
			body: { error: "the delivery is still being taken" },
		});
		taking.resolve();
		await Bun.sleep(10);
		expect(await storage.githubRefusals.refusedAt("U_alice")).toEqual(now);
		// Taken, and its sign-ins gone from storage and this process, though telling of their end is
		// slow: a redelivery confirms it.
		expect(await post()).toEqual({ status: 200, body: { result: "already handled" } });
		expect(sessions.signedIn("U_alice")).toBe(false);
		ending.resolve();
	});

	it("takes a delivery once: redelivered after they signed in again, it ends nothing", async () => {
		let { storage, github, ended, revoked, signIn, deliver, advance, auth } = setup();
		await signIn("alice");
		github.revoke("alice");
		expect((await deliver("github_app_authorization", revocation("alice"))).status).toBe(200);
		advance();
		await signIn("alice");
		expect(await storage.githubRefusals.refusedAt("U_alice")).toBeUndefined();

		let redelivered = await deliver("github_app_authorization", revocation("alice"));
		expect(redelivered.status).toBe(200);
		expect(await redelivered.json()).toEqual({ result: "already handled" });
		expect(auth.sessions.signedIn("U_alice")).toBe(true);
		expect(await storage.githubRefusals.refusedAt("U_alice")).toBeUndefined();
		expect(ended).toHaveLength(1);
		expect(revoked.map(each => each.userId)).toEqual(["U_alice"]);

		// A revocation GitHub makes later is another delivery, and ends the new sign-in.
		github.revoke("alice");
		let next = await deliver("github_app_authorization", revocation("alice"), {
			delivery: ANOTHER,
		});
		expect(await next.json()).toEqual({ result: "refused" });
		expect(auth.sessions.signedIn("U_alice")).toBe(false);
	});

	it("refuses nothing while GitHub still takes a token of theirs: a stale or replayed delivery", async () => {
		let { storage, ended, revoked, signIn, deliver, auth } = setup();
		await signIn("alice");
		// GitHub never revoked alice: a captured body sent again, under any delivery ID.
		for (let delivery of [DELIVERY, ANOTHER]) {
			let response = await deliver("github_app_authorization", revocation("alice"), { delivery });
			expect(response.status).toBe(202);
			expect(await response.json()).toEqual({ result: "stale" });
		}
		expect(auth.sessions.signedIn("U_alice")).toBe(true);
		expect(await storage.githubRefusals.refusedAt("U_alice")).toBeUndefined();
		expect(ended).toEqual([]);
		expect(revoked).toEqual([]);
	});

	it("refuses nothing where a sign-in of theirs begins or is refreshed between GitHub's answer and the take, and holds a refreshed one pending", async () => {
		let { storage, github, signIn, deliver, advance, auth, ended } = setup();
		let first = await signIn("alice");
		github.revoke("alice");
		let take = storage.githubRefusals.revoked.bind(storage.githubRefusals);
		let again: string | undefined;
		storage.githubRefusals.revoked = async (...taking) => {
			// alice authorizes the App again and signs in between the check and the write.
			advance(1_000);
			again = await signIn("alice");
			return take(...taking);
		};
		let response = await deliver("github_app_authorization", revocation("alice"));
		// Signed in after GitHub was asked: nothing is taken, refused or held.
		expect([response.status, await response.json()]).toEqual([202, { result: "stale" }]);
		expect(await storage.githubRefusals.revocation(DELIVERY)).toBeUndefined();
		expect(again).toBeDefined();
		expect(auth.sessions.signedIn("U_alice")).toBe(true);
		expect(await storage.githubRefusals.status("U_alice")).toEqual({});
		expect(ended).toEqual([]);

		// Refreshed instead: its stored revision moves on before the take.
		let other = setup();
		let login = await other.signIn("alice");
		other.github.revoke("alice");
		let otherTake = other.storage.githubRefusals.revoked.bind(other.storage.githubRefusals);
		other.storage.githubRefusals.revoked = async (...taking) => {
			let stored = (await other.storage.sessions.get(idOf(login), other.clock.now))!;
			await other.storage.sessions.rotate(stored.id, stored.credentials!.revision, {
				...stored.credentials!,
				revision: stored.credentials!.revision + 1,
			});
			return otherTake(...taking);
		};
		let refreshed = await other.deliver("github_app_authorization", revocation("alice"));
		// GitHub's no said nothing of the refreshed sign-in: held pending, nothing refused.
		expect([refreshed.status, await refreshed.json()]).toEqual([202, { result: "pending" }]);
		expect(await other.storage.githubRefusals.revocation(DELIVERY)).toBeUndefined();
		expect(await other.storage.githubRefusals.refusedAt("U_alice")).toBeUndefined();
		expect((await other.storage.githubRefusals.pending("U_alice"))?.cause).toBe(
			"webhook-unconfirmed",
		);
		expect(first).toBeDefined();
	});

	it("ends launch tokens only as of the refusal: a sign-in while its sign-ins end keeps what it mints", async () => {
		let { github, signIn, deliver, advance, auth, ending, revoked, clock } = setup();
		await signIn("alice");
		github.revoke("alice");
		let held = Promise.withResolvers<void>();
		ending.wait = held.promise;
		let delivered = deliver("github_app_authorization", revocation("alice"));
		while (!revoked.length) await Bun.sleep(1);
		// Launch tokens minted on her word by now end; she authorizes the App again meanwhile.
		expect(revoked).toEqual([{ userId: "U_alice", before: new Date("2026-09-01T09:00:00.000Z") }]);
		advance(1_000);
		await signIn("alice");
		let signedInAgain = clock.now;
		held.resolve();
		expect(await (await delivered).json()).toEqual({ result: "refused" });
		expect(revoked).toHaveLength(1);
		expect(revoked[0]!.before.getTime()).toBeLessThan(signedInAgain.getTime());
		expect(auth.sessions.signedIn("U_alice")).toBe(true);
	});

	it("asks GitHub about the sign-ins storage keeps, which a process past its lease doesn't hold", async () => {
		let { storage, github, signIn, another, auth } = setup();
		await signIn("alice");
		let past = another();
		past.lease.writing = false;
		// GitHub still takes alice's token, which only storage and the writer hold.
		let stale = await past.deliver("github_app_authorization", revocation("alice"));
		expect(await stale.json()).toEqual({ result: "stale" });
		expect(await storage.githubRefusals.refusedAt("U_alice")).toBeUndefined();
		// Unreadable storage is no answer: nothing is taken, and the delivery can come again.
		let sealedOf = storage.sessions.sealedOf;
		storage.sessions.sealedOf = async () => {
			throw new StorageError("unavailable", "storage is unavailable");
		};
		let unread = await past.deliver("github_app_authorization", revocation("alice"), {
			delivery: ANOTHER,
		});
		expect(unread.status).toBe(503);
		expect(await storage.githubRefusals.revocation(ANOTHER)).toBeUndefined();
		storage.sessions.sealedOf = sealedOf;
		github.revoke("alice");
		let refused = await past.deliver("github_app_authorization", revocation("alice"), {
			delivery: ANOTHER,
		});
		expect(refused.status).toBe(503);
		expect(await storage.githubRefusals.refusedAt("U_alice")).toBeDefined();
		expect(auth.sessions.signedIn("U_alice")).toBe(true);
	});

	it("ends, for an older delivery redelivered while a newer refusal stands, only what came by its own time", async () => {
		let { github, signIn, deliver, advance, revoked, clock } = setup();
		await signIn("alice");
		github.revoke("alice");
		expect(await (await deliver("github_app_authorization", revocation("alice"))).json())
			.toEqual({ result: "refused" });
		let older = clock.now;
		// She authorizes the App again, a launch of hers is minted a token, and she revokes it again.
		advance();
		await signIn("alice");
		advance();
		github.revoke("alice");
		expect(
			await (await deliver("github_app_authorization", revocation("alice"), {
				delivery: ANOTHER,
			})).json(),
		).toEqual({ result: "refused" });
		let newer = clock.now;
		advance();
		expect(await (await deliver("github_app_authorization", revocation("alice"))).json())
			.toEqual({ result: "already handled" });
		expect(revoked).toEqual([
			{ userId: "U_alice", before: older },
			{ userId: "U_alice", before: newer },
			// The older delivery ends what was minted by its time, never what the newer refusal covers.
			{ userId: "U_alice", before: older },
		]);
	});

	it("ignores a delivery ID it took for another person's revocation", async () => {
		let { storage, github, signIn, deliver, auth } = setup();
		await signIn("alice");
		await signIn("bob");
		github.revoke("alice");
		github.revoke("bob");
		expect((await deliver("github_app_authorization", revocation("alice"))).status).toBe(200);
		let reused = await deliver("github_app_authorization", revocation("bob"));
		expect(reused.status).toBe(202);
		expect(await reused.json()).toEqual({ result: "ignored" });
		expect(auth.sessions.signedIn("U_bob")).toBe(true);
		expect(await storage.githubRefusals.refusedAt("U_bob")).toBeUndefined();
	});

	it("ends nothing of a sign-in made while GitHub is asked about their tokens", async () => {
		let { storage, github, signIn, deliver, advance, auth, ended } = setup();
		await signIn("alice");
		github.revoke("alice");
		let check = github.checkToken.bind(github);
		let asked = Promise.withResolvers<void>();
		let answer = Promise.withResolvers<void>();
		github.checkToken = async input => {
			asked.resolve();
			await answer.promise;
			return check(input);
		};
		let delivered = deliver("github_app_authorization", revocation("alice"));
		await asked.promise;
		// alice authorizes the App again and signs in while GitHub answers about her old token.
		advance(1_000);
		let again = await signIn("alice");
		answer.resolve();
		// Her sign-ins changed while GitHub was asked: its no says nothing of them, and nothing is
		// taken or held, as she signed in after it was asked. Redelivered, the delivery finds her new
		// token taken.
		let response = await delivered;
		expect([response.status, await response.json()]).toEqual([202, { result: "stale" }]);
		expect(await storage.githubRefusals.revocation(DELIVERY)).toBeUndefined();
		expect(await storage.githubRefusals.pending("U_alice")).toBeUndefined();
		let redelivered = await deliver("github_app_authorization", revocation("alice"));
		expect(await redelivered.json()).toEqual({ result: "stale" });
		expect(again).toBeDefined();
		expect(auth.sessions.signedIn("U_alice")).toBe(true);
		expect(await storage.githubRefusals.refusedAt("U_alice")).toBeUndefined();
		expect(ended).toEqual([]);
	});

	it("holds the person pending while GitHub can't say whether it takes their token, and refuses them once it can", async () => {
		let { storage, github, signIn, deliver, auth } = setup();
		await signIn("alice");
		github.revoke("alice");
		github.down = true;
		let response = await deliver("github_app_authorization", revocation("alice"));
		// Taken, not confirmed: nothing new is minted on their word, and what runs goes on.
		expect([response.status, await response.json()]).toEqual([202, { result: "pending" }]);
		expect(await storage.githubRefusals.revocation(DELIVERY)).toBeUndefined();
		expect(await storage.githubRefusals.status("U_alice")).toMatchObject({
			pending: { cause: "webhook-unconfirmed" },
		});
		expect(auth.sessions.signedIn("U_alice")).toBe(true);
		// A redelivery once GitHub answers confirms it.
		github.down = false;
		expect(await (await deliver("github_app_authorization", revocation("alice"))).json())
			.toEqual({ result: "refused" });
		expect(await storage.githubRefusals.pending("U_alice")).toBeUndefined();
		expect(auth.sessions.signedIn("U_alice")).toBe(false);
	});

	it("ends a pending revocation at once when a redelivery finds GitHub still takes a token of theirs", async () => {
		let { storage, github, signIn, deliver, advance, auth } = setup();
		await signIn("alice");
		// A delivery replayed, or sent before they authorized again: GitHub still takes their token, but
		// can't say so just now.
		github.down = true;
		expect(await (await deliver("github_app_authorization", revocation("alice"))).json())
			.toEqual({ result: "pending" });
		github.down = false;
		advance(1_000);
		// Storage can't end the pending refusal just then: nothing is kept, and the redelivery ends it.
		let settle = storage.githubRefusals.settle.bind(storage.githubRefusals);
		storage.githubRefusals.settle = async () => {
			throw new StorageError("unavailable", "storage is unavailable");
		};
		let failed = await deliver("github_app_authorization", revocation("alice"));
		expect(failed.status).toBe(503);
		expect(await storage.githubRefusals.revocation(DELIVERY)).toBeUndefined();
		expect(await storage.githubRefusals.pending("U_alice")).toBeDefined();
		storage.githubRefusals.settle = settle;
		expect(await (await deliver("github_app_authorization", revocation("alice"))).json())
			.toEqual({ result: "stale" });
		expect(await storage.githubRefusals.status("U_alice")).toEqual({});
		expect(auth.sessions.signedIn("U_alice")).toBe(true);
	});

	it("leaves a pending revocation GitHub never redelivers to the writer's pending sweep, which refuses the person once GitHub says", async () => {
		let { storage, github, signIn, deliver, auth, ended } = setup();
		await signIn("alice");
		github.revoke("alice");
		github.down = true;
		expect((await deliver("github_app_authorization", revocation("alice"))).status).toBe(202);
		github.down = false;
		await auth.sessions.settlePending();
		expect(await storage.githubRefusals.refusedAt("U_alice")).toBeDefined();
		expect(await storage.githubRefusals.pending("U_alice")).toBeUndefined();
		await auth.sessions.refusalEnds();
		expect(auth.sessions.signedIn("U_alice")).toBe(false);
		expect(ended.map(end => end.because)).toEqual(["refused"]);
	});

	it("answers and ignores other events, other actions and people it doesn't know", async () => {
		let { storage, ended, signIn, deliver, auth } = setup();
		await signIn("alice");
		for (
			let [event, payload] of [
				["ping", { zen: "Design for failure.", hook_id: 1 }],
				["installation", { action: "created", sender: revocation("alice").sender }],
				["installation", revocation("alice")],
				["github_app_authorization", null],
				["github_app_authorization", "revoked"],
				["github_app_authorization", { ...revocation("alice"), sender: "U_alice" }],
				["github_app_authorization", { ...revocation("alice"), sender: { node_id: 7 } }],
				["github_app_authorization", { ...revocation("alice"), sender: { node_id: "" } }],
				["github_app_authorization", revocation("alice", "suspended")],
				["github_app_authorization", { action: "revoked" }],
				["github_app_authorization", revocation("mallory")],
			] as const
		) {
			let response = await deliver(event, payload);
			expect(response.status).toBe(202);
			expect(await response.json()).toEqual({ result: "ignored" });
		}
		expect(auth.sessions.signedIn("U_alice")).toBe(true);
		expect(await storage.githubRefusals.refusedAt("U_alice")).toBeUndefined();
		expect(await storage.githubRefusals.revocation(DELIVERY)).toBeUndefined();
		expect(ended).toEqual([]);
	});

	it("records the refusal past its writer lease, and the redelivery ends the writer's sign-ins", async () => {
		let { storage, github, signIn, deliver, auth, ended, another, advance } = setup();
		let held = await signIn("alice");
		github.revoke("alice");
		let past = another();
		past.lease.writing = false;

		let response = await past.deliver("github_app_authorization", revocation("alice"));
		expect(response.status).toBe(503);
		expect(response.headers.get("retry-after")).toBe("1");
		expect(await storage.githubRefusals.refusedAt("U_alice")).toBeDefined();
		expect(auth.sessions.signedIn("U_alice")).toBe(true);

		// bob's sign-in, made after the refusal, is never the redelivery's to end.
		advance();
		await signIn("bob");
		let redelivered = await deliver("github_app_authorization", revocation("alice"));
		expect(redelivered.status).toBe(200);
		expect(await redelivered.json()).toEqual({ result: "already handled" });
		expect(auth.sessions.signedIn("U_alice")).toBe(false);
		expect(auth.sessions.signedIn("U_bob")).toBe(true);
		expect(ended.map(end => end.id)).toEqual([idOf(held)]);
	});

	it("isn't there without a webhook secret", async () => {
		let { webhookSecret: _secret, ...config } = CONFIG;
		let { deliver } = setup(config);
		let response = await deliver("github_app_authorization", revocation("alice"));
		expect(response.status).toBe(404);
	});
});

/** A push to `octo-org/score`, as GitHub delivers it, changing `.atomic/blueprint.yaml` by default. */
function push(
	overrides: Record<string, unknown> = {},
	commits: unknown[] = [{ added: [], removed: [], modified: [".atomic/blueprint.yaml"] }],
) {
	return {
		ref: "refs/heads/main",
		before: "a".repeat(40),
		after: "b".repeat(40),
		created: false,
		deleted: false,
		forced: false,
		commits,
		repository: {
			id: 1296269,
			node_id: "R_score",
			name: "score",
			full_name: "octo-org/score",
			owner: { login: "octo-org", id: 1 },
			default_branch: "main",
			pushed_at: 1_765_000_000,
		},
		...overrides,
	};
}

describe("reading a push delivery", () => {
	/** `basePush` of `payload`, as JSON, or as written where it is a string. */
	let read = (payload: unknown) =>
		basePush(
			new TextEncoder().encode(typeof payload === "string" ? payload : JSON.stringify(payload)),
		);
	const FOUND = {
		repository: { id: "R_score", owner: "octo-org", name: "score" },
		push: `${"a".repeat(40)}..${"b".repeat(40)}@1765000000`,
	};
	/** A push whose repository has `changes` made to it. */
	let pushOf = (changes: Record<string, unknown>) =>
		push({ repository: { ...push().repository, ...changes } });

	it("reads the repository, the push, and whether it changes the bases, from a push GitHub sends", () => {
		expect(read(push())).toEqual({ ...FOUND, changesBase: true });
		expect(read(push({ deleted: true }))).toEqual({ ...FOUND, changesBase: false });
		expect(read(push({ ref: "refs/heads/feature" }))).toEqual({ ...FOUND, changesBase: false });
		// GitHub's time of the push may be the epoch itself.
		expect(read(pushOf({ pushed_at: 0 }))?.push).toBe(`${"a".repeat(40)}..${"b".repeat(40)}@0`);
	});

	it("reads nothing from a body that isn't a push GitHub sends", () => {
		for (
			let body of [
				"not json",
				"null",
				"0",
				'"push"',
				push({ ref: 1 }),
				push({ before: 1 }),
				push({ before: "abc" }),
				push({ after: 1 }),
				push({ after: "abc" }),
				push({ repository: undefined }),
				push({ repository: "R_score" }),
				pushOf({ node_id: undefined }),
				pushOf({ node_id: 1 }),
				pushOf({ node_id: "" }),
				pushOf({ name: undefined }),
				pushOf({ name: 1 }),
				pushOf({ name: "" }),
				pushOf({ owner: undefined }),
				pushOf({ owner: null }),
				pushOf({ owner: "octo-org" }),
				pushOf({ owner: { login: 1 } }),
				pushOf({ owner: { login: "" } }),
				pushOf({ default_branch: undefined }),
				pushOf({ default_branch: 1 }),
				pushOf({ default_branch: "" }),
				pushOf({ pushed_at: "1765000000" }),
				pushOf({ pushed_at: 1.5 }),
				pushOf({ pushed_at: -1 }),
				pushOf({ pushed_at: 2 ** 60 }),
			]
		) {
			expect(read(body), JSON.stringify(body)).toBeUndefined();
		}
	});

	it("reads a push's listed changes whatever else its commits hold", () => {
		expect(
			read(push({}, [null, "a commit", { added: [1, null], removed: "Cargo.lock", modified: [] }])),
		).toEqual({ ...FOUND, changesBase: false });
		expect(read(push({}, [null, { added: [1, "go.sum"] }]))?.changesBase).toBe(true);
	});
});

describe("a push to the GitHub App's webhook", () => {
	/** The webhook, its bases built again for each push it takes, on a process that is the writer while `writer.is`. */
	function pushes(rebuilt: number | undefined = 1) {
		let asked: Array<{ id: string; owner: string; name: string }> = [];
		let writer = { is: true };
		let storage = new MemoryStorage();
		let router = new Router();
		registerGitHubWebhook(router, {
			secret: SECRET,
			storage,
			sessions: new Sessions(storage, true),
			clock: () => new Date(),
			writer: () => writer.is,
			onBaseChanged: async repository => {
				asked.push(repository);
				return rebuilt;
			},
		});
		let deliver = async (payload: unknown, secret = SECRET) => {
			let body = JSON.stringify(payload);
			let response = (await router.handle(
				new Request(`${ORIGIN}/api/github/webhook`, {
					method: "POST",
					headers: {
						"x-github-event": "push",
						"x-github-delivery": DELIVERY,
						"x-hub-signature-256": signature(body, secret),
					},
					body,
				}),
			))!;
			return { status: response.status, body: await response.json() };
		};
		return { asked, deliver, writer };
	}
	const SCORE = { id: "R_score", owner: "octo-org", name: "score" };

	it("builds the repository's bases again when a push to its default branch changes its blueprint or a lockfile in any folder", async () => {
		let { asked, deliver } = pushes();
		expect(await deliver(push())).toEqual({ status: 202, body: { result: "rebuilding" } });
		expect(
			await deliver(push({}, [
				{ added: [], removed: [], modified: ["README.md"] },
				{ added: ["apps/web/pnpm-lock.yaml"], removed: [], modified: [] },
			])),
		).toEqual({ status: 202, body: { result: "rebuilding" } });
		expect(await deliver(push({}, [{ added: [], removed: ["Cargo.lock"], modified: [] }])))
			.toEqual({ status: 202, body: { result: "rebuilding" } });
		expect(asked).toEqual([SCORE, SCORE, SCORE]);
	});

	it("builds nothing for a push that changes neither, to another branch or a tag, or that deletes the branch", async () => {
		let { asked, deliver } = pushes();
		let ignored = { status: 202, body: { result: "ignored" } };
		expect(
			await deliver(
				push({}, [{ added: ["docs/blueprint.yaml"], removed: [], modified: ["README.md"] }]),
			),
		)
			.toEqual(ignored);
		expect(await deliver(push({ ref: "refs/heads/feature" }))).toEqual(ignored);
		expect(await deliver(push({ ref: "refs/tags/v1.0.0" }))).toEqual(ignored);
		expect(await deliver(push({ deleted: true }))).toEqual(ignored);
		expect(asked).toEqual([]);
	});

	it("builds the bases again when the delivery doesn't list the push's changes whole", async () => {
		let { asked, deliver } = pushes();
		let readme = [{ added: [], removed: [], modified: ["README.md"] }];
		expect((await deliver(push({ forced: true }, readme))).status).toBe(202);
		expect((await deliver(push({ created: true }, readme))).status).toBe(202);
		expect((await deliver(push({}, Array.from({ length: 2048 }, () => readme[0])))).status)
			.toBe(202);
		expect(asked).toEqual([SCORE, SCORE, SCORE]);
	});

	it("builds nothing for a push whose signature doesn't match, and says when nothing was asked for", async () => {
		let { asked, deliver } = pushes(0);
		expect((await deliver(push(), "another-secret-of-at-least-32-characters")).status).toBe(401);
		expect(asked).toEqual([]);
		expect(await deliver(push())).toEqual({ status: 202, body: { result: "ignored" } });
		expect(asked).toEqual([SCORE]);
	});

	it("passes the push on by the commits before and after it and GitHub's time of it, and ignores a delivery without them", async () => {
		let heads: string[] = [];
		let storage = new MemoryStorage();
		let router = new Router();
		registerGitHubWebhook(router, {
			secret: SECRET,
			storage,
			sessions: new Sessions(storage, true),
			clock: () => new Date(),
			onBaseChanged: async (_repository, head) => {
				heads.push(head);
				return 1;
			},
		});
		let deliver = async (payload: unknown) => {
			let body = JSON.stringify(payload);
			return (await router.handle(
				new Request(`${ORIGIN}/api/github/webhook`, {
					method: "POST",
					headers: {
						"x-github-event": "push",
						"x-github-delivery": DELIVERY,
						"x-hub-signature-256": signature(body),
					},
					body,
				}),
			))!.status;
		};
		expect(await deliver(push())).toBe(202);
		expect(await deliver(push({ after: "not-a-commit" }))).toBe(202);
		expect(await deliver(push({ before: undefined }))).toBe(202);
		expect(heads).toEqual([`${"a".repeat(40)}..${"b".repeat(40)}@1765000000`]);
	});

	it("answers within GitHub's wait, asking again to come back, when storage is slow or unavailable", async () => {
		let storage = new MemoryStorage();
		let router = new Router();
		let slow = Promise.withResolvers<number>();
		let unavailable = false;
		registerGitHubWebhook(router, {
			secret: SECRET,
			storage,
			sessions: new Sessions(storage, true),
			clock: () => new Date(),
			answerMs: 50,
			onBaseChanged: async () => {
				if (unavailable) throw new StorageError("unavailable", "read the bases asked for");
				return await slow.promise;
			},
		});
		let deliver = async () => {
			let body = JSON.stringify(push());
			let response = (await router.handle(
				new Request(`${ORIGIN}/api/github/webhook`, {
					method: "POST",
					headers: {
						"x-github-event": "push",
						"x-github-delivery": DELIVERY,
						"x-hub-signature-256": signature(body),
					},
					body,
				}),
			))!;
			return { status: response.status, retry: response.headers.get("retry-after") };
		};
		let started = performance.now();
		expect(await deliver()).toEqual({ status: 503, retry: "1" });
		expect(performance.now() - started).toBeLessThan(1_000);
		slow.resolve(1);
		unavailable = true;
		expect(await deliver()).toEqual({ status: 503, retry: "1" });
	});

	it("keeps a push on a process that doesn't hold the writer lease, for the writer to build from", async () => {
		let { asked, deliver, writer } = pushes();
		writer.is = false;
		expect(await deliver(push())).toEqual({ status: 202, body: { result: "rebuilding" } });
		expect(asked).toEqual([SCORE]);
	});
});
