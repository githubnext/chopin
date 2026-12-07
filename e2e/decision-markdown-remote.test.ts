import { describe, expect, it } from "bun:test";

import { isRemoteImageUrl } from "./decision-markdown-remote";

const REMOTE = "https://images.example.com/mockup.png";

describe("isRemoteImageUrl", () => {
	it("matches requests to the exact remote image origin", () => {
		expect(isRemoteImageUrl("https://images.example.com/mockup.png", REMOTE)).toBe(true);
		expect(isRemoteImageUrl("https://images.example.com:443/other.png?v=1", REMOTE)).toBe(true);
		expect(isRemoteImageUrl("https://IMAGES.EXAMPLE.COM/mockup.png", REMOTE)).toBe(true);
	});

	it("rejects host-prefix spoofs, different schemes or ports, and malformed URLs", () => {
		for (
			let url of [
				"https://images.example.com.evil.test/mockup.png",
				"https://images.example.com:8443/mockup.png",
				"https://images.example.com@evil.test/mockup.png",
				"http://images.example.com/mockup.png",
				"https://evil.test/https://images.example.com/mockup.png",
				"http://127.0.0.1:4173/images/abc.webp",
				"data:image/png;base64,iVBORw0KGgo=",
				"not a valid url",
			]
		) {
			expect(isRemoteImageUrl(url, REMOTE), url).toBe(false);
		}
		expect(isRemoteImageUrl("data:text/plain,a", "data:text/plain,b")).toBe(false);
	});
});
