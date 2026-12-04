import { endWhole, setExitCode } from "../exit";

/**
 * Compiled as chopin is (`bun build --compile`) by Windows CI, which checks the exit code its caller sees. It sets
 * its argument as chopin's commands set theirs, through `setExitCode`, and ends as chopin does, through `endWhole`.
 * With `--bun-alone` it sets `process.exitCode` and leaves the end to Bun, to show what Bun alone does with the code.
 */
let code = Number(process.argv[2]);
if (process.argv.includes("--bun-alone")) process.exitCode = code;
else {
	setExitCode(code);
	await endWhole();
}
