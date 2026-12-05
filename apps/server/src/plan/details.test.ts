import { describe, expect, it } from "bun:test";
import { $createParagraphNode, $createTextNode, $getRoot, $nodesOfType } from "lexical";
import * as Y from "yjs";

import { $createDetailsNode, DetailsNode } from "@chopin/dialect";
import { peer } from "../testing/peer";
import * as room from "./room";

const TEST = "```gherkin\nScenario: a customer gets 403\n```\n";

describe("a disclosure a person adds in the browser", () => {
	it("is accepted through Yjs, its summary saved as typed, and restores from the journal", async () => {
		let server = await room.create(`Before.\n\n${TEST}`);
		let client = peer();
		let checkpoint = room.sync(server);
		let restored: room.Document | undefined;
		try {
			Y.applyUpdate(client.doc, checkpoint, "remote");
			await room.settle();

			let vector = Y.encodeStateVector(client.doc);
			client.editor.update(() => {
				let details = $createDetailsNode().append(
					$createParagraphNode().append($createTextNode("Folded.")),
				);
				$getRoot().getLastChildOrThrow().insertAfter(details);
			}, { discrete: true });
			let added = Y.encodeStateAsUpdate(client.doc, vector);
			let first = await room.apply(server, [added]);
			expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
			expect(room.project(server)).toBe(`Before.\n\n${TEST}\n<Details>\n  Folded.\n</Details>\n`);

			vector = Y.encodeStateVector(client.doc);
			client.editor.update(() => {
				$nodesOfType(DetailsNode)[0]!.setSummary("Scenario: a customer gets 403");
			}, { discrete: true });
			let named = Y.encodeStateAsUpdate(client.doc, vector);
			expect((await room.apply(server, [named])).ok).toBe(true);
			let output =
				`Before.\n\n${TEST}\n<Details summary="Scenario: a customer gets 403">\n  Folded.\n</Details>\n`;
			expect(room.project(server)).toBe(output);

			restored = await room.restore(server.epoch, checkpoint, `Before.\n\n${TEST}`, [
				{ epoch: server.epoch, update: added },
				{ epoch: server.epoch, update: named },
			]);
			expect(room.project(restored)).toBe(output);
		} finally {
			client.doc.destroy();
			server.doc.destroy();
			restored?.doc.destroy();
		}
	});
});
