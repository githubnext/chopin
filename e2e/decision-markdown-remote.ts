/** Whether `url` shares the exact origin (scheme, host and port) of `remote`. */
export function isRemoteImageUrl(url: string, remote: string): boolean {
	try {
		let target = new URL(url);
		let expected = new URL(remote);
		return expected.origin !== "null" && target.origin === expected.origin;
	} catch {
		return false;
	}
}
