import { REFUSAL_HEADER } from "@chopin/protocol/restart";
import { Machines } from "../auth/machines";
import { describe, expect, it, setSystemTime } from "bun:test";

import { Sessions } from "../auth/session";
import { Admission } from "../auth/admission";
import { GitHubError } from "../github/client";
import { MemoryStorage } from "../storage/memory/adapter";
import { admit, refused } from "./admission";
import { ChannelMutationEpochs, trackChannelMutations } from "./open-channel";
import { testLease } from "../storage/contract-support";

import type { HostedAuth } from "../auth/routes";
import type {
	GitHub,
	GitHubTokenGrant,
	GitHubUser,
	InstallationPage,
	Repository,
	RepositoryPage,
} from "../github/client";

class FakeGitHub implements GitHub {
	repositoryId = "R_score";
	push = false;
	failure: number | undefined;
	/** What happens while repository access is asked, as a suspend would. */
	during: (() => void) | undefined;

	authorize(): string {
		return "";
	}

	async exchange(): Promise<GitHubTokenGrant> {
		return grant("ghu_user");
	}

	async refresh(): Promise<GitHubTokenGrant> {
		return grant("ghu_refreshed");
	}

	async user(): Promise<GitHubUser> {
		return { id: "U_octocat", login: "octocat", avatarUrl: "avatar" };
	}

	async organizationMembership() {
		return undefined;
	}

	async teamMembership() {
		return undefined;
	}

	async installations(): Promise<InstallationPage> {
		return { installations: [], nextPage: undefined };
	}

	async installationRepositories(): Promise<RepositoryPage> {
		return { repositories: [], nextPage: undefined };
	}

	async repository(_token: string, owner: string, name: string): Promise<Repository> {
		return {
			id: this.repositoryId,
			owner,
			name,
			fullName: `${owner}/${name}`,
			private: true,
			url: "",
			defaultBranch: "main",
			permissions: { pull: true, push: this.push, admin: false },
		};
	}

	async repositoryAccess(token: string, owner: string, name: string): Promise<Repository> {
		if (this.failure) throw new GitHubError("unavailable", this.failure);
		this.during?.();
		return this.repository(token, owner, name);
	}

	invalidate(): void {}
}

function grant(accessToken: string): GitHubTokenGrant {
	return {
		accessToken,
		accessExpiresIn: 28_800,
		refreshToken: "ghr_user",
		refreshExpiresIn: 15_897_600,
	};
}

function pair(cookie: string): string {
	return cookie.split(";", 1)[0]!;
}

