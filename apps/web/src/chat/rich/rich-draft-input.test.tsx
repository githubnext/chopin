import { expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { RichDraftInput } from "./rich-draft-input";

import type { RichDraftInputProps } from "./rich-draft-input";

function field(role: RichDraftInputProps["role"]): string {
	let markup = renderToStaticMarkup(createElement(RichDraftInput, {
		"aria-label": "Message",
		mentions: [],
		onChange: () => {},
		onSelect: () => {},
		onSubmit: () => {},
		placeholder: "Message the team",
		readOnly: false,
		references: [],
		resetKey: 0,
		role,
		value: "",
	}));
	return markup.match(/<div[^>]*data-chat-rich=""[^>]*>/)![0];
}

test("a draft that is a combobox does not claim aria-multiline, which ARIA 1.2 allows only a textbox", () => {
	expect(field("combobox")).toContain('role="combobox"');
	expect(field("combobox")).not.toContain("aria-multiline");
	expect(field("textbox")).toContain('aria-multiline="true"');
});
