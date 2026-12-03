/**
 * Fails the turn (rather than falling back to a placeholder reply) if either
 * scripted tool is missing from `turn.tools`, so a broken host tool wiring
 * shows up as a failed turn instead of a quietly hollow one.
 */
import type {
	HarnessV1,
	HarnessV1PromptControl,
	HarnessV1PromptTurnOptions,
	HarnessV1Session,
	HarnessV1StartOptions,
} from "../../apps/server/src/harness/harness-v1";
import { ProviderFailure } from "../../apps/server/src/harness/turn-errors";
import { HEADING_TOOL_NAMES } from "../../apps/server/src/harness/tool-names";
import { sessionContextOf } from "../../apps/server/src/chat/session-context";
import { nameDocument } from "./fake-heading";
import { READER_REPLY, TEXT_BLOCKS } from "./fixtures";
import type { scopeSnapshot } from "../../apps/server/src/questions/decision-followup";

type FakeHarnessSettings = {
	credentials: (id: string) => string | undefined;
	limits: (id: string) => { maxAiCredits: number } | undefined;
	auth?: string;
};

const SCRIPTED_TOOLS = ["read_plan", "list_pull_requests"] as const;
const SLOW_PROMPT = "SLOW-LIVE";
/** Works as `SLOW-LIVE` does, then fails as the model does before its reply is out. */
const SLOW_FAIL_PROMPT = "SLOW-FAIL";
/** A comment turn's prompt names its thread; this finds it. */
const COMMENT_THREAD = /using thread ([0-9A-HJKMNP-TV-Z]{26})/;
/** A comment saying this is answered only in Chat, so the server's backstop posts it. */
const BACKSTOP_PROMPT = "COMMENT-BACKSTOP";
/** Makes the fake Planner ask three decisions, appended without linked prose. */
const ASK_PROMPT = "ASK-DECISIONS";
/** With the ask, writes up and links the answered decisions before the turn ends. */
const WRITE_PROMPT = "THEN-WRITE";
const ASKED = [
	{ header: "Storage", question: "Where should room state live?" },
	{ header: "Scope", question: "What belongs in the first cut?" },
	{ header: "Rollout", question: "How should we deploy?" },
];
/** A member message asking the root's Planner to edit the child the member has open. */
const CHILD_PROMPT = "CHILD-EDIT";
const CHILD_TOOLS = ["list_children", "read_child", "edit_child"] as const;
/** The focus line `focusContext()` writes ahead of the member's words. */
const CHILD_FOCUS = /child id ([0-9a-f-]{36})/;
const STEP_MS = 2_500;
/** Proposes an investigation after the block that mentions this phrase. */
const INVESTIGATE_PROMPT = "INVESTIGATE-ANCHOR";
const INVESTIGATE_TARGET = "Cold start";
const CAPTURE_PROMPT = "ANCHORED-DECISIONS";
const IMAGES_PROMPT = "GENERATE-IMAGES";
const GENERATED = [
	{ file: "the-cap.webp", mimeType: "image/webp", alt: "The cap is a balance of 100." },
	{
		file: "option-write-back.png",
		mimeType: "image/png",
		alt: "Write-back: write, cache, then database later",
	},
	{
		file: "option-write-through.png",
		mimeType: "image/png",
		alt: "Write-through: write, cache, database",
	},
];
const PROVISIONAL = "The first version remains provisional.";
/**
 * A member message naming one way a reply ends without finishing: the model's own error, a
 * timeout, a tool the turn was not given, or a tool it was refused, or (`FAIL-WAIT-<seconds>`) a
 * wait its model's provider asked for that ends that many seconds later, failed as the Atomic
 * adapter fails it.
 * `FAIL-ONCE` fails as the model does the first time that exact message is asked and answers it
 * ordinarily after, so a Retry that re-sends the same turn can be seen to work.
 */
const FAIL_PROMPT = /FAIL-(MODEL|TIMEOUT|TOOL|REFUSED|WAIT-(\d+))/;
const FAIL_ONCE_PROMPT = "FAIL-ONCE";
/**
 * `RETRY-CONTEXT-<n> <marker>` fails its first `n` turns as the model's provider does, each after a
 * partial reply and with its own HTTP status (503, then 504), and then answers with what that turn
 * was given: how many times its marker is in the instructions and the prompt together, and whether
 * the failed attempts' partial reply or error are, so a Retry can be seen to give the model the
 * message once and nothing of a failed attempt.
 */
