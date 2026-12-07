/**
 * Whether a highlight can be seen.
 *
 * Nothing else can check this. There is no DOM in the test runtime and no
 * `CSS.highlights` to register against, so a mark painted in page-white looks
 * exactly like a mark that failed to paint — which is how an invisible palette
 * shipped twice, once because a percentage was calibrated against a token that
 * was already pale, and once because the visible part of the old rule was an
 * outline rather than the wash it was copied from.
 *
 * So this does the arithmetic instead: resolve each tone against the theme it
 * names, composite it over the page, and insist the result is far enough from
 * the background to be a mark at all. It also checks the colour recorded beside
 * each declaration, because that comment is what the next person will calibrate
 * against and a stale one is worse than none.
 *
 * It lives here rather than beside the stylesheet because the app owns the
 * palette; the editor only names tokens, and a package must not read an app.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Rgb = { blue: number; green: number; red: number };
type Oklch = { c: number; h: number; l: number };

const THEME = [
	readFileSync(join(import.meta.dir, "../../../packages/visuals/theme.css"), "utf8"),
	readFileSync(join(import.meta.dir, "theme.css"), "utf8"),
].join("\n");
const NAVIGATION = readFileSync(join(import.meta.dir, "navigation.css"), "utf8");
const STYLES = readFileSync(
	join(import.meta.dir, "../../../packages/editor/src/styles.css"),
	"utf8",
);
const FEEDBACK = readFileSync(
	join(import.meta.dir, "../../../packages/editor/src/feedback.css"),
	"utf8",
);

function encode(value: number): number {
	return value <= 0.0031308
		? 12.92 * value
		: 1.055 * Math.pow(Math.max(value, 0), 1 / 2.4) - 0.055;
}

function decode(value: number): number {
	return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

function fromOklch({ c, h, l }: Oklch): Rgb {
	let radians = (h * Math.PI) / 180;
	let a = c * Math.cos(radians);
	let b = c * Math.sin(radians);
	let long = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	let medium = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	let short = (l - 0.0894841775 * a - 1.291485548 * b) ** 3;
	return {
		blue: encode(-0.0041960863 * long - 0.7034186147 * medium + 1.707614701 * short),
		green: encode(-1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short),
		red: encode(4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short),
	};
}

function toOklch({ blue, green, red }: Rgb): Oklch {
	let r = decode(red);
	let g = decode(green);
	let b = decode(blue);
	let long = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	let medium = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	let short = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	let a = 1.9779984951 * long - 2.428592205 * medium + 0.4505937099 * short;
	let chromatic = 0.0259040371 * long + 0.7827717662 * medium - 0.808675766 * short;
	return {
		c: Math.hypot(a, chromatic),
		h: ((Math.atan2(chromatic, a) * 180) / Math.PI + 360) % 360,
		l: 0.2104542553 * long + 0.793617785 * medium - 0.0040720468 * short,
	};
}

/** A colour token, resolving semantic aliases onto the primitive palette. */
function token(name: string): Rgb {
	let declaration = new RegExp(`--color-${name}:\\s*([^;]+);`).exec(THEME)?.[1]?.trim();
	if (!declaration) throw new Error(`no --color-${name} in the theme`);
	let alias = /^var\(--color-([\w-]+)\)$/.exec(declaration);
	if (alias) return token(alias[1]!);
	let mix =
		/^color-mix\(in (srgb|oklab), var\(--color-([\w-]+)\) ([\d.]+)%, (?:var\(--color-([\w-]+)\)|transparent)\)$/
			.exec(declaration);
	if (mix) {
		let foreground = token(mix[2]!);
		let background = token(mix[4] ?? "page");
		let alpha = Number(mix[3]) / 100;
		if (mix[1] === "oklab") {
			let foregroundOklch = toOklch(foreground);
			let backgroundOklch = toOklch(background);
			let foregroundRadians = (foregroundOklch.h * Math.PI) / 180;
			let backgroundRadians = (backgroundOklch.h * Math.PI) / 180;
			let a = foregroundOklch.c * Math.cos(foregroundRadians) * alpha
				+ backgroundOklch.c * Math.cos(backgroundRadians) * (1 - alpha);
			let b = foregroundOklch.c * Math.sin(foregroundRadians) * alpha
				+ backgroundOklch.c * Math.sin(backgroundRadians) * (1 - alpha);
			return fromOklch({
				c: Math.hypot(a, b),
				h: ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360,
				l: foregroundOklch.l * alpha + backgroundOklch.l * (1 - alpha),
			});
		}
		return {
			blue: foreground.blue * alpha + background.blue * (1 - alpha),
			green: foreground.green * alpha + background.green * (1 - alpha),
			red: foreground.red * alpha + background.red * (1 - alpha),
		};
	}
	let found = /^oklch\(([\d.]+)\s+([\d.]+)\s+([\d.]+)\)$/.exec(declaration);
	if (!found) throw new Error(`no --color-${name} in the theme`);
	return fromOklch({ c: Number(found[2]), h: Number(found[3]), l: Number(found[1]) });
}

