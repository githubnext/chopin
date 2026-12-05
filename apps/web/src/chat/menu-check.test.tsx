import { expect, test } from "bun:test";
import { Menu } from "@base-ui/react/menu";
import { CheckIcon } from "@chopin/icons";
import { Glob } from "bun";
import { renderToStaticMarkup } from "react-dom/server";
import { fileURLToPath } from "node:url";

import {
	ModelSelectorItem,
	ModelSelectorRoot,
} from "@/components/assistant-ui/elements/model-selector";
import { Command } from "@/components/ui/command";
import { MenuCheck } from "./menu-check";
import { OsChoices } from "./os-chip";

import type { ReactElement } from "react";

let chat = fileURLToPath(new URL("./", import.meta.url));
let composer = await Bun.file(new URL("./composer.css", import.meta.url)).text();

type Rule = { selectors: string[]; body: string };

function rules(css: string): Rule[] {
	let text = css.replace(/\/\*[\s\S]*?\*\//g, "");
	return [...text.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({
		selectors: selector!.split(",").map(part => part.replace(/\s+/g, " ").trim()),
		body: body!,
	}));
}

let all = rules(composer);
let checkRules = all.filter(rule => rule.selectors.includes(".composer-menu-check"));
let checkGlyph = /<path [^>]*\/?>/.exec(renderToStaticMarkup(<CheckIcon />))![0];

type Glyph = { row: number; check: boolean; hidden: boolean; shared: boolean };

/** Every icon drawn in each row of `element`, with whether the shared check rule reaches it. */
function glyphs(element: ReactElement, row: string): Glyph[] {
	let rewriter = new HTMLRewriter();
	for (let selector of checkRules[0]!.selectors) {
		rewriter.on(selector, {
			element: node => {
				node.setAttribute("data-shared-check", "");
			},
		});
	}
	let html = rewriter.transform(renderToStaticMarkup(element));
	let result: Glyph[] = [];
	let rows = html.split(row).slice(1);
	rows.forEach((markup, index) => {
		for (let [, attributes, inner] of markup.matchAll(/<(?:svg)([^>]*)>([\s\S]*?)<\/svg>/g)) {
			result.push({
				row: index,
				check: inner!.includes(checkGlyph),
				hidden: /class="[^"]*\bopacity-0\b/.test(attributes!),
				shared: attributes!.includes("data-shared-check"),
			});
		}
	});
	return result;
}

/** The checks a person sees, and whether each is drawn by the shared rule. */
function seen(found: Glyph[]) {
	return found.filter(glyph => glyph.shared || (glyph.check && !glyph.hidden))
		.map(({ row, check, shared }) => ({ row, check, shared }));
}

const MODELS = [
	{ id: "gpt", name: "GPT", description: "OpenAI" },
	{ id: "opus", name: "Opus", description: "Anthropic" },
];

test("one rule in composer.css gives a chosen row's check the icon ink", () => {
	expect(checkRules).toHaveLength(1);
	expect(checkRules[0]!.body).toMatch(/^\s*color: var\(--color-neutral-icon\);\s*$/);
});

test("the Model selector's chosen model, and only it, has its visible check drawn by that rule", () => {
	let found = glyphs(
		<ModelSelectorRoot models={MODELS} onValueChange={() => {}} value="opus">
			<Command>
				{MODELS.map(model => <ModelSelectorItem key={model.id} model={model} />)}
			</Command>
		</ModelSelectorRoot>,
		'data-slot="model-selector-item"',
	);
	expect(found.filter(glyph => glyph.check && glyph.hidden)).toHaveLength(2);
	expect(seen(found)).toEqual([{ row: 1, check: true, shared: true }]);
});

test("the OS chip's chosen system, and only it, has its check drawn by that rule", () => {
	let found = glyphs(
		<Menu.Root open>
			<OsChoices onChoose={() => {}} os="windows" />
		</Menu.Root>,
		'role="menuitemradio"',
	);
	expect(found.filter(glyph => !glyph.check)).toHaveLength(2);
	expect(seen(found)).toEqual([{ row: 1, check: true, shared: true }]);
});

test("nothing else in composer.css colours a chosen row's check", () => {
	let others = all.filter(rule =>
		rule !== checkRules[0]
		&& /(?:^|;)\s*(?:color|--color-icon):/.test(rule.body)
		&& rule.selectors.some(selector =>
			/composer-(?:menu|os)-check|model-selector-item[^,]*(?:svg|nucleo-icon|absolute)/.test(
				selector,
			)
		)
	);
	expect(others).toEqual([]);
});

test("every chosen-row check in Chat's menus is MenuCheck", async () => {
	let indicators: string[] = [];
	let conditional: string[] = [];
	for await (let file of new Glob("**/*.tsx").scan(chat)) {
		if (file.includes(".test.")) continue;
		let text = await Bun.file(chat + file).text();
		for (
			let [, body] of text.matchAll(
				/<(?:\w+\.)?(?:Radio|Checkbox)?ItemIndicator\b[^>]*>([\s\S]*?)<\/(?:\w+\.)?(?:Radio|Checkbox)?ItemIndicator>/g,
			)
		) {
			indicators.push(`${file}: ${body!.trim()}`);
		}
		for (
			let [match] of text.matchAll(
				/\b(?:selected|checked|chosen|current|picked|isSelected|isChecked|isChosen)\b[^;{}]{0,40}?(?:&&|\?)\s*\(?\s*<CheckIcon\b/g,
			)
		) {
			conditional.push(`${file}: ${match}`);
		}
	}
	expect(indicators.length).toBeGreaterThan(0);
	for (let indicator of indicators) expect(indicator).toMatch(/: <MenuCheck \/>$/);
	expect(conditional).toEqual([]);
}, 60_000);

test("MenuCheck is the 16px check, hidden from assistive technology", () => {
	let markup = renderToStaticMarkup(<MenuCheck />);
	expect(markup).toContain(checkGlyph);
	expect(markup).toContain('width="16"');
	expect(markup).toContain('aria-hidden="true"');
});
