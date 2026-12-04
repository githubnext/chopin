import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { MachineGlyph } from "./machine-glyph";

test("a service runs on the cloud icon, a computer on the laptop, each with its state's dot", () => {
	let glyph = (service: boolean, connected: boolean) =>
		renderToStaticMarkup(
			createElement(MachineGlyph, { machine: { service, connected, reauthorize: false } }),
		);
	expect(glyph(true, true)).not.toBe(glyph(false, true));
	expect(glyph(false, true)).toContain(
		'<span class="status-dot machine-glyph-dot" data-state="connected"></span>',
	);
	expect(glyph(false, false)).toContain('data-state="offline"');
	// Decoration: whatever names the machine says it.
	expect(glyph(false, true)).toMatch(/^<span aria-hidden="true" class="machine-glyph"/);
});
