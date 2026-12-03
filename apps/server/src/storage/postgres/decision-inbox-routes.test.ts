import { expect, it } from "bun:test";

import { nulAnswers, repository, setup } from "../../questions/inbox-routes.test-fixtures";
import { contractId } from "../contract-support";
import { PostgresStorage } from "./adapter";

let url = process.env.TEST_DATABASE_URL;

if (url) {
	it("refuses a search or a cursor holding a NUL before PostgreSQL is asked, as memory does", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		try {
			let context = await setup(storage);
			let repositoryId = contractId("R_push");
			await context.project(repositoryId, "push");
			context.github.repositories.set("octo-org/push", repository(repositoryId, "push"));
			await context.document({
				repositoryId,
				name: "push",
				title: "Settled",
				cards: [{ id: "s", askedAt: 1, status: "answered", answer: "Yes" }],
			});
			expect(Object.values(await nulAnswers(context))).toEqual([
				400,
				400,
				400,
				400,
				400,
				200,
				200,
				200,
				200,
			]);
		} finally {
			await storage.close();
		}
	});
} else {
	it.skip("needs TEST_DATABASE_URL", () => {});
}