const RETRY_CONTEXT_PROMPT = /RETRY-CONTEXT-(\d) (\S+)/;
const RETRY_PARTIAL = "Partial draft before the failure.";
const RETRY_ERROR = "503 Service Unavailable";
const retryAttempts = new Map<string, number>();
/**
 * Reads the plan before each of `TEXT_BLOCKS`' blocks and writes it, then reads it once more and
 * thinks, as a turn between its steps does, until it is stopped.
 */
const BLOCKS_PROMPT = /TEXT-BLOCKS-(ONE|MANY)/;
const THREAD_ECHO_PROMPT = "THREAD-ECHO";
const USAGE_REPORT_PROMPT = "USAGE-REPORT";
const USAGE_WARN_PROMPT = "USAGE-WARN";
const COMPACT_TURN_PROMPT = "COMPACT-TURN";
const failedOnce = new Set<string>();

function checked<T>(name: string, result: { output: unknown; isError?: boolean }): T {
	if (result.isError || String(result.output).startsWith("Error")) {
		throw new Error(`${name} failed: ${String(result.output)}`);
	}
	return JSON.parse(String(result.output)) as T;
}

function promptText(prompt: HarnessV1PromptTurnOptions["prompt"]): string {
	if (typeof prompt === "string") return prompt;
	if (typeof prompt.content === "string") return prompt.content;
	return prompt.content.map(part => part.type === "text" ? part.text : "").join("");
}

const CONTEXT_MARKER = "Durable conversation context follows:\n";

function unsupported(capability: string): () => Promise<never> {
	return async () => {
		throw new Error(`e2e-fake harness does not support ${capability}.`);
	};
}

/** Chunked so a real turn always has at least one `text-delta` broadcast after the
 * message-creating first chunk (`translate()` in `chat/service.ts` folds the
 * first `text-delta` into the message it creates, and only broadcasts `chat:delta`
 * for chunks after that). */
