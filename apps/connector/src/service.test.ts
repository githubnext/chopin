import { expect, test } from "bun:test";
import {
	scheduledTaskScript,
	servicePath,
	systemdQuote,
	systemdUnit,
	taskAction,
	unsupportedPath,
	windowsArgument,
} from "./service";

/** The chopin and base dir the service runs; neither names a checkout, agent or Planner. */
const PROGRAM = {
	executable: "/home/ada/bin $HOME/chopin",
	directory: '/home/ada/My "state"/it\'s 100%',
};

test("the systemd unit runs connect --service with every word quoted and no secret in it", () => {
	let unit = systemdUnit(PROGRAM, "/opt/agent/bin:/usr/bin");
	expect(unit).toBe([
		"[Unit]",
		"Description=Chopin connector: runs the work Chopin places on this pool machine",
		"Documentation=https://github.com/githubnext/chopin/blob/main/docs/chopin-cli.md",
		"StartLimitIntervalSec=0",
		"",
		"[Service]",
		"Type=simple",
		'ExecStart="/home/ada/bin $HOME/chopin" "connect" "--service"',
		"WorkingDirectory=~",
		'Environment="PATH=/opt/agent/bin:/usr/bin"',
		'Environment="CHOPIN_HOME=/home/ada/My \\"state\\"/it\'s 100%%"',
		"Restart=always",
		"RestartSec=5",
		"KillMode=mixed",
		"Delegate=yes",
		"TimeoutStopSec=90",
		// No core dump of the connector, its snapshot engine or anything it starts: one could hold a key.
		"LimitCORE=0",
		'StandardOutput=append:/home/ada/My "state"/it\'s 100%%/chopin.log',
		'StandardError=append:/home/ada/My "state"/it\'s 100%%/chopin.log',
		"",
		"[Install]",
		"WantedBy=default.target",
		"",
	].join("\n"));
	expect(unit).not.toContain("chopin_m_");
	expect(systemdQuote("tab\there\\", "argument")).toBe('"tab\\x09here\\\\"');
	expect(systemdQuote("/opt/$HOME", "executable")).toBe('"/opt/$HOME"');
});

test("an executable path systemd cannot run is refused with a way around it", () => {
	for (let executable of ["/home/o'neil/bin/chopin", '/opt/"x"/chopin', "/opt/a\\b/chopin"]) {
		let problem = unsupportedPath("linux", { ...PROGRAM, executable });
		expect(problem).toContain(`systemd can't run ${JSON.stringify(executable)}`);
		expect(problem).toContain("install -m 755");
	}
	expect(unsupportedPath("linux", { ...PROGRAM, executable: "chopin" })).toContain("absolute");
	expect(unsupportedPath("linux", { ...PROGRAM, directory: "/a\nb" })).toContain(
		"control character",
	);
	expect(unsupportedPath("linux", PROGRAM)).toBeUndefined();
});

test("Windows arguments are quoted the way a program splits its command line", () => {
	expect(windowsArgument("plain")).toBe("plain");
	expect(windowsArgument("")).toBe('""');
	expect(windowsArgument("C:\\My Projects\\")).toBe('"C:\\My Projects\\\\"');
	expect(windowsArgument('say "hi"')).toBe('"say \\"hi\\""');
	expect(windowsArgument('a\\"b')).toBe('"a\\\\\\"b"');
});

/** What cmd /s /c runs: the text between the outer quotes, its carets outside quotes removed. */
function cmdParse(argument: string) {
	let inner = argument.match(/^\/d \/v:off \/s \/c "(.*)"$/)?.[1];
	if (inner === undefined) throw new Error(`not a cmd /s /c line: ${argument}`);
	let quoted = false;
	let out = "";
	let unquoted = "";
	for (let index = 0; index < inner.length; index++) {
		let character = inner[index]!;
		if (character === '"') quoted = !quoted;
		else if (!quoted && character === "^") character = inner[++index]!;
		else if (!quoted) unquoted += character;
		out += character;
	}
	return { line: out, unquoted };
}

/** How a program's C runtime splits its command line into arguments. */
function argv(line: string) {
	let words: string[] = [];
	let word: string | undefined;
	let quoted = false;
	for (let index = 0; index < line.length;) {
		let character = line[index]!;
		if (!quoted && /\s/.test(character)) {
			if (word !== undefined) words.push(word);
			word = undefined;
			index++;
			continue;
		}
		word ??= "";
		let slashes = 0;
		while (line[index] === "\\") {
			slashes++;
			index++;
		}
		if (line[index] === '"') {
			word += "\\".repeat(Math.floor(slashes / 2));
			if (slashes % 2) word += '"';
			else quoted = !quoted;
			index++;
		} else {
			word += "\\".repeat(slashes);
			if (index < line.length && !slashes) word += line[index++];
		}
	}
	if (word !== undefined) words.push(word);
	return words;
}

