import { afterAll, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * network-fence.sh, the guest network device and firewall of convert-guest.sh, run in Bash against shims for iptables,
 * ip6tables, ip and sysctl that keep the rules, devices, addresses and settings in files, and that fail a command on
 * request, and a shim for awk that fails on request.
 */
let scratch = await mkdtemp(join(tmpdir(), "chopin-fence-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

let module = join(import.meta.dir, "network-fence.sh");
let realAwk = Bun.which("awk");
let machines = 0;

// A rule listing shows a single address as ADDRESS/32, as iptables does.
let iptables = `
family=$(basename "$0"); rules="$STATE/$family"; mkdir -p "$rules"
[[ "$1" == -w ]] && shift
table=filter; if [[ "$1" == -t ]]; then table=$2; shift 2; fi
op=$1 chain=$2; shift 2; rule="$chain $*"; file="$rules/$table"; touch "$file"
[[ ! -e "$STATE/fail-$family$op" ]] || { echo "$family: Resource temporarily unavailable." >&2; exit 4; }
case $op in
  -I) { echo "$rule"; cat "$file"; } > "$file.new"; mv "$file.new" "$file" ;;
  -D) n=$(grep -nxF -- "$rule" "$file" | head -1 | cut -d: -f1)
      [[ -n "$n" ]] || { echo "$family: Bad rule (does a matching rule exist in that chain?)." >&2; exit 1; }
      sed -i "\${n}d" "$file" ;;
  -C) grep -qxF -- "$rule" "$file" ;;
  -S) echo "-P $chain ACCEPT"
      grep "^$chain " "$file" | sed -e "s/^$chain /-A $chain /" -e 's| -s \\([0-9.]*\\) | -s \\1/32 |' ;;
esac`;
let ip = `
links="$STATE/links"; mkdir -p "$links"
case "$*" in
  "tuntap add "*) touch "$links/$3"; [[ "$5 $6" != "tap user" ]] || echo "$7" > "$links/$3.owner" ;;
  "link set "*" up") [[ -e "$links/$3" ]] ;;
  "link delete "*)
    [[ ! -e "$STATE/fail-link-delete" ]] || { echo "RTNETLINK answers: Operation not permitted" >&2; exit 2; }
    [[ -e "$links/$3" ]] || { echo "Cannot find device \\"$3\\"" >&2; exit 1; }
    rm -f "$links/$3" "$links/$3.address" "$links/$3.owner" ;;
  "-o link show")
    [[ ! -e "$STATE/fail-link-show" ]] || { echo "Cannot send dump request: Operation not permitted" >&2; exit 2; }
    echo "1: lo: <LOOPBACK,UP,LOWER_UP> mtu 65536"
    for link in "$links"/*; do [[ "$link" == *.address || "$link" == *.owner || ! -e "$link" ]] || echo "7: \${link##*/}: <BROADCAST> mtu 1500"; done ;;
  "addr add "*) echo "$3" > "$links/$5.address" ;;
  "addr flush dev "*) [[ ! -e "$STATE/fail-addr-flush" ]] || exit 2; rm -f "$links/$4.address" ;;
  "-o -4 addr show dev "*)
    [[ -e "$links/$6" ]] || exit 1
    [[ ! -e "$links/$6.address" ]] || echo "7: $6    inet $(cat "$links/$6.address") scope global $6" ;;
  *) echo "ip shim: unexpected ip $*" >&2; exit 99 ;;
esac`;
let sysctl = `
settings="$STATE/sysctl"; mkdir -p "$settings"
case "$1" in
  -n) cat "$settings/$2" ;;
  -qw) [[ ! -e "$STATE/fail-sysctl" ]] || exit 255; echo "\${2#*=}" > "$settings/\${2%%=*}" ;;
esac`;

// pgrep -u: none of the user's processes (exit 1) unless $STATE/pgrep says another exit status.
let pgrep = `exit "$(cat "$STATE/pgrep" 2>/dev/null || echo 1)"`;
let awk = `
[[ ! -e "$STATE/fail-awk" ]] || { echo "awk: out of memory" >&2; exit 2; }
exec "${realAwk}" "$@"`;

/** A machine with IPv6 whose forwarding is `forwarding`, and a function that runs Bash steps with the module loaded. */
async function machine(forwarding = "0") {
	let dir = join(scratch, `machine-${machines++}`);
	let shims = join(dir, "shims");
	let state = join(dir, "state");
	await mkdir(shims, { recursive: true });
	await mkdir(join(state, "sysctl"), { recursive: true });
	await writeFile(join(state, "sysctl", "net.ipv4.ip_forward"), `${forwarding}\n`);
	let shimmed = { iptables, ip6tables: iptables, ip, sysctl, awk, pgrep };
	for (let [name, body] of Object.entries(shimmed)) {
		await writeFile(join(shims, name), `#!/usr/bin/env bash\n${body}\n`);
		await chmod(join(shims, name), 0o755);
	}
	let run = (steps: string) => {
		let result = Bun.spawnSync({
			cmd: [
				"bash",
				"-c",
				`set -euo pipefail
source "${module}"
tap=cg7 egress=eth0 host_ip=192.168.249.1 guest_ip=192.168.249.2 kms_addresses=(20.118.99.224 40.83.235.53) ipv6=1 vmm_uid=999 run_tag=chopin-convert-guest-7
${steps}`,
			],
			env: { ...process.env, PATH: `${shims}:${process.env.PATH}`, STATE: state },
		});
		return {
			code: result.exitCode,
			stdout: result.stdout.toString(),
			stderr: result.stderr.toString(),
		};
	};
	let read = (file: string) => readFile(join(state, file), "utf8").catch(() => "");
	let fail = (what: string) => writeFile(join(state, `fail-${what}`), "");
	return { run, read, fail };
}

let deny = "FORWARD -i cg7 -j DROP\nINPUT -i cg7 -j DROP\n";

describe.skipIf(process.platform === "win32")("network-fence.sh", () => {
	test("an activation that goes well leaves no device, rule, address or forwarding change behind", async () => {
		let host = await machine("1");
		let result = host.run(
			`fence_up; fence_holds; grant_open; grant_close; fence_holds; fence_down; echo "done"`,
		);
		expect(result).toMatchObject({ code: 0, stdout: "done\n" });
		expect(await host.read("iptables/filter")).toBe("");
		expect(await host.read("iptables/nat")).toBe("");
		expect(await host.read("ip6tables/filter")).toBe("");
		expect(await host.read("sysctl/net.ipv4.ip_forward")).toBe("1\n");
		expect(host.run(`ip -o link show`).stdout).not.toContain("cg7");
	});

	test("the grant is on top of the fence while it is open", async () => {
		let host = await machine();
		host.run(`fence_up; grant_open`);
		expect(await host.read("iptables/filter")).toBe(
			"FORWARD -i cg7 -o eth0 -s 192.168.249.2 -d 20.118.99.224,40.83.235.53 -p tcp --dport 1688 -j ACCEPT\n"
				+ "FORWARD -i eth0 -o cg7 -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT\n" + deny,
		);
		expect(await host.read("iptables/nat")).toBe(
			"POSTROUTING -o eth0 -s 192.168.249.2 -p tcp --dport 1688 -j MASQUERADE\n",
		);
		expect(await host.read("sysctl/net.ipv4.ip_forward")).toBe("1\n");
	});

	test("a grant rule that can't be deleted fails the withdrawal, and the device's rules all stay", async () => {
		let host = await machine();
		let result = host.run(`fence_up; grant_open; touch "$STATE/fail-iptables-D"
grant_close && echo "withdrawn" || echo "not withdrawn"
fence_down && echo "fence down" || echo "fence kept"`);
		expect(result.stdout).toBe("not withdrawn\nfence kept\n");
		expect(result.stderr).toContain(
			"the activation's firewall rules are still in place: -A FORWARD -i cg7 -o eth0 -s 192.168.249.2/32",
		);
		expect(result.stderr).toContain(
			"the activation's grant couldn't be shown withdrawn, so cg7's firewall rules stay",
		);
		expect(await host.read("iptables/filter")).toEndWith(deny);
		expect(await host.read("iptables/filter")).toContain("--dport 1688 -j ACCEPT");
		expect(await host.read("ip6tables/filter")).toBe(deny);
	});

	for (
		let [what, broken, message] of [
			["a rule listing that fails", "iptables-S", "couldn't list the FORWARD rules"],
			["a rule listing that can't be read", "awk", "couldn't read the FORWARD rules"],
			[
				"an address that can't be removed",
				"addr-flush",
				"cg7 still has an address: 7: cg7    inet 192.168.249.1/30",
			],
			["forwarding that can't be set back", "sysctl", "couldn't set net.ipv4.ip_forward back to 0"],
		]
	) {
		test(`${what} counts as the grant still there`, async () => {
			let host = await machine();
			let result = host.run(`fence_up; grant_open; touch "$STATE/fail-${broken}"
grant_close && echo "withdrawn" || echo "not withdrawn"`);
			expect(result.stdout).toBe("not withdrawn\n");
			expect(result.stderr).toContain(message);
		});
	}

	test("a device that can't be deleted or listed keeps its rules", async () => {
		let host = await machine();
		let result = host.run(`fence_up; touch "$STATE/fail-link-delete" "$STATE/fail-link-show"
fence_down && echo "fence down" || echo "fence kept"`);
		expect(result.stdout).toBe("fence kept\n");
		expect(result.stderr).toContain(
			"network device cg7 may still be there, so its firewall rules stay",
		);
		expect(await host.read("iptables/filter")).toBe(deny);
		expect(await host.read("ip6tables/filter")).toBe(deny);
	});

	test("a device that can't be deleted but a listing shows keeps its rules", async () => {
		let host = await machine();
		let result = host.run(`fence_up; touch "$STATE/fail-link-delete"
fence_down && echo "fence down" || echo "fence kept"`);
		expect(result.stdout).toBe("fence kept\n");
		expect(await host.read("iptables/filter")).toBe(deny);
	});

	test("a device listing that can't be read keeps the device's rules", async () => {
		let host = await machine();
		let result = host.run(
			`fence_up; rm "$STATE/links/cg7"; touch "$STATE/fail-link-delete" "$STATE/fail-awk"
fence_down && echo "fence down" || echo "fence kept"`,
		);
		expect(result.stdout).toBe("fence kept\n");
		expect(await host.read("iptables/filter")).toBe(deny);
		expect(await host.read("ip6tables/filter")).toBe(deny);
	});

	test("a device a listing shows gone loses its rules even when deleting it fails", async () => {
		let host = await machine();
		let result = host.run(`fence_up; rm "$STATE/links/cg7"; touch "$STATE/fail-link-delete"
fence_down && echo "fence down" || echo "fence kept"`);
		expect(result.stdout).toBe("fence down\n");
		expect(await host.read("iptables/filter")).toBe("");
		expect(await host.read("ip6tables/filter")).toBe("");
	});

	test("the device is made for the VMMs' user, so they open it with no capability", async () => {
		let host = await machine();
		host.run(`fence_up`);
		expect(await host.read("links/cg7.owner")).toBe("999\n");
	});

	test("the VMMs' user is kept off the network, in IPv4 and IPv6, until a listing shows none of its processes", async () => {
		let host = await machine();
		let rule =
			"OUTPUT -m owner --uid-owner 999 -m comment --comment chopin-convert-guest-7 -j DROP\n";
		host.run(`owner_fence_up`);
		expect(await host.read("iptables/filter")).toBe(rule);
		expect(await host.read("ip6tables/filter")).toBe(rule);
		for (let [status, what] of [["0", "running"], ["2", "a listing that fails"]]) {
			let result = host.run(`owner_fenced=1; echo ${status} > "$STATE/pgrep"
owner_fence_down && echo "fence down" || echo "fence kept"`);
			expect(result.stdout, what).toBe("fence kept\n");
			expect(result.stderr).toContain(
				"processes of user 999 may still be running, so the rule that keeps them off the network stays",
			);
			expect(await host.read("iptables/filter")).toBe(rule);
		}
		let result = host.run(`owner_fenced=1; rm "$STATE/pgrep"
owner_fence_down && echo "fence down" || echo "fence kept"`);
		expect(result.stdout).toBe("fence down\n");
		expect(await host.read("iptables/filter")).toBe("");
		expect(await host.read("ip6tables/filter")).toBe("");
	});

	test("a conversion removes its own rule for the VMMs' user, and leaves another conversion's or the machine's own", async () => {
		let host = await machine();
		let others =
			"OUTPUT -m owner --uid-owner 999 -m comment --comment chopin-convert-guest-8 -j DROP\n"
			+ "OUTPUT -m owner --uid-owner 999 -j DROP\n";
		let result = host.run(`iptables -w -I OUTPUT -m owner --uid-owner 999 -j DROP
iptables -w -I OUTPUT -m owner --uid-owner 999 -m comment --comment chopin-convert-guest-8 -j DROP
owner_fence_up; owner_fence_down && echo "fence down"`);
		expect(result.stdout).toBe("fence down\n");
		expect(await host.read("iptables/filter")).toBe(others);
	});

	test("a second conversion on the machine is refused while the first holds the lock, and runs once it has ended", async () => {
		let host = await machine();
		let lock = join(await mkdtemp(join(scratch, "lock-")), "convert.lock");
		let first = Bun.spawn([
			"bash",
			"-c",
			`source "${module}"; convert_lock "${lock}" && echo held && exec sleep 30`,
		], { stdout: "pipe" });
		let reader = first.stdout.getReader();
		expect(new TextDecoder().decode((await reader.read()).value)).toBe("held\n");
		let second = host.run(`convert_lock "${lock}" && echo "second held" || echo "second refused"`);
		expect(second.stdout).toBe("second refused\n");
		expect(second.stderr).toContain(
			`another conversion is running on this machine (it holds ${lock}). Run one at a time.`,
		);
		first.kill();
		await first.exited;
		expect(host.run(`convert_lock "${lock}" && echo "second held"`).stdout).toBe("second held\n");
	});

	test("the lock file is root's alone, so no other account can open it to hold the lock", async () => {
		let host = await machine();
		let folder = await mkdtemp(join(scratch, "lock-"));
		let made = join(folder, "made.lock");
		let left = join(folder, "left.lock");
		await writeFile(left, "");
		await chmod(left, 0o644);
		expect(host.run(`umask 022; convert_lock "${made}" && umask`).stdout).toBe("0022\n");
		expect((await stat(made)).mode & 0o777).toBe(0o600);
		expect(host.run(`convert_lock "${left}" && echo held`).stdout).toBe("held\n");
		expect((await stat(left)).mode & 0o777).toBe(0o600);
	});

	test("the VMMs' user's rule counts as still there when it can't be deleted or listed", async () => {
		let host = await machine();
		for (let broken of ["iptables-D", "iptables-S"]) {
			let result = host.run(`owner_fence_up; touch "$STATE/fail-${broken}"
owner_fence_down && echo "fence down" || echo "fence kept"; rm "$STATE/fail-${broken}"`);
			expect(result.stdout, broken).toBe("fence kept\n");
		}
	});

	test("a missing deny rule is reported before the guest boots with no network", async () => {
		let host = await machine();
		let result = host.run(`fence_up; ip6tables -w -D FORWARD -i cg7 -j DROP
fence_holds && echo "fenced" || echo "not fenced"`);
		expect(result.stdout).toBe("not fenced\n");
		expect(result.stderr).toContain(
			"the IPv6 firewall rule 'FORWARD -i cg7 -j DROP' isn't in place.",
		);
	});
});