function hex({ blue, green, red }: Rgb): string {
	return `#${
		[red, green, blue]
			.map(value => {
				return Math.round(Math.min(1, Math.max(0, value)) * 255)
					.toString(16)
					.padStart(2, "0");
			})
			.join("")
	}`;
}

function lightness({ blue, green, red }: Rgb): number {
	return toOklch({ blue, green, red }).l;
}

type Mark = { name: string; token: string; recorded: string };

/** Every highlight the stylesheet declares, with the colour written beside it. */
function marks(): Mark[] {
	let pattern = /\/\* (#[0-9a-f]{6}) \*\/\s*\n\s*background-color: var\(--color-([\w-]+)\)/g;
	let named = /::highlight\((plan-[a-z-]+)\)/g;

	let names = [...STYLES.matchAll(named)].map(match => match[1]!);
	let found = [...STYLES.matchAll(pattern)].map((match, index) => ({
		name: names[index] ?? `#${index}`,
		recorded: match[1]!,
		token: match[2]!,
	}));

	if (found.length === 0) throw new Error("no highlight declarations found");
	return found;
}

/**
 * How far a mark has to be from the page to be one.
 *
 * The invisible tone that prompted this rendered `#f9fbff`, a lightness of
 * 0.979 against a page of 1.0. Anything that close is not a highlight, whatever
 * the stylesheet says it is.
 */
const PERCEPTIBLE = 0.04;

describe("marking prose", () => {
	let page = token("page");

	it("declares every highlight against a token the theme has", () => {
		for (let mark of marks()) expect(() => token(mark.token)).not.toThrow();
	});

	it("paints each one far enough from the page to be seen", () => {
		for (let mark of marks()) {
			let painted = token(mark.token);
			let distance = lightness(page) - lightness(painted);

			// Asserted as an object so a failure names the mark and what it
			// renders as, rather than reporting a bare number nobody can place.
			expect({ mark: mark.name, renders: hex(painted), visible: distance > PERCEPTIBLE })
				.toEqual({ mark: mark.name, renders: hex(painted), visible: true });
		}
	});

	/** The recorded colour is what the next person will calibrate against. */
	it("records beside each one the colour it actually renders", () => {
		for (let mark of marks()) {
			expect({ mark: mark.name, hex: mark.recorded }).toEqual({
				mark: mark.name,
				hex: hex(token(mark.token)),
			});
		}
	});
});

describe("sidebar navigation", () => {
	it("uses primary text for the selected document", () => {
		expect(NAVIGATION).toMatch(
			/\.project-sidebar-document-current\s*{[^}]*color:\s*var\(--color-text-primary\)/s,
		);
	});

	it("keeps every rail row on one compact height, inset, and gap", () => {
		expect(NAVIGATION).toMatch(/--project-sidebar-row:\s*calc\(var\(--spacing\) \* 7\.5\)/);
		for (
			let row of [
				"primary-action",
				"project-row",
				"document",
				"child",
				"account",
			]
		) {
			expect(NAVIGATION).toMatch(
				new RegExp(
					`\\.project-sidebar-${row}\\s*{[^}]*min-height:\\s*var\\(--project-sidebar-row\\)`,
					"s",
				),
			);
		}
	});
});

describe("motion contracts", () => {
	it("uses semantic tokens for app popovers", () => {
		expect(THEME).toMatch(
			/\.motion-popover\s*{[^}]*var\(--dropdown-open-dur\)[^}]*var\(--dropdown-ease\)/s,
		);
	});

	it("settles app popovers under reduced motion", () => {
		expect(THEME).toMatch(
			/@media \(prefers-reduced-motion: reduce\)\s*{[\s\S]*?\.motion-popover[\s\S]*?transition:\s*none;[\s\S]*?}/,
		);
	});

	it("uses the movement curve for the overlay sidebar", () => {
		expect(THEME).toMatch(/--motion-move:\s*cubic-bezier\([^)]+\);/);
		expect(NAVIGATION).toMatch(
			/\.motion-sidebar\s*{[^}]*transition:\s*width var\(--sidebar-open-dur\) var\(--motion-move\)/s,
		);
	});

	it("moves the document with the split Chat track", () => {
		expect(THEME).toMatch(
			/\.workspace-chat-panel\[data-pane-moving\]\s*{[^}]*transition:\s*width var\(--panel-open-dur\) var\(--motion-move\)/s,
		);
		expect(THEME).toMatch(
			/\.motion-content-swap\s*{[^}]*var\(--swap-direction, 1\)/s,
		);
	});

	it("settles the sidebar under reduced motion", () => {
		expect(NAVIGATION).toMatch(
			/@media \(prefers-reduced-motion: reduce\)\s*{[\s\S]*?\.motion-sidebar[\s\S]*?transition:\s*none;[\s\S]*?}/,
		);
	});

	it("uses semantic dropdown timing for comment previews", () => {
		expect(STYLES).toMatch(
			/\.motion-comment-preview\s*{[^}]*var\(--dropdown-open-dur\)[^}]*var\(--dropdown-ease\)/s,
		);
		expect(STYLES).toMatch(
			/\.motion-comment-preview\.is-closing\s*{[^}]*var\(--dropdown-close-dur\)/s,
		);
		expect(STYLES).toMatch(
			/@starting-style\s*{[^}]*\.motion-comment-preview\.is-open\s*{[^}]*opacity:\s*0/s,
		);
	});

	it("settles comment previews under reduced motion", () => {
		expect(STYLES).toMatch(
			/@media \(prefers-reduced-motion: reduce\)\s*{[\s\S]*?\.motion-comment-preview[\s\S]*?transition:\s*none;[\s\S]*?}/,
		);
	});

	it("uses the page timing, distance, and smooth curve for content swaps", () => {
		expect(THEME).toMatch(
			/\.motion-content-swap\s*{[^}]*var\(--page-slide-distance\)[^}]*var\(--page-slide-dur\)[^}]*var\(--motion-smooth-out\)/s,
		);
	});

	it("releases the transformed containing block after content swaps settle", () => {
		expect(THEME).toMatch(
			/\.motion-content-swap\.is-open\s*{[^}]*transform:\s*none;[^}]*will-change:\s*auto;/s,
		);
	});

	it("sizes a content swap stack's row by the stack, not by its layers' content", () => {
		expect(THEME).toMatch(
			/\.content-swap-stack\s*{[^}]*grid-template-rows:\s*minmax\(0,\s*1fr\);/s,
		);
	});

	it("settles content swaps under reduced motion", () => {
		expect(THEME).toMatch(
			/@media \(prefers-reduced-motion: reduce\)\s*{[\s\S]*?\.motion-content-swap[\s\S]*?transition:\s*none;[\s\S]*?}/,
		);
	});
});

