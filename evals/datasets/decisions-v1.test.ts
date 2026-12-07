import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import manifest from "./decisions-v1/manifest.json";

let root = new URL("./decisions-v1/", import.meta.url);

// The leak check needs the collector's git-ignored raw cache, so CI runs the
// structural checks only.
function validate(script: string) {
	let run = Bun.spawnSync(["python3", "-I", fileURLToPath(new URL(script, root)), "--no-leaks"]);
	return { code: run.exitCode, output: run.stdout.toString() + run.stderr.toString() };
}

describe("decisions-v1 corpus", () => {
	test("passes its validator", () => {
		let result = validate("validate.py");
		expect(result.output).toContain(" 0 problems");
		expect(result.code).toBe(0);
	});

	test("passes the document-record validator", () => {
		let result = validate("documents/validate.py");
		expect(result.output).toContain(" 0 problems");
		expect(result.code).toBe(0);
	});

	test("cuts every case at its checkpoints the way v2 does", async () => {
		expect(manifest.cases.length).toBeGreaterThan(0);
		for (let entry of manifest.cases) {
			let bytes = await readFile(new URL(entry.file.path, root));
			expect(bytes.byteLength).toBe(entry.file.bytes);
			expect(createHash("sha256").update(bytes).digest("hex")).toBe(entry.file.sha256);
			let document = JSON.parse(new TextDecoder().decode(bytes));
			expect(document).toMatchObject({ schemaVersion: 2, origin: "adapted", id: entry.id });
			expect(document.cutoffs.map((cutoff: { id: string }) => cutoff.id)).toEqual(
				entry.checkpoints,
			);
			for (let cutoff of document.cutoffs) {
				let at = Date.parse(cutoff.at);
				let visible = document.events.filter(
					(event: { createdAt: string; visibleAt?: string }) =>
						Date.parse(event.visibleAt ?? event.createdAt) <= at,
				);
				expect(visible[0]?.kind).toBe("opening");
			}
		}
	});

	test("recognises only real peps.python.org and github.com hosts in corpus scripts", () => {
		let analysePath = fileURLToPath(new URL("analysis/analyse_corpus.py", root));
		let validatePath = fileURLToPath(new URL("validate.py", root));
		let script = `
import importlib.util, json, sys

def load(name, path):
	spec = importlib.util.spec_from_file_location(name, path)
	mod = importlib.util.module_from_spec(spec)
	spec.loader.exec_module(mod)
	return mod

analyse = load("analyse_corpus", sys.argv[1])
validate = load("decisions_validate", sys.argv[2])

pep_accept = [
	"https://peps.python.org/pep-0572/",
	"https://PEPS.PYTHON.ORG/pep-8001/",
	"http://peps.python.org/pep-0008/",
]
pep_reject = [
	"https://evil.example/peps.python.org/pep-0572/",
	"https://peps.python.org.evil.example/pep-0572/",
	"https://evil.example/?next=peps.python.org",
	"https://peps.python.org@evil.example/pep-0572/",
	"https://peps.python.org:8443/pep-0572/",
	"https://peps.python.org:badport/pep-0572/",
	"ftp://peps.python.org/pep-0572/",
	"https://[invalid",
	None,
]
for url in pep_accept:
	assert analyse.is_pep_url(url), f"expected PEP url: {url}"
for url in pep_reject:
	assert not analyse.is_pep_url(url), f"unexpected PEP url: {url}"

assert analyse.is_formal_document({"repo": "other/repo", "sources": [{"url": "https://peps.python.org/pep-0572/"}]})
assert not analyse.is_formal_document({"repo": "other/repo", "sources": [{"url": "https://evil.example/peps.python.org/pep-0572/"}]})
assert analyse.is_formal_document({"repo": "python/peps", "sources": [{"url": "https://github.com/python/peps"}]})

gh_accept = [
	("https://github.com/org/repo/issues/42", "org__repo__issue__42"),
	("https://github.com/vercel/next.js/pull/7/", "vercel__next.js__pr__7"),
	("https://github.com/org/repo/discussions/9#discussioncomment-1", "org__repo__discussion__9"),
	("https://GITHUB.COM/org/repo/issues/1?tab=1", "org__repo__issue__1"),
]
gh_reject = [
	"https://evil.example/github.com/org/repo/issues/42",
	"https://github.com.evil.example/org/repo/issues/42",
	"https://github.com@evil.example/org/repo/issues/42",
	"http://github.com/org/repo/issues/42",
	"https://github.com:8443/org/repo/issues/42",
	"https://github.com:badport/org/repo/issues/42",
	"https://github.com/../repo/issues/42",
	"https://github.com/org/../issues/42",
	"https://github.com/./repo/issues/42",
	"https://github.com/org/./issues/42",
	"https://github.com/org\\\\evil/repo/issues/42",
	"https://github.com/org/repo\\\\evil/issues/42",
	"https://github.com/org%5Cevil/repo/issues/42",
	"https://github.com/C:/repo/issues/42",
	"https://github.com/org/repo:stream/issues/42",
	"https://github.com/org*/repo/issues/42",
	"https://github.com/org/repo./issues/42",
	"https://github.com/org./repo/issues/42",
	"https://github.com/CON.foo/repo/issues/42",
	"https://github.com/aux.x/repo/issues/42",
	"https://github.com/com1.a/repo/issues/42",
	"https://github.com/lpt9.b/repo/issues/42",
	"https://github.com/org.name/repo/issues/42",
	"https://github.com/org/repo/issues/٤٢",
	"https://github.com/org/repo/issues/42extra",
	"https://github.com/org/repo/issues/42/files",
	"https://[invalid",
	None,
]
for url, expected in gh_accept:
	assert validate.is_github_url(url), f"expected GitHub url: {url}"
	assert validate.cache_key(url) == expected, f"wrong key for {url}: {validate.cache_key(url)}"
for url in gh_reject:
	assert validate.cache_key(url) is None, f"expected None cache_key for {url}"
assert validate.is_windows_reserved_name("CON.foo__repo__issue__42.json")
assert validate.is_windows_reserved_name("lpt9.b__repo__issue__42.json")
assert not validate.is_windows_reserved_name("con__repo__issue__42.json")
assert not validate.is_windows_reserved_name("vercel__next.js__pr__7.json")

case = {"source": {"url": "https://github.com/org/repo/issues/1", "related": []}}
records = [{"sources": [
	{"url": "https://github.com/org/repo/pull/2"},
	{"url": "https://evil.example/github.com/org/repo/pull/3"},
	{"url": "https://github.com.evil.example/org/repo/pull/4"},
]}]
assert validate.source_github_urls(case, records) == [
	"https://github.com/org/repo/issues/1",
	"https://github.com/org/repo/pull/2",
]
print("OK")
`;
		let run = Bun.spawnSync(["python3", "-I", "-c", script, analysePath, validatePath]);
		expect(run.stderr.toString()).toBe("");
		expect(run.stdout.toString().trim()).toBe("OK");
		expect(run.exitCode).toBe(0);
	});
});
