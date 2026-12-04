import { expect, test } from "bun:test";
import { Glob } from "bun";
import { renderToStaticMarkup } from "react-dom/server";

import { MenuCheck } from "./menu-check";

let source = new URL("../", import.meta.url).pathname;
let composer = await Bun.file(new URL("./composer.css", import.meta.url)).text();
let modelSelector = await Bun.file(
	new URL("../components/assistant-ui/elements/model-selector.tsx", import.meta.url),
).text();

const MODEL_CHECK =
	'.composer-model-selector [data-slot="model-selector-item"] > :last-child > [data-nucleo-icon]';

function rules(css: string) {
	let text = css.replace(/\/\*[\s\S]*?\*\//g, "");
	return [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
		selectors: selector!.split(",").map(part => part.replace(/\s+/g, " ").trim()),
		body: body!,
	}));
}

test("a menu's chosen-row check is a 16px check under the shared class", () => {
	let markup = renderToStaticMarkup(<MenuCheck />);
	expect(markup).toContain('class="composer-menu-check"');
	expect(markup).toContain('width="16"');
	expect(markup).toContain('aria-hidden="true"');
});

test("every chosen-row indicator in Chopin's own menus draws MenuCheck", async () => {
	let indicators: string[] = [];
	for await (let file of new Glob("**/*.tsx").scan(source)) {
		if (file.startsWith("components/") || file.includes(".test.")) continue;
		let text = await Bun.file(source + file).text();
		for (
			let match of text.matchAll(
				/<(?:\w+\.)?(?:Radio|Checkbox)?ItemIndicator\b[^>]*>([\s\S]*?)<\/(?:\w+\.)?(?:Radio|Checkbox)?ItemIndicator>/g,
			)
		) {
			indicators.push(`${file}: ${match[1]!.trim()}`);
		}
	}
	expect(indicators.length).toBeGreaterThan(0);
	for (let indicator of indicators) expect(indicator).toMatch(/: <MenuCheck \/>$/);
});

test("the copied Model selector's check is still its row's last child", () => {
	expect(modelSelector).toMatch(
		/\{isSelected && \(\s*<span [^>]*>\s*<CheckIcon className="size-4" \/>\s*<\/span>\s*\)\}\s*<\/CommandItem>/,
	);
});

test("one rule gives every composer menu's check the icon ink", () => {
	let all = rules(composer);
	let shared = all.filter(rule => rule.selectors.includes(".composer-menu-check"));
	expect(shared).toHaveLength(1);
	expect(shared[0]!.selectors).toContain(MODEL_CHECK);
	expect(shared[0]!.body).toMatch(/^\s*color: var\(--color-neutral-icon\);\s*$/);
	let others = all.filter(rule =>
		rule !== shared[0]
		&& rule.selectors.some(selector =>
			/composer-(?:menu|os)-check|model-selector-item/.test(selector)
		)
		&& /(?:^|;)\s*(?:color|--color-icon):/.test(rule.body)
		&& rule.selectors.some(selector => /check|nucleo-icon|svg/.test(selector))
	);
	expect(others).toEqual([]);
});
