import { describe, expect, it } from "bun:test";
import { $createParagraphNode, $createTextNode, $getRoot, $nodesOfType } from "lexical";
import * as Y from "yjs";

import {
	$createFigureCaptionNode,
	$createFigureNode,
	$createImageNode,
	FigureCaptionNode,
} from "@chopin/dialect";
import { peer } from "../testing/peer";
import * as room from "./room";

const IMAGE = "![The cart](https://example.com/cart.png)\n";
const FIGURE = "<Figure>\n  ![The cart](https://example.com/cart.png)\n\n"
	+ "  <Caption>The cart keeps one line per product.</Caption>\n</Figure>\n";

describe("a caption a person writes in the browser", () => {
	it("is accepted through Yjs, saved once it says something, and reopens", async () => {
		let server = await room.create(IMAGE);
		let client = peer();
		let checkpoint = room.sync(server);
		let restored: room.Document | undefined;
		try {
			Y.applyUpdate(client.doc, checkpoint, "remote");
			await room.settle();

			// Add caption: the figure and an empty caption, which saves as the image alone.
			let vector = Y.encodeStateVector(client.doc);
			client.editor.update(() => {
				let paragraph = $getRoot().getFirstChildOrThrow();
				let image = $createImageNode("https://example.com/cart.png", "The cart");
				paragraph.replace(
					$createFigureNode().append(
						$createParagraphNode().append(image),
						$createFigureCaptionNode(),
					),
				);
			}, { discrete: true });
			let added = Y.encodeStateAsUpdate(client.doc, vector);
			let first = await room.apply(server, [added]);
			expect(first, JSON.stringify(first)).toMatchObject({ ok: true });
			expect(room.project(server)).toBe(IMAGE);

			vector = Y.encodeStateVector(client.doc);
			client.editor.update(() => {
				$nodesOfType(FigureCaptionNode)[0]!.append(
					$createTextNode("The cart keeps one line per product."),
				);
			}, { discrete: true });
			let written = Y.encodeStateAsUpdate(client.doc, vector);
			expect((await room.apply(server, [written])).ok).toBe(true);
			expect(room.project(server)).toBe(FIGURE);

			restored = await room.restore(server.epoch, checkpoint, IMAGE, [
				{ epoch: server.epoch, update: added },
				{ epoch: server.epoch, update: written },
			]);
			expect(room.project(restored)).toBe(FIGURE);
		} finally {
			client.doc.destroy();
			server.doc.destroy();
			restored?.doc.destroy();
		}
	});
});
