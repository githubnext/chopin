import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "../../../..");
const GUIDES = ["README.md", "docs/authentication.md", "docs/self-hosting.md"];

/**
 * The GitHub App's repository permissions, as every guide that sets the App up lists them. Contents
 * and Pull requests are writable because launches push and open draft pull requests with the App's
 * installation tokens; `launchGitHubToken` checks for both.
 */
const PERMISSIONS = [
	"Contents:        Read and write",
	"Pull requests:   Read and write",
	"Workflows:       Read and write",
	"Actions:         Read-only",
	"Checks:          Read-only",
	"Commit statuses: Read-only",
	"Issues:          Read-only",
	"Metadata:        Read-only (automatic)",
].join("\n");

/**
 * The one organization permission: `Admission` reads organization and team memberships with it,
 * so both lists that read them need it.
 */
const ORGANIZATION_PERMISSIONS = "Members:         Read-only";

/**
 * Every `text` block in `markdown` that starts with `first`, the way the guides show permissions,
 * with the line that leads into it.
 */
function permissionBlocks(markdown: string, first: string) {
	return [...markdown.matchAll(/([^\n]*)\n+```text\n([\s\S]*?)\n```/g)]
		.filter(match => match[2]!.startsWith(first))
		.map(match => ({ lead: match[1]!, block: match[2]! }));
}

test("every guide that sets up the GitHub App lists the same repository permissions", async () => {
	for (let file of GUIDES) {
		let blocks = permissionBlocks(await readFile(join(ROOT, file), "utf8"), "Contents:")
			.map(found => found.block);
		expect({ file, blocks }).toEqual({ file, blocks: [PERMISSIONS] });
	}
});

test("every guide that sets up the GitHub App asks for Members: Read-only for organization and team sign-in", async () => {
	for (let file of GUIDES) {
		let blocks = permissionBlocks(await readFile(join(ROOT, file), "utf8"), "Members:");
		expect({ file, blocks: blocks.map(found => found.block) }).toEqual({
			file,
			blocks: [ORGANIZATION_PERMISSIONS],
		});
		for (let name of ["GITHUB_ALLOWED_ORGANIZATIONS", "GITHUB_ALLOWED_TEAMS"]) {
			expect({ file, lead: blocks[0]!.lead }).toEqual({
				file,
				lead: expect.stringContaining(`\`${name}\``),
			});
		}
	}
});
