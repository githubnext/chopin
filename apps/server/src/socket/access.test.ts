import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";

import { GitHubClient } from "../github/client";
import { accessHolds, askAccess } from "./access";

describe("what a socket relies on of its person's repository access", () => {
	let wall = Date.parse("2026-12-07T01:00:00.000Z");
	let steady = 5_000;
	let monotonic: ReturnType<typeof spyOn>;
	beforeEach(() => {
		wall = Date.parse("2026-12-07T01:00:00.000Z");
		steady = 5_000;
		setSystemTime(new Date(wall));
		monotonic = spyOn(performance, "now").mockImplementation(() => steady);
	});
	afterEach(() => {
		monotonic.mockRestore();
		setSystemTime();
	});
	/** Time passing on both clocks. */
	let pass = (ms: number) => {
		wall += ms;
		steady += ms;
		setSystemTime(new Date(wall));
	};

	/** A GitHub client whose answers say octo-org/score is readable, counting how often it asked. */
	function client() {
		let asked = { installations: 0 };
		let github = new GitHubClient({
			fetch: async input => {
				let url = new URL(String(input));
				if (url.pathname === "/user/installations") {
					asked.installations++;
					return Response.json({
						installations: [{
							id: 123,
							account: { login: "octo-org", avatar_url: "", type: "Organization" },
							repository_selection: "selected",
							html_url: "https://github.test/settings/installations/123",
							suspended_at: null,
							permissions: { contents: "read" },
						}],
					});
				}
				return Response.json({
					repositories: [{
						node_id: "R_score",
						owner: { login: "octo-org" },
						name: "score",
						full_name: "octo-org/score",
						private: true,
						html_url: "https://github.test/octo-org/score",
						default_branch: "main",
						permissions: { pull: true, push: true, admin: false },
					}],
				});
			},
			endpoints: { api: "https://api.test" },
		});
		let access = () => github.repositoryAccess("ghu_user", "octo-org", "score");
		return { asked, access };
	}

	it("relies on an answer for less than 60 seconds after GitHub gave it, though the GitHub client had kept it for 29.999 seconds when the socket asked", async () => {
		let { asked, access } = client();
		await access();
		pass(29_999);
		let answer = await askAccess(access);
		expect(asked.installations).toBe(1);
		expect(answer?.value?.id).toBe("R_score");
		pass(29_999);
		expect(accessHolds(answer!.asked)).toBe(true);
		pass(2);
		expect(accessHolds(answer!.asked)).toBe(false);
	});

	it("takes no answer that arrives too late to rely on, as across a suspend while it was asked", async () => {
		let answered = await askAccess(async () => {
			// Suspended for 29.999 seconds: the wall clock moves on, the monotonic clock doesn't.
			wall += 29_999;
			setSystemTime(new Date(wall));
			return "yes";
		});
		expect(answered?.value).toBe("yes");
		let late = await askAccess(async () => {
			wall += 30_000;
			setSystemTime(new Date(wall));
			return "yes";
		});
		expect(late).toBeUndefined();
	});

	it("relies on an answer no more than 30 seconds after asking when the wall clock is set back an hour", async () => {
		let answer = await askAccess(async () => "yes");
		wall -= 60 * 60_000;
		setSystemTime(new Date(wall));
		steady += 29_999;
		expect(accessHolds(answer!.asked)).toBe(true);
		steady += 1;
		expect(accessHolds(answer!.asked)).toBe(false);
	});
});
