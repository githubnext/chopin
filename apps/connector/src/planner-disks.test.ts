import { afterAll, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forgetResetDisk, holdDisk, stampPlannerReset } from "./planner-disks";

let scratch = await mkdtemp(join(tmpdir(), "chopin-planner-disks-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

/** A state directory with a Planner slot for each of `documents`: its disk, tokens and agent state. */
async function machine(documents: string[]) {
	let directory = await mkdtemp(join(scratch, "state-"));
	let folder = join(directory, "guests", "planners");
	await mkdir(folder, { recursive: true });
	for (let document of documents) {
		await writeFile(join(folder, `${document}.disk`), "");
		await mkdir(join(folder, `${document}.tokens`));
		await mkdir(join(folder, `${document}.agent`));
	}
	let slot = (document: string) => join(folder, document);
	return {
		directory,
		slot,
		kept: (document: string) =>
			[".disk", ".tokens", ".agent"].map(end => existsSync(`${slot(document)}${end}`)),
		/** Holds `document`'s disk, as a launch running on it does. */
		running: (document: string) => holdDisk(`${slot(document)}.disk`),
	};
}

const D = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

test("a disk another chopin holds can't be held, and one a chopin that is gone held is taken over", async () => {
	let it = await machine([D(1), D(2)]);
	// Another process, alive, holds D(1); one that is gone held D(2).
	let other = Bun.spawn(["sleep", "30"]);
	try {
		await writeFile(`${it.slot(D(1))}.disk.held`, String(other.pid));
		await writeFile(`${it.slot(D(2))}.disk.held`, "999999999");
		await expect(holdDisk(`${it.slot(D(1))}.disk`, 300)).rejects.toThrow(
			`Its disk is in use by another chopin (process ${other.pid}).`,
		);
		let release = await holdDisk(`${it.slot(D(2))}.disk`, 300);
		await release();
		expect(existsSync(`${it.slot(D(2))}.disk.held`)).toBe(false);
	} finally {
		other.kill();
	}
});

test("a disk made before a writer last reset its Planner goes before its next launch, and one made after stays", async () => {
	let it = await machine([D(3)]);
	await stampPlannerReset(it.slot(D(3)), 2_000);
	let said = "";
	let output = {
		say: (...lines: string[]) => void (said += lines.join("\n")),
		style: { dim: (text: string) => text },
	} as unknown as Parameters<typeof forgetResetDisk>[2]["output"];
	// Its next launch: the credential names the reset Chopin has. Equal keeps it; later removes it.
	let item = { document: D(3), repository: "octo-org/score", output };
	expect(await forgetResetDisk(it.slot(D(3)), 2_000, item)).toBe(false);
	expect(it.kept(D(3))).toEqual([true, true, true]);
	// One a launch of this process still holds is left for it.
	let release = await it.running(D(3));
	expect(await forgetResetDisk(it.slot(D(3)), 3_000, item)).toBe(false);
	await release();
	expect(await forgetResetDisk(it.slot(D(3)), 3_000, item)).toBe(true);
	expect(it.kept(D(3))).toEqual([false, false, false]);
	expect(existsSync(`${it.slot(D(3))}.reset`)).toBe(false);
	expect(existsSync(`${it.slot(D(3))}.disk.held`)).toBe(false);
	expect(said).toContain("its Planner was reset in Chopin");
	expect(said).toContain("Any commits on it that were never pushed went with it.");
	// A disk from before any reset, with none Chopin names, stays.
	let fresh = await machine([D(4)]);
	expect(await forgetResetDisk(fresh.slot(D(4)), undefined, item)).toBe(false);
	expect(fresh.kept(D(4))).toEqual([true, true, true]);
});