test("the scheduled task runs chopin through cmd with the service's state directory and PATH set", () => {
	let program = {
		executable: "C:\\Users\\O'Neil\\AppData\\Local\\chopin (x86)\\bin\\chopin.exe",
		directory: "C:\\Users\\O'Neil\\R&D(old)^1\\.chopin\\",
	};
	let path = "C:\\Tools;C:\\Program Files (x86)\\R&D\\bin";
	let action = taskAction(program, path, "C:\\Windows\\System32\\cmd.exe");
	expect(action.execute).toBe("C:\\Windows\\System32\\cmd.exe");
	let { line, unquoted } = cmdParse(action.argument);
	// cmd sees only `set`, the two `&&` and spaces outside quotes; everything else reaches chopin.
	expect(unquoted.replaceAll(/[^&|<>()]/g, "")).toBe("&&&&");
	let [home, set, run] = line.split(/ && (?=set "|")/);
	expect(home).toBe(`set "CHOPIN_HOME=${program.directory}"`);
	expect(set).toBe(`set "PATH=${path}"`);
	expect(argv(run!)).toEqual([program.executable, "connect", "--service"]);

	let script = scheduledTaskScript(action, "C:\\Users\\O'Neil", "chopin-O~0027Neil");
	let parts = script.split("; ");
	expect(parts).toContain("$ErrorActionPreference = 'Stop'");
	let made = parts.find(part => part.startsWith("$action = "))!;
	expect(made).toStartWith(
		"$action = New-ScheduledTaskAction -Execute 'C:\\Windows\\System32\\cmd.exe' -Argument (",
	);
	expect(made).toEndWith(" -WorkingDirectory 'C:\\Users\\O''Neil'");
	// PowerShell rebuilds the argument exactly: '' is one quote and [char]34 a double quote.
	let expression = made.slice(made.indexOf("-Argument (") + 11, made.lastIndexOf(") -Working"));
	expect(
		expression.split(" + [char]34 + ").map(piece => piece.slice(1, -1).replaceAll("''", "'"))
			.join('"'),
	).toBe(action.argument);
	expect(parts).toContain("$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user");
	expect(parts).toContain(
		"$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited",
	);
	expect(parts).toContain(
		"$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero)"
			+ " -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -StartWhenAvailable"
			+ " -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew",
	);
	expect(parts.at(-2)).toBe(
		"Register-ScheduledTask -TaskName 'chopin-O~0027Neil' -TaskPath '\\' -Description"
			+ " 'Chopin connector: runs the work Chopin places on this pool machine' -Action $action"
			+ " -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null",
	);
	expect(parts.at(-1)).toBe("Start-ScheduledTask -TaskName 'chopin-O~0027Neil' -TaskPath '\\'");
	// The script reaches powershell.exe as one command-line argument, so it holds no double quote.
	expect(script).not.toContain('"');
});

test("the service PATH puts the agent's directory first and drops directories a reboot removes", () => {
	let env = {
		XDG_RUNTIME_DIR: "/run/user/1000",
		PATH: [
			"/run/user/1000/fnm_multishells/4242_1700000000000/bin",
			"/home/ada/.local/bin",
			"",
			"/usr/bin",
			"/run/user/1000/other",
			"/tmp/fnm_multishells/9_9/bin",
			"/usr/bin/",
			"/bin",
		].join(":"),
	};
	expect(servicePath("linux", env, "/home/ada/.local/share/fnm/node-versions/v22/installation/bin"))
		.toBe(
			[
				"/home/ada/.local/share/fnm/node-versions/v22/installation/bin",
				"/home/ada/.local/bin",
				"/usr/bin",
				"/bin",
			].join(":"),
		);
	// /run/user/<uid> is dropped even when XDG_RUNTIME_DIR is unset, as under sudo or cron.
	expect(servicePath("linux", { PATH: "/run/user/501/x:/usr/bin" }, "/opt/agent/bin")).toBe(
		"/opt/agent/bin:/usr/bin",
	);
	expect(servicePath("linux", {}, "/opt/agent/bin")).toBe(
		"/opt/agent/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin",
	);
	// Windows compares entries without case or trailing separators and keeps its own `Path`.
	expect(
		servicePath(
			"win32",
			{
				Path:
					"C:\\Tools\\;c:\\tools;C:\\Users\\ada\\AppData\\Local\\fnm_multishells\\1_2;C:\\Git\\cmd",
			},
			"C:\\Tools",
		),
	).toBe("C:\\Tools;C:\\Git\\cmd");
	// The task sets it inside cmd's quotes: a quoted entry loses its quotes, and one with a % or
	// a control character, which cmd would expand or break on, is left out.
	expect(
		servicePath(
			"win32",
			{ Path: '"C:\\Program Files\\Tool";%USERPROFILE%\\bin;C:\\a\nb;C:\\Git\\cmd' },
			"C:\\Tools",
		),
	).toBe("C:\\Tools;C:\\Program Files\\Tool;C:\\Git\\cmd");
});
