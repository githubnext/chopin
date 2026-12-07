/**
 * A stand-in for GitHub in the git proxy's tests: `git http-backend` serves bare repositories over
 * smart HTTP, as GitHub does, behind an installation token it checks, and its GraphQL and REST APIs
 * serve repository lookups, branch protection/rules, Git commits/trees, compare, PATCH refs
 * (`force: false`), and DELETE refs directly against those bare repositories.
 */

import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type SeenRequest = { method: string; path: string; headers: Record<string, string> };

export type FakeGitHub = {
	/** Its origin, for both git and the API. */
	origin: string;
	/** Every request it was sent. */
	seen: SeenRequest[];
	/** The installation token it takes. */
	token: string;
	/** Answers the next requests with `status` and these headers instead, while set. */
	failWith?: { status: number; headers?: Record<string, string> } | undefined;
	/** Optional interceptor for any request (return a Response to short-circuit, undefined to proceed). */
	intercept?: (request: Request, url: URL) => Response | Promise<Response | undefined> | undefined;
	/** Classic branch protection flag per `${fullName}:${branch}`. */
	classicProtected: Set<string>;
	/** Active ruleset rules per `${fullName}:${branch}`. */
	branchRules: Map<string, Array<{ type: string }>>;
	/** Makes `owner/name` a bare repository with `commits` commits on `main`, the repository `id`. */
	repository(id: string, fullName: string, commits?: number, bytesPerCommit?: number): string;
	/** Adds `commits` commits to `branch` (default `main`) of `owner/name`. Returns new tip SHA. */
	push(fullName: string, commits: number, options?: {
		branch?: string;
		files?: Record<string, string>;
		fromRef?: string;
		targetRef?: string;
	}): string;
	/** Reads the commit SHA of `ref` in `owner/name`, or undefined if absent. */
	rev(fullName: string, ref: string): string | undefined;
	/** Lists every ref currently present in the bare repository. */
	refs(fullName: string): string[];
	/** Updates `ref` directly in the bare repo (simulating an external person's force-push). */
	setRef(fullName: string, ref: string, sha: string): void;
	stop(): void;
};

function run(command: string, args: string[], cwd: string, env: Record<string, string> = {}) {
	let result = Bun.spawnSync([command, ...args], {
		cwd,
		env: { ...process.env, ...env, GIT_CONFIG_NOSYSTEM: "1", HOME: cwd },
		stderr: "pipe",
	});
	if (result.exitCode !== 0) {
		throw new Error(`${command} ${args.join(" ")} failed: ${result.stderr.toString()}`);
	}
	return result.stdout.toString();
}

function tryRun(command: string, args: string[], cwd: string) {
	return Bun.spawnSync([command, ...args], {
		cwd,
		env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", HOME: cwd },
		stderr: "pipe",
	});
}