describe("socket admission", () => {
	it("derives identity and edit rights from the authenticated repository", async () => {
		let now = new Date("2026-08-13T12:00:00.000Z");
		let storage = new MemoryStorage();
		await storage.users.put({ id: "U_octocat", login: "octocat", avatarUrl: "avatar", now });
		let sessions = new Sessions(storage, true, () => now);
		let issued = await sessions.issue("U_octocat", grant("ghu_user"));
		let channel = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "Plan",
			createdBy: "U_octocat",
			now,
		});
		let github = new FakeGitHub();
		let config = {
			origin: "https://chopin.test",
			appSlug: "chopin-test",
			clientId: "client",
			clientSecret: "secret",
			encryptionKey: new Uint8Array(32).fill(2),
			previousOrigins: ["https://old.example.com"],
		};
		let auth: HostedAuth = {
			config,
			storage,
			github,
			admission: new Admission(config, github, () => now.getTime()),
			sessions,
			clock: () => now,
			machines: new Machines(storage, () => new Date(), {}),
		};
		let url = new URL(`https://chopin.test/ws?channel=${channel.id}`);
		let wrongOrigin = await admit(
			new Request(url, { headers: { cookie: pair(issued.cookie), origin: "https://evil.test" } }),
			url,
			auth,
		);
		expect(wrongOrigin).toEqual({ status: 403, reason: "origin is not allowed" });
		if (!("status" in wrongOrigin)) throw new Error("expected a refusal");
		let answer = refused(wrongOrigin);
		expect([answer.status, await answer.text(), answer.headers.get(REFUSAL_HEADER)]).toEqual([
			403,
			"origin is not allowed",
			"1",
		]);
		// A page still open on the name the deployment moved from keeps its socket.
		let previousOrigin = await admit(
			new Request(url, {
				headers: { cookie: pair(issued.cookie), origin: "https://old.example.com" },
			}),
			url,
			auth,
		);
		expect("data" in previousOrigin).toBe(true);
		let request = new Request(url, {
			headers: { cookie: pair(issued.cookie), origin: "https://chopin.test" },
		});
		let viewer = await admit(request, url, auth);
		expect("data" in viewer && viewer.data).toMatchObject({
			room: channel.id,
			channelTitle: "Plan",
			channelSlug: "plan",
			channelUpdatedAt: now.toISOString(),
			channelDescriptionRevision: 0,
			handle: "octocat",
			principalId: "U_octocat",
			canEdit: false,
			canManage: false,
		});
		let probe = await admit(
			new Request(url, {
				headers: { cookie: pair(issued.cookie), "x-chopin-socket-probe": "1" },
			}),
			url,
			auth,
		);
		expect("data" in probe).toBe(true);

		let deterministic = await storage.channels.create({
			id: "019c1234-1234-5123-8123-123456789abc",
			repositoryId: "R_score",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title: "MCP plan",
			createdBy: "U_octocat",
			now,
		});
		let deterministicUrl = new URL(`https://chopin.test/ws?channel=${deterministic.id}`);
		let deterministicRequest = new Request(deterministicUrl, {
			headers: { cookie: pair(issued.cookie), origin: "https://chopin.test" },
		});
		let admitted = await admit(deterministicRequest, deterministicUrl, auth);
		expect("data" in admitted && admitted.data.room).toBe(deterministic.id);

		github.push = true;
		let editor = await admit(request, url, auth);
		expect("data" in editor && editor.data).toMatchObject({
			canEdit: true,
			canManage: true,
		});
		if ("data" in editor) expect(editor.data).not.toHaveProperty("channelArchivedAt");

		let archivedAt = new Date(now.getTime() + 1_000);
		await storage.channels.archive({
			id: channel.id,
			now: archivedAt,
			lease: await testLease(storage),
		});
		let archived = await admit(request, url, auth);
		expect("data" in archived && archived.data).toMatchObject({
			canEdit: false,
			canManage: true,
			channelArchivedAt: archivedAt.toISOString(),
		});
		expect(await admit(request, url, auth, { deleting: id => id === channel.id })).toEqual({
			status: 404,
			reason: "channel not found",
		});

		github.repositoryId = "R_other";
		let denied = await admit(request, url, auth);
		expect(denied).toEqual({ status: 404, reason: "channel not found" });

		github.repositoryId = "R_score";
		github.failure = 502;
		expect(await admit(request, url, auth)).toEqual({
			status: 503,
			reason: "repository access is temporarily unavailable",
		});

		// An answer that came too late to rely on, as across a suspend while it was asked, admits
		// nobody: the wall clock moves on 30 seconds, the monotonic clock doesn't.
		github.failure = undefined;
		github.during = () => setSystemTime(new Date(Date.now() + 30_000));
		try {
			expect(await admit(request, url, auth)).toEqual({
				status: 503,
				reason: "repository access is temporarily unavailable",
			});
		} finally {
			setSystemTime();
		}
		github.during = undefined;
		expect("data" in await admit(request, url, auth)).toBe(true);

		// Capturing channelEpoch before channels.get carries openChannel when unchanged, and drops it
		// immediately if a channel mutation is in flight or lands while repository access is checked.
		let epoch = 3;
		let busy = false;
		let withEpoch = await admit(request, url, auth, {
			channelEpoch: () => epoch,
			channelBusy: () => busy,
		});
		expect("data" in withEpoch && withEpoch.data.openChannel).toMatchObject({
			channel: { id: channel.id, repositoryId: "R_score" },
			epoch: 3,
		});
		busy = true;
		let duringMutation = await admit(request, url, auth, {
			channelEpoch: () => epoch,
			channelBusy: () => busy,
		});
		expect("data" in duringMutation).toBe(true);
		if ("data" in duringMutation) expect(duringMutation.data.openChannel).toBeUndefined();
		busy = false;
		github.during = () => {
			epoch++;
		};
		try {
			let mutated = await admit(request, url, auth, {
				channelEpoch: () => epoch,
				channelBusy: () => busy,
			});
			expect("data" in mutated).toBe(true);
			if ("data" in mutated) expect(mutated.data.openChannel).toBeUndefined();
		} finally {
			github.during = undefined;
		}

		// A held in-flight channel write through trackChannelMutations prevents admit() from carrying
		// a pre-write snapshot; once the write finishes, the next admit() carries the updated channel.
		await storage.channels.restore({ id: channel.id, now: new Date(now.getTime() + 1_500) });
		let epochs = new ChannelMutationEpochs();
		let held = Promise.withResolvers<void>();
		let writeEntered = Promise.withResolvers<void>();
		let origRename = storage.channels.rename.bind(storage.channels);
		storage.channels.rename = async input => {
			writeEntered.resolve();
			await held.promise;
			return origRename(input);
		};
		trackChannelMutations(storage, epochs);
		let renaming = storage.channels.rename({
			id: channel.id,
			title: "Renamed while opening",
			now: new Date(now.getTime() + 2_000),
		});
		await writeEntered.promise;
		let duringHeldWrite = await admit(request, url, auth, {
			channelEpoch: id => epochs.epoch(id),
			channelBusy: id => epochs.busy(id),
		});
		expect("data" in duringHeldWrite).toBe(true);
		if ("data" in duringHeldWrite) expect(duringHeldWrite.data.openChannel).toBeUndefined();
		held.resolve();
		await renaming;
		expect(epochs.busy(channel.id)).toBe(false);
		let afterHeldWrite = await admit(request, url, auth, {
			channelEpoch: id => epochs.epoch(id),
			channelBusy: id => epochs.busy(id),
		});
		expect("data" in afterHeldWrite && afterHeldWrite.data.openChannel).toMatchObject({
			channel: { id: channel.id, title: "Renamed while opening" },
			epoch: epochs.epoch(channel.id),
		});
	});
});