describe("disclosure motion", () => {
	it("uses the accordion timing and movement curve for bounded collapse", () => {
		expect(THEME).toMatch(
			/\.motion-collapse\s*{[^}]*var\(--acc-expand\)[^}]*var\(--motion-move\)/s,
		);
	});

	it("uses the collapse timing when closing", () => {
		expect(THEME).toMatch(/\.motion-collapse\.is-closing\s*{[^}]*var\(--acc-collapse\)/s);
	});

	it("settles disclosure motion under reduced motion", () => {
		let reduced = THEME.match(
			/@media \(prefers-reduced-motion: reduce\)\s*{([\s\S]*?)\n}/,
		)?.[1];
		expect(reduced).toContain(".motion-collapse,");
		expect(reduced).toContain(".motion-collapse-content {");
		expect(reduced).toMatch(/transition:\s*none;/);
	});
});

describe("feedback motion", () => {
	it("gates picker option colour feedback on pointer modality", () => {
		expect(THEME).toMatch(
			/:root\[data-motion-input="pointer"\]\s+\.motion-picker-option\s*{[^}]*background-color var\(--duration-fast\) var\(--ease-out\)/s,
		);
		expect(THEME).toMatch(
			/@media \(prefers-reduced-motion: reduce\)\s*{[\s\S]*?:root\[data-motion-input="pointer"\]\s+\.motion-picker-option\s*{[^}]*transition:\s*none;/,
		);
	});

	it("uses CSS-native starting styles for one-shot pointer feedback", () => {
		for (
			let [kind, duration] of [
				["icon", "icon-swap-dur"],
				["count", "badge-pop-dur"],
				["alert", "toast-open"],
			]
		) {
			expect(THEME).toMatch(
				new RegExp(
					`:root\\[data-motion-input="pointer"\\]\\s+\\.motion-feedback\\[data-motion-feedback="${kind}"\\]\\s*{[^}]*transition-duration: var\\(--${duration}\\)[^}]*transition-timing-function: var\\(--motion-smooth-out\\)`,
					"s",
				),
			);
		}
		expect(THEME).toContain("@starting-style");
		expect(THEME).not.toContain("@keyframes feedback-");
	});

	it("leaves feedback opacity to the component", () => {
		for (let kind of ["icon", "count", "alert"]) {
			let settled = new RegExp(
				`\\.motion-feedback\\[data-motion-feedback="${kind}"\\]\\s*{([^}]*)}`,
			).exec(THEME)?.[1];
			expect(settled).not.toMatch(/opacity:/);
		}
	});

	it("keeps one-shot feedback below 300ms", () => {
		for (let token of ["icon-swap-dur", "badge-pop-dur", "toast-open"]) {
			let value = new RegExp(`--${token}:\\s*(\\d+)ms;`).exec(THEME)?.[1];
			expect({ token, duration: Number(value), short: Number(value) < 300 }).toEqual({
				token,
				duration: Number(value),
				short: true,
			});
		}
	});

	it("keeps icon and count deformation subtle", () => {
		let startingStyle = THEME.slice(THEME.indexOf("@starting-style"));
		for (
			let [kind, origin] of [
				["icon", "scale(0.96)"],
				["count", "translateY(2px) scale(0.96)"],
			]
		) {
			let body = new RegExp(
				`\\.motion-feedback\\[data-motion-feedback="${kind}"\\]\\s*{([\\s\\S]*?)\\n\\s*}`,
			).exec(startingStyle)?.[1];
			let scale = Number(/scale\(([\d.]+)\)/.exec(body ?? "")?.[1]);
			expect({ kind, origin, scale, subtle: scale >= 0.95 }).toEqual({
				kind,
				origin,
				scale,
				subtle: true,
			});
		}
	});

	it("settles feedback under reduced motion", () => {
		let reduced = THEME.match(
			/@media \(prefers-reduced-motion: reduce\)\s*{([\s\S]*?)\n}/,
		)?.[1];
		expect(reduced).toMatch(
			/:root\[data-motion-input="pointer"\]\s+\.motion-feedback\[data-motion-feedback\]\s*{/,
		);
		expect(reduced).toMatch(/transition-duration:\s*0s;/);
	});
});

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("editor feedback motion", () => {
	it("uses host semantic timing and easing only for pointer-owned feedback", () => {
		for (
			let [kind, duration] of [
				["icon", "icon-swap-dur"],
				["count", "badge-pop-dur"],
				["alert", "toast-open"],
			]
		) {
			expect(FEEDBACK).toMatch(
				new RegExp(
					`:root\\[data-motion-input="pointer"\\]\\s+\\.editor-motion-feedback\\[data-motion-feedback="${kind}"\\][^{}]*{[^}]*transition-duration: var\\(--${duration}\\)[^}]*transition-timing-function: var\\(--motion-smooth-out\\)`,
					"s",
				),
			);
		}
		for (let [kind, duration] of [["icon", "icon-swap-dur"], ["alert", "toast-open"]]) {
			expect(FEEDBACK).toMatch(
				new RegExp(
					`\\.editor-motion-feedback\\[data-motion-feedback="${kind}"\\]\\[data-motion-owned="pointer"\\][^{}]*{[^}]*transition-duration: var\\(--${duration}\\)`,
					"s",
				),
			);
		}
		expect(FEEDBACK).not.toMatch(
			/(?:^|})\s*\.editor-motion-feedback\[data-motion-feedback="(?:icon|count|alert)"\]\s*{[^}]*transition-duration/s,
		);
	});

	it("starts editor icon, count, and alert feedback from their semantic origins", () => {
		let starting = FEEDBACK.slice(FEEDBACK.indexOf("@starting-style"));
		expect(
			new RegExp(`^${escapeRegExp("scale(0.96) \\a[0]+*?$^|{}.")}$`).test(
				"scale(0.96) \\a[0]+*?$^|{}.",
			),
		).toBe(true);
		expect(
			new RegExp(`^${escapeRegExp("scale(0.96) \\a[0]+*?$^|{}.")}$`).test(
				"scale(0X96) \\a0+$^|{}X",
			),
		).toBe(false);
		for (
			let [kind, origin] of [
				["icon", "scale(0.96)"],
				["count", "translateY(2px) scale(0.96)"],
				["alert", "translateY(4px)"],
			]
		) {
			expect(starting).toMatch(
				new RegExp(
					`\\.editor-motion-feedback\\[data-motion-feedback="${kind}"\\]\\s*{[^}]*opacity: 0;[^}]*transform: ${
						escapeRegExp(origin)
					}`,
					"s",
				),
			);
		}
	});

	it("settles pointer-owned editor feedback under reduced motion", () => {
		expect(FEEDBACK).toMatch(
			/@media \(prefers-reduced-motion: reduce\)\s*{[^}]*:root\[data-motion-input="pointer"\]\s+\.editor-motion-feedback\[data-motion-feedback\][^{}]*\.editor-motion-feedback\[data-motion-feedback\]\[data-motion-owned="pointer"\]\s*{[^}]*transition-duration:\s*0s;/s,
		);
	});
});

describe("child document shell", () => {
	it("shares one safe-area-aware header height with the compact child offset", () => {
		expect(NAVIGATION).toMatch(
			/--document-shell-header-height:\s*calc\(3rem \+ env\(safe-area-inset-top\)\)/,
		);
		expect(NAVIGATION).toMatch(
			/:root\[data-plan-coarse-pointer\][^{]*\{[^}]*--document-shell-header-height:\s*calc\(3\.75rem \+ env\(safe-area-inset-top\)\)/s,
		);
		expect(NAVIGATION).toMatch(
			/\.room-header\s*\{[^}]*height:\s*var\(--document-shell-header-height\)/s,
		);
		expect(NAVIGATION).toMatch(
			/\.workspace-root\[data-workspace-mode="compact"\][^{]*\.anchored-child-card\s*\{[^}]*inset:\s*var\(--child-bar-height\) 0 0/s,
		);
	});

	it("declares each child motion token once", () => {
		for (
			let token of [
				"--child-open-dur",
				"--child-close-dur",
				"--child-scrim-dur",
				"--child-scrim-lag-dur",
				"--child-ease",
				"--child-recede-step",
				"--child-scrim-opacity",
				"--child-zoom-push",
				"--child-bar-height",
			]
		) expect(THEME.match(new RegExp(`${token}:`, "g"))?.length).toBe(1);
	});
});
