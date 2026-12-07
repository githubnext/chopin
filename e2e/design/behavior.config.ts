import { defineConfig } from "@playwright/test";
import visual from "./playwright.config";
import type { DesignOptions } from "./fixture";

export default defineConfig<DesignOptions>({
	...visual,
	testMatch: [
		"interactions.e2e.ts",
		"responsive.e2e.ts",
		"build-blockers.e2e.ts",
		"build-status.e2e.ts",
		"assistant-ui-geometry.e2e.ts",
		"assistant-ui-theme.e2e.ts",
		"chat-media.e2e.ts",
		"touch-targets.e2e.ts",
		"connecting-indicator.e2e.ts",
		"machine-light.e2e.ts",
		"emoji.e2e.ts",
		"cursors.e2e.ts",
		"contrast.e2e.ts",
		"diagram-contrast.e2e.ts",
		"decisions-inbox.e2e.ts",
		"decisions-collapse.e2e.ts",
	],
	workers: 2,
	outputDir: "../test-results/design-behavior",
	reporter: [
		["list"],
		["html", { outputFolder: "../playwright-report/design-behavior", open: "never" }],
		...(process.env.CI
			? [["json", { outputFile: "../.scratch/ci-reports/design.json" }]] as const
			: []),
	],
	use: {
		...visual.use,
		visualReview: false,
		/*
		 * On GitHub's 4-vCPU runners Chromium's headless shell sometimes stopped drawing a page for
		 * good while the Diagram kinds plate drew, and the page stopped answering: its renderer's
		 * main thread waited, with its raster workers idle. That fits crbug.com/590693531, where a
		 * best-effort raster job is suspected of missing a wakeup, and this is its workaround: the
		 * contrast tests stalled 3 times in 3,136 runs without it and not once in 4,000 with it.
		 * Take it out once Chromium fixes that bug.
		 */
		launchOptions: { args: ["--disable-best-effort-tasks"] },
	},
});
