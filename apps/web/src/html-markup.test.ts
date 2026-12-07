import { describe, expect, test } from "bun:test";

import {
	attrValue,
	buttonTexts,
	extractNormalizedInnerHtml,
	findElementStartOffset,
	findInlineScript,
	markupText,
	normalizeHtmlFragment,
} from "./html-markup.test-fixtures";

describe("HTML markup test helpers", () => {
	test("markupText skips excluded elements regardless of case, attributes, or newlines", () => {
		let html = [
			'<SCRIPT type="text/javascript">\nvar x = 1;\n</SCRIPT>',
			'<script nonce="n">alert(1)</script>',
			"<svg><TITLE>Hidden title</TITLE></svg>",
			'<span data-hint="a > b">Can&#x27;t lose &amp; won&#x27;t drop</span>',
			"<!-- a > b -->",
			"<span>&amp;quot;</span>",
		].join("");
		expect(
			markupText(html, {
				excludeTags: ["script", "title"],
				separator: " ",
				collapseWhitespace: true,
			}),
		).toBe("Can't lose & won't drop &quot;");
	});

	test("buttonTexts extracts labels from uppercase tags and attributes containing >", () => {
		let html =
			'<button aria-label="a > b"><span>Build plan</span></button><BUTTON>Retry</BUTTON><button></button>';
		expect(buttonTexts(html)).toEqual(["Build plan", "Retry"]);
	});

	test("findInlineScript locates uppercase, attributed, and comparison-bearing inline scripts", () => {
		let html =
			'<!DOCTYPE html><html><head><meta name="color-scheme" content="light"><SCRIPT nonce="abc">if (1 < 2) { var k = "chopin:theme"; }</SCRIPT><script src="/app.js">chopin:theme</script></head><body></body></html>';
		let found = findInlineScript(html, "chopin:theme");
		expect(found).toBeDefined();
		expect(found!.text).toContain('var k = "chopin:theme"');
		let metaOffset = findElementStartOffset(
			html,
			el => el.tagName === "meta" && attrValue(el, "name") === "color-scheme",
		);
		let bodyOffset = findElementStartOffset(html, el => el.tagName === "body");
		expect(found!.startOffset).toBeGreaterThan(metaOffset);
		expect(found!.startOffset).toBeLessThan(bodyOffset);
	});

	test("normalizeHtmlFragment strips standard and abruptly-closed HTML5 comments and collapses whitespace", () => {
		expect(
			normalizeHtmlFragment(
				"<div>\n  <!-- ordinary comment -->\n  <!-- abruptly closed --!>\n  <span>a <!-- mid --> b</span>\n</div>",
			),
		).toBe("<div><span>a b</span></div>");
		expect(
			extractNormalizedInnerHtml(
				'<!DOCTYPE html><html><body><div class="boot-skeleton">\n<!-- note --!>\n<span>ok</span>\n</div></body></html>',
				el => el.tagName === "div" && attrValue(el, "class") === "boot-skeleton",
			),
		).toBe("<span>ok</span>");
	});
});
