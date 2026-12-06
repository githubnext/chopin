import { describe, expect, it } from "bun:test";

const PREVIEW_CONFIGURATION = [
	"AGENT",
	"BACKGROUND_JOBS",
	"CONVERSATION_PLAN",
	"DECISIONS_MODEL",
	"OPENAI_API_KEY",
	"JEV_API_KEY",
	"APP_ORIGIN",
	"PREVIOUS_ORIGINS",
	"GITHUB_APP_SLUG",
	"GITHUB_APP_CLIENT_ID",
	"GITHUB_APP_CLIENT_SECRET",
	"GITHUB_ALLOWED_USERS",
	"GITHUB_ALLOWED_ORGANIZATIONS",
	"GITHUB_ALLOWED_TEAMS",
	"MODEL",
	"SESSION_ENCRYPTION_KEY",
	"WEB_RESEARCH",
] as const;

describe("deployment compose", () => {
	it("leaves preview configuration for Coolify's runtime environment", async () => {
		let source = await Bun.file(new URL("../compose.yaml", import.meta.url)).text();
		let compose = Bun.YAML.parse(source) as {
			services?: { app?: { environment?: Record<string, unknown> } };
		};
		let environment = compose.services?.app?.environment;

		expect(environment).toBeDefined();
		for (let name of PREVIEW_CONFIGURATION) {
			expect(environment?.[name]).toBe(`\${${name}}`);
		}
		expect(environment).toMatchObject({
			DATABASE_URL: "postgresql://chopin:chopin@${SERVICE_NAME_DB:-db}:5432/chopin?sslmode=disable",
			SERVICE_URL_APP_8787: null,
			STORAGE_DRIVER: "postgres",
		});
	});

	it("gives a stopping process time to hand over, and builds with the image that runs now", async () => {
		let source = await Bun.file(new URL("../compose.yaml", import.meta.url)).text();
		let compose = Bun.YAML.parse(source) as {
			services?: {
				app?: { stop_grace_period?: string; build?: { args?: Record<string, string> } };
			};
		};
		// Longer than the turn wait, unready window, request wait and commit of a hand-over.
		expect(compose.services?.app?.stop_grace_period).toBe("30s");
		expect(compose.services?.app?.build?.args).toEqual({
			PREVIOUS_IMAGE: "${PREVIOUS_IMAGE:-no-previous}",
		});
		let dockerfile = await Bun.file(new URL("../Dockerfile", import.meta.url)).text();
		expect(dockerfile).toContain("ARG PREVIOUS_IMAGE=no-previous");
		expect(dockerfile).toContain("AS no-previous");
	});
});

/**
 * Each FROM's image as a registry's dependency scanner reads it before any build, as Azure Container
 * Registry's `az acr build` does: only plain `${NAME}` and `$NAME`, filled from the ARG defaults, and
 * a substitution with a modifier (`${NAME:-word}`) left as it is written.
 */
function scannedFroms(dockerfile: string) {
	let defaults = new Map<string, string>();
	let stages = new Set<string>();
	let froms: Array<{ written: string; image: string; stage: boolean }> = [];
	for (let line of dockerfile.split("\n")) {
		let arg = /^ARG\s+([A-Za-z_][A-Za-z0-9_]*)(?:=(\S*))?\s*$/.exec(line);
		if (arg) defaults.set(arg[1]!, arg[2] ?? "");
		let from = /^FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?\s*$/i.exec(line);
		if (!from) continue;
		let image = from[1]!.replace(
			/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g,
			(_, braced?: string, bare?: string) => defaults.get(braced ?? bare!) ?? "",
		);
		froms.push({ written: from[1]!, image, stage: stages.has(image) });
		if (from[2]) stages.add(from[2]);
	}
	return froms;
}

/** An image reference as a registry parses one: a name of lowercase parts, a tag, a digest. */
const IMAGE_REFERENCE =
	/^(?:[a-z0-9.-]+(?::[0-9]+)?\/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9_.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$/;

describe("the Dockerfile's images", () => {
	it("are each a stage before it or an image reference, as a registry's scanner reads them before a build", async () => {
		let dockerfile = await Bun.file(new URL("../Dockerfile", import.meta.url)).text();
		let froms = scannedFroms(dockerfile);
		expect(froms.length).toBeGreaterThan(1);
		for (let { written, image, stage } of froms) {
			expect(stage || IMAGE_REFERENCE.test(image), `FROM ${written} reads as "${image}"`).toBe(
				true,
			);
		}
		// The image a deploy builds after: the stage that has none, unless the deploy names one.
		expect(froms.find(from => from.written.includes("PREVIOUS_IMAGE"))).toEqual({
			written: "${PREVIOUS_IMAGE}",
			image: "no-previous",
			stage: true,
		});
	});

	it("reads no FROM it can't: a substitution with a modifier is read as written", () => {
		let [, previous] = scannedFroms(
			[
				"ARG PREVIOUS_IMAGE=no-previous",
				"FROM oven/bun:1 AS no-previous",
				"FROM ${PREVIOUS_IMAGE:-no-previous} AS previous",
			]
				.join("\n"),
		);
		expect(previous!.stage || IMAGE_REFERENCE.test(previous!.image)).toBe(false);
	});
});
