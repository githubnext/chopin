import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { Slider } from "./slider";

test("publishes the Slider on its own entry point", () => {
	expect(() => Bun.resolveSync("@chopin/visuals/slider", import.meta.dir)).not.toThrow();
});

test("a slider's thumb is a range input named and valued for a screen reader", () => {
	let markup = renderToStaticMarkup(
		<Slider
			aria-label="Memory limit"
			max={31}
			min={1}
			value={8}
			valueText={value => `${value} GiB`}
		/>,
	);
	expect(markup).toContain('data-slot="slider"');
	expect(markup).toContain('type="range"');
	expect(markup).toContain('aria-label="Memory limit"');
	expect(markup).toContain('aria-valuetext="8 GiB"');
	expect(markup).toContain('min="1"');
	expect(markup).toContain('max="31"');
	expect(markup).toContain('value="8"');
});

test("a disabled slider can't be moved", () => {
	let markup = renderToStaticMarkup(
		<Slider aria-labelledby="cpu" disabled max={8} min={1} value={4} />,
	);
	expect(markup).toContain('aria-labelledby="cpu"');
	expect(markup).toContain("data-disabled");
	expect(markup).toMatch(/<input[^>]*disabled/);
});
