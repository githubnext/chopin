import { expect, test } from "bun:test";
import { baseCheckpoint, baseEngineArgs } from "./base-builder";

const attestation = { v: 1, keyId: "c".repeat(16), payload: "base", signature: "A".repeat(86) };

test("a base checkpoint keeps the helper's handle as the helper gave it", () => {
	for (let handle of ["builder-image-1.1", "builder-image-1.2", "opaque"]) {
		expect(baseCheckpoint({ handle, attestation, position: 1 })).toEqual({
			handle,
			attestation,
			position: 1,
		});
	}
	expect(baseCheckpoint({ handle: "builder-image-1.2", attestation, position: 2 })?.position)
		.toBe(2);
});

test("a base checkpoint without a handle, an attestation or a known position is refused", () => {
	for (
		let answer of [
			{ attestation, position: 1 },
			{ handle: "", attestation, position: 1 },
			{ handle: 7, attestation, position: 1 },
			{ handle: "builder-image-1.1", position: 1 },
			{ handle: "builder-image-1.1", attestation: "signed", position: 1 },
			{ handle: "builder-image-1.3", attestation, position: 3 },
			{ handle: "builder-image-1.1", attestation },
		]
	) {
		expect(baseCheckpoint(answer)).toBeUndefined();
	}
});

test("a base build calls the host snapshot CLI's host commands through the helper", () => {
	expect(baseEngineArgs(["checkpoint", "--image", "/srv/images/b.img"], "/run/pool/images.sock"))
		.toEqual([
			"host",
			"checkpoint",
			"--image",
			"/srv/images/b.img",
			"--mount-helper",
			"/run/pool/images.sock",
			"--json",
		]);
});
