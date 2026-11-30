import { expect, test } from "bun:test";

import { readSidebarMode, SIDEBAR_MODE_KEY, writeSidebarMode } from "./sidebar-mode";

function storage(initial: Record<string, string> = {}) {
	let values = new Map(Object.entries(initial));
	return {
		getItem: (key: string) => values.get(key) ?? null,
		setItem: (key: string, value: string) => {
			values.set(key, value);
			return true;
		},
		values,
	};
}

test("the sidebar's mode is kept in this browser, Projects unless Decisions was chosen", () => {
	expect(readSidebarMode(storage())).toBe("projects");
	expect(readSidebarMode(storage({ [SIDEBAR_MODE_KEY]: "decisions" }))).toBe("decisions");
	expect(readSidebarMode(storage({ [SIDEBAR_MODE_KEY]: "archived" }))).toBe("projects");
	let kept = storage();
	writeSidebarMode("decisions", kept);
	expect(readSidebarMode(kept)).toBe("decisions");
	writeSidebarMode("projects", kept);
	expect(kept.values.get(SIDEBAR_MODE_KEY)).toBe("projects");
});