/** One CGI exchange with `git http-backend`, its answer streamed back. */
async function backend(
	root: string,
	request: Request,
	pathInfo: string,
	query: string,
): Promise<Response> {
	let child = spawn("git", ["http-backend"], {
		env: {
			PATH: process.env.PATH ?? "",
			GIT_PROJECT_ROOT: root,
			GIT_HTTP_EXPORT_ALL: "1",
			GIT_CONFIG_NOSYSTEM: "1",
			HOME: root,
			PATH_INFO: pathInfo,
			REQUEST_METHOD: request.method,
			QUERY_STRING: query,
			CONTENT_TYPE: request.headers.get("content-type") ?? "",
			...(request.headers.get("git-protocol")
				? { GIT_PROTOCOL: request.headers.get("git-protocol")! }
				: {}),
			...(request.headers.get("content-encoding")
				? { HTTP_CONTENT_ENCODING: request.headers.get("content-encoding")! }
				: {}),
			REMOTE_USER: "x-access-token",
			REMOTE_ADDR: "127.0.0.1",
		},
		stdio: ["pipe", "pipe", "ignore"],
	});
	if (request.body) {
		let reader = request.body.getReader();
		void (async () => {
			try {
				for (;;) {
					let { done, value } = await reader.read();
					if (done) break;
					if (!child.stdin.write(value)) {
						await new Promise(resolve => child.stdin.once("drain", resolve));
					}
				}
			} finally {
				child.stdin.end();
			}
		})();
	} else child.stdin.end();
	let reader = (Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>).getReader();
	let buffered = Buffer.alloc(0);
	let headerEnd = -1;
	while (headerEnd < 0) {
		let { done, value } = await reader.read();
		if (done || !value) break;
		buffered = Buffer.concat([buffered, Buffer.from(value)]);
		headerEnd = buffered.indexOf("\r\n\r\n");
	}
	if (headerEnd < 0) return new Response("backend gave no headers", { status: 500 });
	let headers = new Headers();
	let status = 200;
	for (let line of buffered.subarray(0, headerEnd).toString("latin1").split("\r\n")) {
		let colon = line.indexOf(":");
		let name = line.slice(0, colon).trim();
		let value = line.slice(colon + 1).trim();
		if (name.toLowerCase() === "status") status = Number(value.split(" ")[0]);
		else headers.append(name, value);
	}
	let rest = buffered.subarray(headerEnd + 4);
	let body = new ReadableStream<Uint8Array>({
		start(controller) {
			if (rest.length) controller.enqueue(new Uint8Array(rest));
		},
		async pull(controller) {
			let { done, value } = await reader.read();
			if (done) controller.close();
			else controller.enqueue(value);
		},
	});
	return new Response(body, { status, headers });
}

