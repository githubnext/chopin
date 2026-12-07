import { describe, expect, it } from "bun:test";

import { flushPkt, pktLine, sideband } from "./pkt-line";
import { PushLimits } from "./push-limits";
import {
	EMPTY_PACK,
	encodeReceivePackHeader,
	encodeReportStatus,
	filterReceiveAdvert,
	isGitHubWorkflowRefusal,
	joinBytes,
	parseReceivePackStream,
	parseReportStatus,
	ReceivePackWireError,
	ReportStatusError,
	workflowEditsOffMessage,
	ZERO_OID,
} from "./receive-pack-wire";

const A1 = "a".repeat(40);
const A2 = "b".repeat(40);
const dec = new TextDecoder();

function streamOf(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (let chunk of chunks) controller.enqueue(chunk);
			controller.close();
		},
	});
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
	let reader = stream.getReader();
	let chunks: Uint8Array[] = [];
	for (;;) {
		let step = await reader.read();
		if (step.done) break;
		if (step.value) chunks.push(step.value);
	}
	return joinBytes(chunks);
}

describe("receive-pack wire framing", () => {
	it("filters receive-pack advertisement capabilities, stripping atomic/push-options/report-status-v2/push-cert", async () => {
		let raw = joinBytes([
			pktLine("# service=git-receive-pack\n"),
			flushPkt,
			pktLine(
				`${A1} refs/heads/main\0report-status report-status-v2 delete-refs side-band-64k quiet atomic ofs-delta push-options push-cert=nonce agent=git/2.47 object-format=sha1\n`,
			),
			pktLine(`${A2} refs/heads/dev\n`),
			flushPkt,
		]);
		// Split across awkward 3-byte chunks to verify streaming reassembly.
		let chunks: Uint8Array[] = [];
		for (let i = 0; i < raw.length; i += 3) chunks.push(raw.subarray(i, i + 3));
		let filtered = dec.decode(await readAll(await filterReceiveAdvert(streamOf(chunks))));
		expect(filtered).toContain("# service=git-receive-pack\n");
		expect(filtered).toContain(
			"report-status delete-refs side-band-64k quiet ofs-delta agent=git/2.47 object-format=sha1\n",
		);
		expect(filtered).not.toContain("report-status-v2");
		expect(filtered).not.toContain("atomic");
		expect(filtered).not.toContain("push-options");
		expect(filtered).not.toContain("push-cert");
		expect(filtered).toContain(`${A2} refs/heads/dev\n`);
	});

	it("parses shallow lines, commands, capabilities, and hands back unbuffered pack bytes", async () => {
		let pack = new Uint8Array([0x50, 0x41, 0x43, 0x4b, 0xde, 0xad, 0xbe, 0xef]);
		let header = encodeReceivePackHeader(
			[A1],
			[
				{ old: ZERO_OID, new: A1, ref: "refs/heads/feat" },
				{ old: A1, new: A2, ref: "refs/heads/dev" },
			],
			["report-status", "side-band-64k", "agent=git/2.47"],
		);
		let parsed = await parseReceivePackStream(
			streamOf([header.subarray(0, 17), header.subarray(17), pack]),
		);
		expect(parsed.shallows).toEqual([A1]);
		expect(parsed.commands).toEqual([
			{ old: ZERO_OID, new: A1, ref: "refs/heads/feat" },
			{ old: A1, new: A2, ref: "refs/heads/dev" },
		]);
		expect(parsed.capabilities).toMatchObject({
			reportStatus: true,
			sideband64k: true,
			atomic: false,
			pushOptions: false,
			pushCert: false,
			agent: "git/2.47",
		});
		expect(await readAll(parsed.pack)).toEqual(pack);
	});

	it("refuses atomic, push-options, push-cert, duplicate refs, empty command lists, and oversized headers", async () => {
		for (let cap of ["atomic", "push-options", "push-cert=xyz"]) {
			let body = encodeReceivePackHeader(
				[],
				[{ old: ZERO_OID, new: A1, ref: "refs/heads/a" }],
				["report-status", cap],
			);
			await expect(parseReceivePackStream(streamOf([body]))).rejects.toBeInstanceOf(
				ReceivePackWireError,
			);
		}
		let dup = encodeReceivePackHeader(
			[],
			[
				{ old: ZERO_OID, new: A1, ref: "refs/heads/a" },
				{ old: ZERO_OID, new: A2, ref: "refs/heads/a" },
			],
			["report-status"],
		);
		await expect(parseReceivePackStream(streamOf([dup]))).rejects.toMatchObject({ status: 400 });
		await expect(parseReceivePackStream(streamOf([flushPkt]))).rejects.toMatchObject({
			status: 400,
		});
		let overHeader = encodeReceivePackHeader(
			[],
			[{ old: ZERO_OID, new: A1, ref: "refs/heads/a" }],
			["report-status"],
		);
		await expect(
			parseReceivePackStream(streamOf([overHeader]), { maxHeaderBytes: 20 }),
		).rejects.toMatchObject({ status: 413 });
	});

	it("round-trips plain and side-band-64k report-status and rejects truncated/malformed streams", () => {
		let sb = encodeReportStatus({
			unpack: "ok",
			results: [
				{ ref: "refs/heads/a", ok: true },
				{ ref: "refs/heads/b", ok: false, message: "refused: protected" },
			],
			remotes: [workflowEditsOffMessage("octo-org/score")],
			capabilities: {
				reportStatus: true,
				reportStatusV2: false,
				sideband64k: true,
				quiet: false,
			},
		});
		let parsedSb = parseReportStatus(sb);
		expect(parsedSb.unpack).toBe("ok");
		expect(parsedSb.statuses.get("refs/heads/a")).toEqual({ ok: true });
		expect(parsedSb.statuses.get("refs/heads/b")).toEqual({
			ok: false,
			message: "refused: protected",
		});
		expect(parsedSb.remotes.join("")).toContain("GITHUB_APP_WORKFLOW_REPOSITORIES");

		let plain = encodeReportStatus({
			unpack: "ok",
			results: [{ ref: "refs/heads/a", ok: true }],
			capabilities: {
				reportStatus: true,
				reportStatusV2: false,
				sideband64k: false,
				quiet: false,
			},
		});
		expect(parseReportStatus(plain).statuses.get("refs/heads/a")).toEqual({ ok: true });

		// Truncated stream (missing flush) or band-3 fatal error throws ReportStatusError (never ok!).
		expect(() => parseReportStatus(pktLine("unpack ok\n"))).toThrow(ReportStatusError);
		expect(() => parseReportStatus(joinBytes([sideband(3, "fatal: boom\n"), flushPkt]))).toThrow(
			ReportStatusError,
		);
		expect(EMPTY_PACK.byteLength).toBe(32);
		expect(
			isGitHubWorkflowRefusal(
				"refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission",
			),
		).toBe(true);
	});
});

describe("per-launch push limits", () => {
	it("enforces 30 pushes/min sliding window and 50 branches created per launch", () => {
		let clock = 1_000_000;
		let limits = new PushLimits({
			maxPushesPerMinute: 2,
			windowMs: 60_000,
			maxBranchesPerLaunch: 3,
			now: () => clock,
		});
		expect(limits.allowPush("L1")).toEqual({ ok: true });
		clock += 10_000;
		expect(limits.allowPush("L1")).toEqual({ ok: true });
		let denied = limits.allowPush("L1");
		expect(denied).toEqual({ ok: false, retryAfterSeconds: 50 });
		clock += 50_001;
		expect(limits.allowPush("L1")).toEqual({ ok: true });

		expect(limits.branchesRemaining("L1")).toBe(3);
		limits.recordBranchesCreated("L1", 2);
		expect(limits.branchesRemaining("L1")).toBe(1);
		limits.recordBranchesCreated("L1", 5);
		expect(limits.branchesRemaining("L1")).toBe(0);
	});
});
