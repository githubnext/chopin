/**
 * A stand-in for GitHub in the git proxy's tests: `git http-backend` serves bare repositories over
 * smart HTTP, as GitHub does, behind an installation token it checks, and its GraphQL API names
 * them by node ID. Every request it gets is recorded with its headers.
 */

import { spawn } from "node:child_process";
import { Readable } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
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
	/** Makes `owner/name` a bare repository with `commits` commits on `main`, the repository `id`. */
	repository(id: string, fullName: string, commits?: number, bytesPerCommit?: number): string;
	/** Adds `commits` commits to `main` of `owner/name`. Call it with no request in flight. */
	push(fullName: string, commits: number): void;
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
	let fake: FakeGitHub;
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
		repository(id, fullName, commits = 3, bytesPerCommit = 64) {
			byId.set(id, fullName);
			let bare = join(root, `${fullName}.git`);
			run("git", ["init", "-q", "-b", "main", "--bare", bare], root);
			run("git", ["config", "uploadpack.allowFilter", "true"], bare);
			run("git", ["config", "uploadpack.allowAnySHA1InWant", "true"], bare);
			commit(bare, commits, bytesPerCommit, false);
			return bare;
		},
		push(fullName, commits) {
			commit(join(root, `${fullName}.git`), commits, 64, true);
		},
		stop() {
			void server.stop(true);
			rmSync(root, { recursive: true, force: true });
		},
	};
	/** Adds commits of random files to `main` of the bare repository `bare`. */
	function commit(bare: string, commits: number, bytesPerCommit: number, existing: boolean) {
		let work = mkdtempSync(join(tmpdir(), "chopin-fake-work-"));
		try {
			if (existing) run("git", ["clone", "-q", bare, work], work);
			else run("git", ["init", "-q", "-b", "main", work], work);
			for (let n = 0; n < commits; n++) {
				let name = `file-${Date.now()}-${n}.bin`;
				Bun.spawnSync(["sh", "-c", `head -c ${bytesPerCommit} /dev/urandom > ${name}`], {
					cwd: work,
				});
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
			run("git", ["push", "-q", bare, "HEAD:main"], work);
		} finally {
			rmSync(work, { recursive: true, force: true });
		}
	}
	return fake;
}