export function fakeGitHub(): FakeGitHub {
	let root = mkdtempSync(join(tmpdir(), "chopin-fake-github-"));
	let byId = new Map<string, string>();
	let classicProtected = new Set<string>();
	let branchRules = new Map<string, Array<{ type: string }>>();
	let fake: FakeGitHub;

	function barePath(fullName: string) {
		return join(root, `${fullName}.git`);
	}

	function revOf(fullName: string, ref: string): string | undefined {
		let res = tryRun("git", ["rev-parse", "--verify", "--quiet", ref], barePath(fullName));
		if (res.exitCode !== 0) return undefined;
		return res.stdout.toString().trim() || undefined;
	}

	async function handleRest(request: Request, url: URL): Promise<Response | undefined> {
		let m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(url.pathname);
		if (!m) return undefined;
		let fullName = m[1]!;
		let rest = m[2] ?? "";
		let bare = barePath(fullName);

		// GET /repos/{owner}/{repo}
		if (request.method === "GET" && rest === "") {
			return Response.json({ default_branch: "main", full_name: fullName });
		}
		// GET /repos/{owner}/{repo}/branches/{branch}
		let branchMatch = /^\/branches\/(.+)$/.exec(rest);
		if (request.method === "GET" && branchMatch) {
			let branch = decodeURIComponent(branchMatch[1]!);
			let sha = revOf(fullName, `refs/heads/${branch}`);
			if (!sha) return Response.json({ message: "Branch not found" }, { status: 404 });
			let key = `${fullName}:${branch}`;
			let classic = classicProtected.has(key);
			let rules = branchRules.get(key) ?? [];
			return Response.json({
				name: branch,
				commit: { sha },
				protected: classic || rules.length > 0,
				protection: { enabled: classic },
			});
		}
		// GET /repos/{owner}/{repo}/rules/branches/{branch}
		let rulesMatch = /^\/rules\/branches\/(.+)$/.exec(rest);
		if (request.method === "GET" && rulesMatch) {
			let branch = decodeURIComponent(rulesMatch[1]!);
			return Response.json(branchRules.get(`${fullName}:${branch}`) ?? []);
		}
		// GET /repos/{owner}/{repo}/git/commits/{sha}
		let commitMatch = /^\/git\/commits\/([0-9a-f]{40})$/.exec(rest);
		if (request.method === "GET" && commitMatch) {
			let sha = commitMatch[1]!;
			let type = tryRun("git", ["cat-file", "-t", sha], bare);
			if (type.exitCode !== 0 || type.stdout.toString().trim() !== "commit") {
				return Response.json({ message: "Not Found" }, { status: 404 });
			}
			let tree = run("git", ["rev-parse", `${sha}^{tree}`], bare).trim();
			return Response.json({ sha, tree: { sha: tree } });
		}
		// GET /repos/{owner}/{repo}/git/trees/{sha}
		let treeMatch = /^\/git\/trees\/([0-9a-f]{40})$/.exec(rest);
		if (request.method === "GET" && treeMatch) {
			let sha = treeMatch[1]!;
			let ls = tryRun("git", ["ls-tree", sha], bare);
			if (ls.exitCode !== 0) return Response.json({ message: "Not Found" }, { status: 404 });
			let tree = ls.stdout.toString().split("\n").filter(Boolean).map(line => {
				let [meta, path] = line.split("\t");
				let [mode, type, oid] = meta!.split(" ");
				return { path: path!, mode: mode!, type: type!, sha: oid! };
			});
			return Response.json({ sha, truncated: false, tree });
		}
		// GET /repos/{owner}/{repo}/compare/{base}...{head}
		let compareMatch = /^\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(rest);
		if (request.method === "GET" && compareMatch) {
			let base = compareMatch[1]!;
			let head = compareMatch[2]!;
			if (base === head) return Response.json({ status: "identical" });
			let baseIsAnc =
				tryRun("git", ["merge-base", "--is-ancestor", base, head], bare).exitCode === 0;
			if (baseIsAnc) return Response.json({ status: "ahead" });
			let headIsAnc =
				tryRun("git", ["merge-base", "--is-ancestor", head, base], bare).exitCode === 0;
			if (headIsAnc) return Response.json({ status: "behind" });
			return Response.json({ status: "diverged" });
		}
		// PATCH /repos/{owner}/{repo}/git/refs/{ref}
		let refMatch = /^\/git\/refs\/(.+)$/.exec(rest);
		if (request.method === "PATCH" && refMatch) {
			let ref = `refs/${refMatch[1]!.split("/").map(decodeURIComponent).join("/")}`;
			let body = (await request.json()) as { sha: string; force?: boolean };
			let current = revOf(fullName, ref);
			if (!current) return Response.json({ message: "Reference does not exist" }, { status: 422 });
			if (!body.force) {
				let isFf = current === body.sha
					|| tryRun("git", ["merge-base", "--is-ancestor", current, body.sha], bare).exitCode === 0;
				if (!isFf) {
					return Response.json({ message: "Update is not a fast forward" }, { status: 422 });
				}
			}
			run("git", ["update-ref", ref, body.sha], bare);
			return Response.json({ ref, object: { sha: body.sha } });
		}
		// DELETE /repos/{owner}/{repo}/git/refs/{ref}
		if (request.method === "DELETE" && refMatch) {
			let ref = `refs/${refMatch[1]!.split("/").map(decodeURIComponent).join("/")}`;
			if (!revOf(fullName, ref)) {
				return Response.json({ message: "Reference does not exist" }, { status: 422 });
			}
			run("git", ["update-ref", "-d", ref], bare);
			return new Response(null, { status: 204 });
		}
		return undefined;
	}

	let server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		idleTimeout: 255,
		async fetch(request) {
			let url = new URL(request.url);
			let headers: Record<string, string> = {};
			request.headers.forEach((value, name) => {
				headers[name] = value;
			});
			fake.seen.push({ method: request.method, path: url.pathname + url.search, headers });
			if (fake.intercept) {
				let custom = await fake.intercept(request, url);
				if (custom) return custom;
			}
			if (fake.failWith) {
				return new Response("failing on purpose", {
					status: fake.failWith.status,
					headers: fake.failWith.headers ?? {},
				});
			}
			if (url.pathname === "/graphql" && request.method === "POST") {
				if (headers.authorization !== `Bearer ${fake.token}`) {
					return new Response("bad credentials", { status: 401 });
				}
				let { variables } = await request.json() as { variables: { id: string } };
				let fullName = byId.get(variables.id);
				return Response.json({
					data: { node: fullName ? { id: variables.id, nameWithOwner: fullName } : null },
				});
			}
			if (url.pathname.startsWith("/repos/")) {
				if (headers.authorization !== `Bearer ${fake.token}`) {
					return new Response("bad credentials", { status: 401 });
				}
				let answered = await handleRest(request, url);
				if (answered) return answered;
			}
			let expected = `Basic ${Buffer.from(`x-access-token:${fake.token}`).toString("base64")}`;
			if (headers.authorization !== expected) {
				return new Response("bad credentials", {
					status: 401,
					headers: { "www-authenticate": 'Basic realm="GitHub"' },
				});
			}
			return await backend(root, request, url.pathname, url.search.replace(/^\?/, ""));
		},
	});
	fake = {
		origin: `http://127.0.0.1:${server.port}`,
		seen: [],
		token: "ghs_installation_token_for_tests",
		classicProtected,
		branchRules,
		repository(id, fullName, commits = 3, bytesPerCommit = 64) {
			byId.set(id, fullName);
			let bare = barePath(fullName);
			run("git", ["init", "-q", "-b", "main", "--bare", bare], root);
			run("git", ["config", "uploadpack.allowFilter", "true"], bare);
			run("git", ["config", "uploadpack.allowAnySHA1InWant", "true"], bare);
			run("git", ["config", "http.receivepack", "true"], bare);
			commit(bare, commits, bytesPerCommit, false);
			return bare;
		},
		push(fullName, commits, options = {}) {
			return commit(barePath(fullName), commits, 64, true, options);
		},
		rev(fullName, ref) {
			return revOf(fullName, ref);
		},
		refs(fullName) {
			return run("git", ["for-each-ref", "--format=%(refname)"], barePath(fullName))
				.split("\n")
				.filter(Boolean);
		},
		setRef(fullName, ref, sha) {
			run("git", ["update-ref", ref, sha], barePath(fullName));
		},
		stop() {
			void server.stop(true);
			rmSync(root, { recursive: true, force: true });
		},
	};
	/** Adds commits of random or specified files to `bare`. */
	function commit(
		bare: string,
		commits: number,
		bytesPerCommit: number,
		existing: boolean,
		options: {
			branch?: string;
			files?: Record<string, string>;
			fromRef?: string;
			targetRef?: string;
		} = {},
	): string {
		let work = mkdtempSync(join(tmpdir(), "chopin-fake-work-"));
		let branch = options.branch ?? "main";
		try {
			if (existing) {
				run("git", ["clone", "-q", bare, work], work);
				if (options.fromRef) {
					run("git", ["fetch", "-q", "origin", options.fromRef], work);
					run("git", ["checkout", "-q", "-B", branch, "FETCH_HEAD"], work);
				} else if (branch !== "main") {
					let has =
						tryRun("git", ["rev-parse", "--verify", `origin/${branch}`], work).exitCode === 0;
					run("git", ["checkout", "-q", "-B", branch, has ? `origin/${branch}` : "HEAD"], work);
				}
			} else {
				run("git", ["init", "-q", "-b", branch, work], work);
			}
			for (let n = 0; n < commits; n++) {
				if (options.files && n === commits - 1) {
					for (let [rel, content] of Object.entries(options.files)) {
						let target = join(work, rel);
						let dir = target.slice(0, target.lastIndexOf("/"));
						Bun.spawnSync(["mkdir", "-p", dir]);
						writeFileSync(target, content, "utf8");
					}
				} else {
					let name = `file-${Date.now()}-${Math.random().toString(16).slice(2)}-${n}.bin`;
					Bun.spawnSync(["sh", "-c", `head -c ${bytesPerCommit} /dev/urandom > ${name}`], {
						cwd: work,
					});
				}
				run("git", ["add", "."], work);
				run("git", [
					"-c",
					"user.name=t",
					"-c",
					"user.email=t@example.com",
					"-c",
					"commit.gpgsign=false",
					"commit",
					"-q",
					"-m",
					`commit ${n}`,
				], work);
			}
			let sha = run("git", ["rev-parse", "HEAD"], work).trim();
			let dest = options.targetRef ?? `refs/heads/${branch}`;
			run("git", ["push", "-q", bare, `HEAD:${dest}`], work);
			return sha;
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	}
	return fake;
}
