/**
 * The line the session helper's launcher writes last on a Windows launch's stderr when its program
 * exited with a code that doesn't fit a byte (an NTSTATUS such as 0xC0000005): `jobs::exit_marker`
 * in apps/session-helper. Bun keeps only an exit code's low byte, so the connector reads the rest
 * here.
 */
const MARKER = /^chopin-session-helper: exit ([1-9]\d{0,9})$/;

/**
 * How a Windows launch ended in full, `exit <code>`, and the helper's line it was read from: where
 * the last line of its stderr is the session helper's, naming a code past 255 within 32 bits whose
 * low byte is the code Bun reported (`how`, `exit <0-255>`). Undefined otherwise, the line then
 * being the program's own. The program can print such a line too, so what this gives is words to
 * show alone and never decides anything: the kind of a failure, and so whose it is to fix, is told
 * from the code Bun reported (see `toldChopin`).
 */
export function wholeExit(
	how: string,
	stderr: readonly string[],
	platform: NodeJS.Platform = process.platform,
): { how: string; line: string } | undefined {
	if (platform !== "win32") return undefined;
	let kept = /^exit (\d{1,3})$/.exec(how);
	let line = stderr.at(-1);
	let marked = line === undefined ? undefined : MARKER.exec(line);
	if (!kept || !marked || line === undefined) return undefined;
	let whole = Number(marked[1]);
	if (whole <= 255 || whole > 0xffff_ffff || whole % 256 !== Number(kept[1])) return undefined;
	return { how: `exit ${whole}`, line };
}
