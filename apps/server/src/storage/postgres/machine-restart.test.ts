import { describe, expect, it } from "bun:test";

import { Machines } from "../../auth/machines";
import { MachinePlanners } from "../../harness/remote/machine-planners";
import { userAndChannel } from "../contract-support";
import { PostgresStorage } from "./adapter";
import { storedMachineMay } from "../../testing/machine-may";
import { runnerKey } from "../../experiments/runner-key";

import type { MachinePlannerAuth } from "../../harness/remote/machine-planners";

let url = process.env.TEST_DATABASE_URL;

function machines(storage: PostgresStorage) {
	return new Machines(storage, () => new Date(), { key: new Uint8Array(32).fill(9) });
}

if (url) {
	describe("PostgreSQL Planner credentials", () => {
		it("keep a Planner credential for a new process, which accepts it at once until it expires", async () => {
			let first = new PostgresStorage(url);
			await first.migrate();
			let { userId, channelId, lease } = await userAndChannel(first);
			// A pool machine leased as the document's runner for the person who asked for it.
			let paired = await machines(first).pairPool("pool-linux-1");
			let runner = { key: runnerKey(channelId, userId), document: channelId, userId };
			expect(await first.machines.lease(lease, paired.machine.id, runner, new Date())).toBe(true);
			let leased = (await first.machines.get(paired.machine.id))!;
			/** What Planner credentials never ask of the hosted auth here: its config and GitHub. */
			let unasked = {} as Pick<MachinePlannerAuth, "config" | "github">;
			/** The requester's live sign-in, which a Planner rests on, for any work of theirs. */
			let live = async () => ({
				access: { token: "gho_live", expiresAt: new Date(Date.now() + 3_600_000) },
			});
			let sessions = { forUser: live, forWork: live } as unknown as MachinePlannerAuth["sessions"];
			let planners = (storage: PostgresStorage, clock?: () => Date) =>
				new MachinePlanners({
					...unasked,
					sessions,
					machines: machines(storage),
					storage,
					lease: () => lease,
					...clock ? { clock } : {},
					machineMay: storedMachineMay(storage.machines),
				});
			let withdrawn = await planners(first).issue(leased, channelId, userId);
			let kept = await planners(first).issue(leased, channelId, userId);
			await planners(first).withdraw(paired.machine.id, "another-document");
			await first.close();

			let second = new PostgresStorage(url);
			try {
				let restarted = planners(second);
				expect(await restarted.redeem(kept.token)).toMatchObject({
					channelId,
					machine: { id: paired.machine.id },
				});
				await restarted.withdraw(paired.machine.id, channelId);
				expect(await restarted.redeem(withdrawn.token)).toBeUndefined();
				// Handed out just over 15 minutes ago by the database's clock, so past its end by that
				// clock, which judges it as it is read, whatever this process's clock says. Only the
				// stamp is stood in for here: the database's clock can't be moved.
				let databaseNow = second.now.bind(second);
				second.now = async () => new Date((await databaseNow()).getTime() - 15 * 60_000 - 1);
				let ended = await restarted.issue(leased, channelId, userId);
				second.now = databaseNow;
				let behind = planners(second, () => new Date(Date.now() - 3_600_000));
				expect(await behind.redeem(ended.token)).toBeUndefined();
				let again = await restarted.issue(leased, channelId, userId);
				expect(await behind.redeem(again.token)).toMatchObject({ channelId });
			} finally {
				await second.close();
			}
		});
	});
} else {
	it.skip("needs TEST_DATABASE_URL", () => {});
}
