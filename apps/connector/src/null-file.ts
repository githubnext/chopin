/**
 * The file a program reads as empty, and the one to name wherever the connector hands git or
 * another program a file to read nothing from or write nothing to: Windows' NUL device by that
 * name, and /dev/null elsewhere. Never Node's `os.devNull`, which on Windows is `\\.\nul`: Git for
 * Windows refuses that path ("unable to access '\\.\nul': Invalid argument") as a configuration
 * file, on every command.
 */
export const nullFile = (platform: NodeJS.Platform = process.platform): string =>
	platform === "win32" ? "NUL" : "/dev/null";