function deriveReply(results: Map<string, { output: unknown; isError?: boolean }>): string[] {
	let plan = results.get("read_plan")!;
	if (plan.isError) throw new Error(`read_plan failed: ${String(plan.output)}`);
	let parsedPlan = JSON.parse(String(plan.output)) as { source?: string };
	let firstLine = parsedPlan.source?.split("\n").find(line => line.trim().length > 0);
	if (!firstLine) throw new Error("read_plan returned no source");
	let planHeading = firstLine.replace(/^#+\s*/, "").trim();

	let pulls = results.get("list_pull_requests")!;
	if (pulls.isError) throw new Error(`list_pull_requests failed: ${String(pulls.output)}`);
	let content = (pulls.output as { content?: { type: string; text?: string }[] }).content;
	let text = content?.find(part => part.type === "text")?.text;
	let parsedPulls = text ? JSON.parse(text) as { title?: string }[] : [];
	if (!parsedPulls[0]?.title) throw new Error("list_pull_requests returned no titles");

	return ["Plan: ", `${planHeading}.`, " Latest pull request: ", `${parsedPulls[0].title}.`];
}

export function createFakeHarness(
	_settings: FakeHarnessSettings,
): HarnessV1 & { shutdown(): Promise<void> } {
	return {
		specificationVersion: "harness-v1",
		harnessId: "e2e-fake",
		builtinTools: {},
		supportsBuiltinToolFiltering: true,

		async doStart(startOptions: HarnessV1StartOptions): Promise<HarnessV1Session> {
			return {
				sessionId: startOptions.sessionId,
				isResume: false,

				async doPromptTurn(turn: HarnessV1PromptTurnOptions): Promise<HarnessV1PromptControl> {
					let available = new Set(turn.tools.map(spec => spec.name));
					let { context: told, turn: prompt } = sessionContextOf(promptText(turn.prompt));
					// What the room said: before the prompt of a fresh session, or in a command's instructions.
					let context = told || turn.instructions || "";
					// Automatic turns carry the latest human message in the session bootstrap.
					let requested = prompt.includes("Respond to the current source message")
						? context.split("\n").findLast(line => line.startsWith("@")) ?? prompt
						: prompt;
					let heading = prompt.startsWith("[Background job: heading]\n");
					let followup = prompt.startsWith("[Background job: decision-followup]\n");
					let reader = turn.instructions?.includes("You have no tools") === true;
					if (reader && available.size) {
						throw new Error("e2e-fake reader turn received tools");
					}
					if (heading && available.size !== HEADING_TOOL_NAMES.length) {
						throw new Error("e2e-fake heading job received tools outside its scope");
					}
					for (
						let toolName of reader
							? []
							: heading
							? HEADING_TOOL_NAMES
							: followup
							? ["read_decision_scope", "write_decision_scope"]
							: SCRIPTED_TOOLS
					) {
						if (!available.has(toolName)) {
							throw new Error(`e2e-fake harness expected host tool ${toolName}`);
						}
					}
					if (available.has("search_code")) {
						throw new Error("e2e-fake harness received a tool outside the GitHub allowlist");
					}

					let pending = new Map<string, {
						toolName: string;
						resolve: (result: { output: unknown; isError?: boolean }) => void;
					}>();
					let results = new Map<string, { output: unknown; isError?: boolean }>();
					let settled = Promise.withResolvers<void>();
					let onAbort = () => {
						for (let [toolCallId, entry] of pending) {
							entry.resolve({ output: "The turn was aborted.", isError: true });
							pending.delete(toolCallId);
						}
						settled.resolve();
					};
					turn.abortSignal?.addEventListener("abort", onAbort, { once: true });

					let callTool = (
						toolName: string,
						toolCallId: string = crypto.randomUUID(),
						input: Record<string, unknown> = {},
					): Promise<{ output: unknown; isError?: boolean }> => {
						let outcome = Promise.withResolvers<{ output: unknown; isError?: boolean }>();
						pending.set(toolCallId, { toolName, resolve: outcome.resolve });
						turn.emit({ type: "tool-call", toolCallId, toolName, input: JSON.stringify(input) });
						return outcome.promise;
					};

					let usage = {
						inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
						outputTokens: { total: 0, text: 0, reasoning: 0 },
					};
					let pause = () => new Promise<void>(resolve => setTimeout(resolve, STEP_MS));

					let thread = COMMENT_THREAD.exec(prompt)?.[1];
					let focused = CHILD_FOCUS.exec(prompt)?.[1];
					let finish = () => {
						turn.emit({
							type: "finish-step",
							finishReason: { unified: "stop", raw: undefined },
							usage,
						});
						turn.emit({
							type: "finish",
							finishReason: { unified: "stop", raw: undefined },
							totalUsage: usage,
						});
					};

					// Writes a paragraph per answered decision and links each, as a real Planner
					// does after its ask returns. Paused first, so the wait is observable.
					let writeUp = async () => {
						await pause();
						let read = await callTool("read_plan");
						let current = (JSON.parse(String(read.output)) as { revision: number }).revision;
						let edited = await callTool("edit_plan", undefined, {
							revision: current,
							operations: [{
								op: "insert",
								index: 1,
								source: ASKED.map(item => `${item.header}: we chose the first option.`)
									.join("\n\n"),
							}],
						});
						let result = JSON.parse(String(edited.output)) as {
							revision: number;
							blocks: Array<{ index: number; type: string; digest: string }>;
							anchors_pending: Array<{ widget: string; question: string }>;
						};
						let paragraphs = result.blocks.filter(block => block.type === "paragraph");
						let anchored = await callTool("anchor_plan", undefined, {
							revision: result.revision,
							anchors: result.anchors_pending.map((item, index) => ({
								widget: item.widget,
								question: item.question,
								blocks: [{ index: paragraphs[index]!.index, digest: paragraphs[index]!.digest }],
							})),
						});
						if (anchored.isError || !(JSON.parse(String(anchored.output)) as { ok: boolean }).ok) {
							throw new Error(`anchor_plan failed: ${String(anchored.output)}`);
						}
					};

					if (reader) {
						void (async () => {
							try {
								await pause();
								if (turn.abortSignal?.aborted) return;
								let id = crypto.randomUUID();
								turn.emit({ type: "text-start", id });
								turn.emit({ type: "text-delta", id, delta: READER_REPLY });
								turn.emit({ type: "text-end", id });
								finish();
								settled.resolve();
							} catch (error) {
								turn.emit({ type: "error", error });
								settled.reject(error);
							} finally {
								turn.abortSignal?.removeEventListener("abort", onAbort);
							}
						})();
					} else if (heading) {
						void (async () => {
							try {
								await nameDocument(prompt, callTool);
								finish();
								settled.resolve();
							} catch (err) {
								turn.emit({ type: "error", error: err });
								settled.reject(err);
							} finally {
								turn.abortSignal?.removeEventListener("abort", onAbort);
							}
						})();
					} else if (followup) {
						void (async () => {
							try {
								if (available.has("edit_plan")) {
									throw new Error("follow-up received ordinary writing tools");
								}
								let snapshot = checked<Omit<ReturnType<typeof scopeSnapshot>, "indices">>(
									"read_decision_scope",
									await callTool("read_decision_scope"),
								);
								let saved = snapshot.decisions.filter(decision => decision.status === "answered")
									.sort((a, b) => a.questions[0]!.header.localeCompare(b.questions[0]!.header));
								let source = saved.flatMap(decision =>
									decision.questions.map(question => {
										let answer = decision.answers?.[question.id];
										if (!answer) throw new Error("saved scope omitted an authoritative answer");
										return `${question.header}: ${answer.replace(/[.!?]\s*$/u, "")}.`;
									})
								).join(" ");
								checked(
									"write_decision_scope",
									await callTool("write_decision_scope", undefined, {
										id: snapshot.id,
										revision: snapshot.revision,
										answersHash: snapshot.answersHash,
										source,
									}),
								);
								finish();
								settled.resolve();
							} catch (error) {
								turn.emit({ type: "error", error });
								settled.reject(error);
							} finally {
								turn.abortSignal?.removeEventListener("abort", onAbort);
							}
						})();
					} else if (RETRY_CONTEXT_PROMPT.test(requested)) {
						void (async () => {
							let [, failures, marker] = RETRY_CONTEXT_PROMPT.exec(requested)!;
							let attempt = (retryAttempts.get(marker!) ?? 0) + 1;
							retryAttempts.set(marker!, attempt);
							let given = `${turn.instructions ?? ""}\n${told}\n${prompt}`;
							let id = crypto.randomUUID();
							try {
								turn.emit({ type: "text-start", id });
								if (attempt <= Number(failures)) {
									turn.emit({ type: "text-delta", id, delta: RETRY_PARTIAL });
									turn.emit({ type: "text-end", id });
									let error = new ProviderFailure(`${RETRY_ERROR} (attempt ${attempt})`, {
										status: 502 + attempt,
									});
									turn.emit({ type: "error", error });
									settled.reject(error);
									return;
								}
								let times = given.split(marker!).length - 1;
								let seen = (words: string) =>
									given.includes(words) ? "in context" : "not in context";
								turn.emit({
									type: "text-delta",
									id,
									delta: `Attempt ${attempt}: the message ${times} time(s); the partial reply `
										+ `${seen(RETRY_PARTIAL)}; the error ${seen(RETRY_ERROR)}.`,
								});
								turn.emit({ type: "text-end", id });
								finish();
								settled.resolve();
							} finally {
								turn.abortSignal?.removeEventListener("abort", onAbort);
							}
						})();
					} else if (
						FAIL_PROMPT.test(requested)
						|| (requested.includes(FAIL_ONCE_PROMPT) && !failedOnce.has(requested))
					) {
						void (async () => {
							let how = FAIL_PROMPT.exec(requested)?.[1] ?? "MODEL";
							failedOnce.add(requested);
							try {
								if (how === "TOOL") {
									// A tool nobody offered this turn: the server ends the turn at its boundary.
									turn.emit({
										type: "tool-call",
										toolCallId: crypto.randomUUID(),
										toolName: "bash",
										input: "{}",
									});
									await settled.promise;
								} else if (how === "REFUSED") {
									// A tool the turn was given, whose use needs an approval nobody can give.
									let toolCallId = crypto.randomUUID();
									turn.emit({ type: "tool-call", toolCallId, toolName: "read_plan", input: "{}" });
									turn.emit({
										type: "tool-approval-request",
										approvalId: crypto.randomUUID(),
										toolCallId,
									});
									await settled.promise;
								} else {
									let wait = Number(FAIL_PROMPT.exec(requested)?.[2] ?? 0) * 1000;
									let error = how === "TIMEOUT"
										? Object.assign(new Error("The request timed out."), { name: "TimeoutError" })
										: wait
										? new ProviderFailure(
											`Provider rate limit reached (HTTP 429). The ${wait / 1000}s wait exceeds `
												+ "the configured 60s retry limit. Switch models or try again after the "
												+ "rate limit resets.",
											{ status: 429, retryAt: Date.now() + wait },
										)
										: new Error("429 Too Many Requests");
									turn.emit({ type: "error", error });
									settled.reject(error);
								}
							} finally {
								turn.abortSignal?.removeEventListener("abort", onAbort);
							}
						})();
					} else if (requested.includes(CAPTURE_PROMPT)) {
						void (async () => {
							try {
								if (!available.has("open_decisions")) {
									throw new Error("capture tool is unavailable");
								}
								let plan = checked<{ revision: number }>("read_plan", await callTool("read_plan"));
								let edited = checked<{
									ok: boolean;
									revision: number;
									blocks: Array<{ index: number; type: string; preview: string; digest: string }>;
								}>(
									"edit_plan",
									await callTool("edit_plan", undefined, {
										revision: plan.revision,
										operations: [{ op: "insert_root", source: PROVISIONAL }],
									}),
								);
								if (!edited.ok) throw new Error("the provisional passage was refused");
								let block = edited.blocks.find(item =>
									item.type === "paragraph" && item.preview === PROVISIONAL
								);
								if (!block) throw new Error("the provisional passage has no block address");
								let blocks = [{ index: block.index, digest: block.digest }];
								let captured = checked<{ decisions: Array<{ status: string }> }>(
									"open_decisions",
									await callTool("open_decisions", undefined, {
										revision: edited.revision,
										questions: [{
											key: "constraints-first-version",
											header: "Constraints",
											question: "What constraints must the first version preserve?",
											response: "text",
											options: [],
											multiple: false,
											blocks,
										}, {
											key: "rollout-first-version",
											header: "Rollout",
											question: "How should the first version reach the team?",
											multiple: false,
											blocks,
											options: [
												{ label: "Small pilot", description: "Start with a few collaborators" },
												{ label: "Whole team", description: "Make it available to everyone" },
											],
										}],
									}),
								);
								if (
									captured.decisions.length !== 2
									|| captured.decisions.some(item => item.status !== "open")
								) {
									throw new Error("the capture did not return two open decisions");
								}
								let id = crypto.randomUUID();
								turn.emit({ type: "text-start", id });
								turn.emit({
									type: "text-delta",
									id,
									delta: "I drafted the passage and opened two decisions.",
								});
								turn.emit({ type: "text-end", id });
								finish();
								settled.resolve();
							} catch (error) {
								turn.emit({ type: "error", error });
								settled.reject(error);
							} finally {
								turn.abortSignal?.removeEventListener("abort", onAbort);
							}
						})();
					} else if (thread && !prompt.includes(SLOW_PROMPT)) {
						// A comment sent to Chopin: answer in the thread, unless the comment
						// asks to be answered only in Chat so the server's backstop is exercised.
						void (async () => {
							try {
								await pause();
								if (turn.abortSignal?.aborted) return;
								// A thread in a child is read through the child, which the turn has as focus.
								let read = focused
									? await callTool("read_child", undefined, { child: focused })
									: await callTool("read_plan");
								if (read.isError || String(read.output).startsWith("Error")) {
									throw new Error(`reading the commented document failed: ${String(read.output)}`);
								}
								let backstop = prompt.includes(BACKSTOP_PROMPT);
								if (!backstop) {
									let replied = await callTool("reply_comment", undefined, {
										thread,
										text: "Done. I tightened the passage you marked.",
									});
									if (replied.isError || String(replied.output).startsWith("Error")) {
										throw new Error(`reply_comment failed: ${String(replied.output)}`);
									}
								}
								let id = crypto.randomUUID();
								turn.emit({ type: "text-start", id });
								turn.emit({
									type: "text-delta",
									id,
									delta: backstop ? "Answered from Chat " : "I replied ",
								});
								turn.emit({
									type: "text-delta",
									id,
									delta: backstop ? "only." : "in the comment thread.",
								});
								turn.emit({ type: "text-end", id });
								finish();
								settled.resolve();
							} catch (err) {
								turn.emit({ type: "error", error: err });
								settled.reject(err);
							} finally {
								turn.abortSignal?.removeEventListener("abort", onAbort);
							}
						})();
					} else if (prompt.includes(ASK_PROMPT)) {
						void (async () => {
							try {
								if (!available.has("ask")) throw new Error("e2e-fake harness expected ask");
								let plan = await callTool("read_plan");
								let revision = (JSON.parse(String(plan.output)) as { revision: number }).revision;
								// The turn stays open until people answer, as a real ask does.
								await callTool("ask", crypto.randomUUID(), {
									revision,
									questions: ASKED.map(item => ({
										...item,
										multiple: false,
										blocks: [],
										options: [
											{ label: "First option", description: "" },
											{ label: "Second option", description: "" },
										],
									})),
								});
								if (prompt.includes(WRITE_PROMPT)) await writeUp();
								finish();
								settled.resolve();
							} catch (err) {
								turn.emit({ type: "error", error: err });
								settled.reject(err);
							} finally {
								turn.abortSignal?.removeEventListener("abort", onAbort);
							}
						})();
					} else if (requested.includes(CHILD_PROMPT)) {
						void (async () => {
							try {
								for (let toolName of CHILD_TOOLS) {
									if (!available.has(toolName)) {
										throw new Error(`e2e-fake harness expected host tool ${toolName}`);
									}
								}
								if (!focused) throw new Error("CHILD-EDIT turn had no focused child");
								let listed = await callTool("list_children");
								let children = JSON.parse(String(listed.output)) as {
									children: { id: string; focused?: boolean }[];
								};
								if (!children.children.some(item => item.id === focused && item.focused)) {
									throw new Error("list_children did not mark the focused child");
								}
								let read = await callTool("read_child", undefined, { child: focused });
								let view = JSON.parse(String(read.output)) as {
									revision: number;
									blocks: unknown[];
								};
								let edited = await callTool("edit_child", undefined, {
									child: focused,
									revision: view.revision,
									operations: [{
										op: "insert",
										index: view.blocks.length - 1,
										source: "Planner note from the root Chat.",
									}],
								});
								if (!String(edited.output).includes('"ok": true')) {
									throw new Error(`edit_child failed: ${String(edited.output)}`);
								}
								let id = crypto.randomUUID();
								turn.emit({ type: "text-start", id });
								turn.emit({ type: "text-delta", id, delta: "I edited " });
								turn.emit({ type: "text-delta", id, delta: "the open child." });
								turn.emit({ type: "text-end", id });
								finish();
								settled.resolve();
							} catch (err) {
								turn.emit({ type: "error", error: err });
								settled.reject(err);
							} finally {
								turn.abortSignal?.removeEventListener("abort", onAbort);
							}
						})();
					} else if (prompt.includes("REQUIRE-REMOVED-INVESTIGATION")) {
						void (async () => {
							try {
								let listed = await callTool("list_investigations");
								let { investigations } = JSON.parse(String(listed.output)) as {
									investigations: { id: string; revision: number; state: string }[];
								};
								let value = investigations.find(item => item.state === "cancelled");
								if (!value) throw new Error("No withdrawn investigation");
								let result = await callTool("set_investigation_build_blocker", undefined, {
									id: value.id,
									revision: value.revision,
									reason: "Choose a cache",
								});
								let id = crypto.randomUUID();
								turn.emit({ type: "text-start", id });
								turn.emit({ type: "text-delta", id, delta: String(result.output) });
								turn.emit({ type: "text-end", id });
								finish();
								settled.resolve();
							} catch (err) {
								turn.emit({ type: "error", error: err });
								settled.reject(err);
							}
						})();
					} else if (prompt.includes(INVESTIGATE_PROMPT)) {
						void (async () => {
							try {
								let plan = await callTool("read_plan");
								if (plan.isError) throw new Error(`read_plan failed: ${String(plan.output)}`);
								let { blocks } = JSON.parse(String(plan.output)) as {
									blocks: { index: number; preview: string; digest: string }[];
								};
								let block = blocks.find(item => item.preview.includes(INVESTIGATE_TARGET));
								if (!block) throw new Error("read_plan has no block to investigate");
								let proposed = await callTool("propose_investigation", undefined, {
									brief: "Measure cold start time on a local checkout.",
									...(prompt.includes("REQUIRED")
										? {
											buildBlocker: "Choose the cache approach from measured cold start times.",
										}
										: {}),
									key: "anchor",
									after: { index: block.index, digest: block.digest },
								});
								let output = String(proposed.output);
								if (proposed.isError || output.startsWith("Error")) {
									throw new Error(`propose_investigation failed: ${output}`);
								}
								let placement = (JSON.parse(output) as { placement?: string }).placement;
								let id = crypto.randomUUID();
								turn.emit({ type: "text-start", id });
								turn.emit({ type: "text-delta", id, delta: "Proposed an investigation, " });
								turn.emit({ type: "text-delta", id, delta: `${placement}.` });
								turn.emit({ type: "text-end", id });
								finish();
								settled.resolve();
							} catch (err) {
								turn.emit({ type: "error", error: err });
								settled.reject(err);
							} finally {
								turn.abortSignal?.removeEventListener("abort", onAbort);
							}
						})();
					} else if (prompt.includes(THREAD_ECHO_PROMPT)) {
						void (async () => {
							try {
								await callTool("read_plan");
								let start = context.indexOf(CONTEXT_MARKER);
								let contextBlock = start >= 0
									? context.slice(start + CONTEXT_MARKER.length).split("\n\n")[0] ?? ""
									: "";
								let contextSummary = contextBlock
									? contextBlock.split("\n").join(" ; ")
									: "none";
								let id = crypto.randomUUID();
								turn.emit({ type: "text-start", id });
								turn.emit({
									type: "text-delta",
									id,
									delta: `Context seen: [${contextSummary}]`,
								});
								turn.emit({
									type: "text-delta",
									id,
									delta: ` | Prompt: ${prompt.replace(/\s+/g, " ").trim()}`,
								});
								turn.emit({ type: "text-end", id });
								finish();
								settled.resolve();
							} catch (err) {
								turn.emit({ type: "error", error: err });
								settled.reject(err);
							} finally {
								turn.abortSignal?.removeEventListener("abort", onAbort);
							}
						})();
					} else if (
						prompt.includes(USAGE_REPORT_PROMPT) || prompt.includes(USAGE_WARN_PROMPT)
						|| prompt.includes(COMPACT_TURN_PROMPT)
					) {
						void (async () => {
							try {
								await callTool("read_plan");
								if (prompt.includes(COMPACT_TURN_PROMPT)) {
									turn.emit({ type: "raw", rawValue: { type: "compacting" } });
									await new Promise<void>(resolve => setTimeout(resolve, 600));
									if (turn.abortSignal?.aborted) return;
									turn.emit({
										type: "compaction",
										trigger: "auto",
										summary: "Summarized earlier goals and storage trade-offs.",
										tokensBefore: 44_541,
										tokensAfter: 12_100,
									});
								}
								let warn = prompt.includes(USAGE_WARN_PROMPT);
								let reportedUsage = warn
									? {
										inputTokens: {
											total: 104_000,
											noCache: 84_000,
											cacheRead: 20_000,
											cacheWrite: 0,
										},
										outputTokens: { total: 8_000, text: 8_000, reasoning: 0 },
									}
									: {
										inputTokens: {
											total: 36_000,
											noCache: 24_000,
											cacheRead: 12_000,
											cacheWrite: 0,
										},
										outputTokens: { total: 6_000, text: 6_000, reasoning: 0 },
									};
								turn.emit({
									type: "raw",
									rawValue: { type: "context-window", contextWindow: 128_000 },
								});
								let id = crypto.randomUUID();
								turn.emit({ type: "text-start", id });
								turn.emit({
									type: "text-delta",
									id,
									delta: prompt.includes(COMPACT_TURN_PROMPT)
										? "Compacted context and ready to continue."
										: "Reported context window usage.",
								});
								turn.emit({ type: "text-end", id });
								turn.emit({
									type: "finish-step",
									finishReason: { unified: "stop", raw: undefined },
									usage: reportedUsage,
								});
								turn.emit({
									type: "finish",
									finishReason: { unified: "stop", raw: undefined },
									totalUsage: reportedUsage,
								});
								settled.resolve();
							} catch (err) {
								turn.emit({ type: "error", error: err });
								settled.reject(err);
							} finally {
								turn.abortSignal?.removeEventListener("abort", onAbort);
							}
						})();
					} else if (requested.includes(IMAGES_PROMPT)) {
						void (async () => {
							try {
								if (!available.has("upload_plan_image")) {
									throw new Error("e2e-fake harness expected host tool upload_plan_image");
								}
								let id = crypto.randomUUID();
								turn.emit({ type: "text-start", id });
								turn.emit({
									type: "text-delta",
									id,
									delta: "I drew the cap and both write paths.",
								});
								turn.emit({ type: "text-end", id });
								for (let picture of GENERATED) {
									let bytes = await Bun.file(
										new URL(`../fixtures/${picture.file}`, import.meta.url),
									)
										.bytes();
									checked(
										"upload_plan_image",
										await callTool("upload_plan_image", undefined, {
											data: Buffer.from(bytes).toString("base64"),
											mimeType: picture.mimeType,
											alt: picture.alt,
										}),
									);
								}
								finish();
								settled.resolve();
							} catch (err) {
								turn.emit({ type: "error", error: err });
								settled.reject(err);
							} finally {
								turn.abortSignal?.removeEventListener("abort", onAbort);
							}
						})();
					} else if (BLOCKS_PROMPT.test(requested)) {
						void (async () => {
							let blocks =
								TEXT_BLOCKS[BLOCKS_PROMPT.exec(requested)![1] as keyof typeof TEXT_BLOCKS];
							try {
								for (let block of blocks) {
									await callTool("read_plan");
									if (turn.abortSignal?.aborted) return;
									let id = crypto.randomUUID();
									turn.emit({ type: "text-start", id });
									turn.emit({ type: "text-delta", id, delta: block });
									turn.emit({ type: "text-end", id });
								}
								await callTool("read_plan");
								await settled.promise;
							} catch (err) {
								turn.emit({ type: "error", error: err });
								settled.reject(err);
							} finally {
								turn.abortSignal?.removeEventListener("abort", onAbort);
							}
						})();
					} else if (prompt.includes(SLOW_FAIL_PROMPT)) {
						void (async () => {
							try {
								let id = crypto.randomUUID();
								turn.emit({ type: "text-start", id });
								turn.emit({ type: "text-delta", id, delta: "Working it out" });
								await pause();
								await pause();
								if (turn.abortSignal?.aborted) return;
								let error = new Error("429 Too Many Requests");
								turn.emit({ type: "error", error });
								settled.reject(error);
							} finally {
								turn.abortSignal?.removeEventListener("abort", onAbort);
							}
						})();
					} else if (prompt.includes(SLOW_PROMPT)) {
						void (async () => {
							try {
								let toolCallId = crypto.randomUUID();
								turn.emit({ type: "reasoning-start", id: "slow-thinking" });
								turn.emit({
									type: "reasoning-delta",
									id: "slow-thinking",
									delta: "Considering the plan.",
								});
								turn.emit({ type: "reasoning-end", id: "slow-thinking" });
								turn.emit({ type: "tool-input-start", id: toolCallId, toolName: "read_plan" });
								await pause();
								if (turn.abortSignal?.aborted) return;
								await callTool("read_plan", toolCallId);
								let id = crypto.randomUUID();
								turn.emit({ type: "text-start", id });
								turn.emit({ type: "text-delta", id, delta: "Streaming " });
								await pause();
								turn.emit({ type: "text-delta", id, delta: "slowly" });
								await pause();
								turn.emit({ type: "text-delta", id, delta: " now." });
								turn.emit({ type: "text-end", id });
								turn.emit({
									type: "finish-step",
									finishReason: { unified: "stop", raw: undefined },
									usage,
								});
								turn.emit({
									type: "finish",
									finishReason: { unified: "stop", raw: undefined },
									totalUsage: usage,
								});
								settled.resolve();
							} catch (err) {
								turn.emit({ type: "error", error: err });
								settled.reject(err);
							} finally {
								turn.abortSignal?.removeEventListener("abort", onAbort);
							}
						})();
					} else {void (async () => {
							try {
								for (let toolName of SCRIPTED_TOOLS) {
									if (turn.abortSignal?.aborted) return;
									results.set(toolName, await callTool(toolName));
								}
								if (turn.abortSignal?.aborted) return;
								let chunks = deriveReply(results);
								let id = crypto.randomUUID();
								turn.emit({ type: "text-start", id });
								for (let chunk of chunks) turn.emit({ type: "text-delta", id, delta: chunk });
								turn.emit({ type: "text-end", id });
								turn.emit({
									type: "finish-step",
									finishReason: { unified: "stop", raw: undefined },
									usage,
								});
								turn.emit({
									type: "finish",
									finishReason: { unified: "stop", raw: undefined },
									totalUsage: usage,
								});
								settled.resolve();
							} catch (err) {
								turn.emit({ type: "error", error: err });
								settled.reject(err);
							} finally {
								turn.abortSignal?.removeEventListener("abort", onAbort);
							}
						})();}

					return {
						async submitToolResult({ toolCallId, output, isError }) {
							let entry = pending.get(toolCallId);
							if (!entry) return;
							pending.delete(toolCallId);
							turn.emit({
								type: "tool-result",
								toolCallId,
								toolName: entry.toolName,
								result: (output ?? null) as NonNullable<unknown>,
								isError,
							});
							entry.resolve({ output, isError });
						},
						async submitToolApproval() {},
						done: settled.promise,
					};
				},

				doCompact: unsupported("compaction"),
				doContinueTurn: unsupported("continuing a suspended turn"),
				doSuspendTurn: unsupported("suspending a turn"),
				doDetach: unsupported("detaching from a live session"),
				doStop: unsupported("stopping with resumable state"),
				async doDestroy() {},
			};
		},

		async shutdown() {},
	};
}
