import { createHash } from "node:crypto";
import { SQL } from "bun";
import { e2ePort } from "./ports";
import { ulid, withDocumentTitle } from "../packages/dialect/src/index";
import { restoreProjected } from "../apps/server/src/plan/room";
import {
	storedDocument,
	storedLegacyCallout,
	storedScattered,
} from "../apps/server/src/testing/plan";

import type { SeedState } from "../apps/server/src/testing/plan";

const DEFAULT_DATABASES: Record<number, string> = {
	[e2ePort("plain")]: "postgresql://chopin:chopin@127.0.0.1:5433/chopin?sslmode=disable",
	[e2ePort("fixtures")]: "postgresql://chopin:chopin@127.0.0.1:5434/chopin?sslmode=disable",
	[e2ePort("harness")]: "postgresql://chopin:chopin@127.0.0.1:5435/chopin?sslmode=disable",
};

export function testChannelSlug(id: string): string {
	return `test-${id.slice(0, 8)}`;
}

export function testChannelPath(id: string): string {
	return `/documents/octo-org/score/${testChannelSlug(id)}`;
}

/** Where a test channel of `repository` opens. */
export function documentPath(repository: TestRepository, id: string): string {
	return `/documents/${repository.owner}/${repository.name}/${testChannelSlug(id)}`;
}

/**
 * A project this test has to itself, unlike octo-org/score, which every test shares: a private
 * repository the fake GitHub shows only to the handles `writer` and `reader` make, beside what
 * everyone sees (e2e/github.ts).
 * A test that reads or counts a whole project's documents uses one, so another test, or another run
 * of the same one, never changes what it counts.
 */
export function ownProject(): {
	repository: TestRepository;
	writer: (name: string) => string;
	reader: (name: string) => string;
} {
	let key = crypto.randomUUID().slice(0, 8);
	return {
		repository: { id: `R_own-${key}`, owner: "octo-org", name: `own-${key}` },
		writer: name => `own-${key}-${name}`,
		reader: name => `own-${key}-reader-${name}`,
	};
}

let ownDatabases = new Map<number, string>();

/** Points the helpers here at the database of a server a test file starts itself. */
export function registerTestDatabase(port: number, databaseUrl: string): void {
	ownDatabases.set(port, databaseUrl);
}

/** The database of the server on `port`. */
export function databaseUrl(port: number): string {
	let own = ownDatabases.get(port);
	if (own) return own;
	let index = port === e2ePort("harness") ? 2 : port === e2ePort("fixtures") ? 1 : 0;
	return process.env[`E2E_DATABASE_URL_${index}`] || DEFAULT_DATABASES[port]!;
}

async function sql<T>(port: number, action: (database: SQL) => Promise<T>): Promise<T> {
	let database = new SQL(databaseUrl(port));
	try {
		return await action(database);
	} finally {
		await database.close();
	}
}

export async function titleChannel(port: number, id: string, title: string): Promise<void> {
	await sql(port, database => database`UPDATE channels SET title = ${title} WHERE id = ${id}`);
}

export type TestRepository = { id: string; owner: string; name: string };

const SCORE: TestRepository = { id: "R_score", owner: "octo-org", name: "score" };

export async function createChannel(
	port: number,
	id: string,
	repository = SCORE,
	/** Who created it, the one who may delete it with a repository admin; `e2e` by default. */
	creator = "e2e",
): Promise<void> {
	await sql(port, async database => {
		let now = new Date();
		let slug = testChannelSlug(id);
		let createdBy = `U_${creator}`;
		await database.begin(async transaction => {
			await transaction`
				INSERT INTO users (id, login, avatar_url, created_at, updated_at)
				VALUES (${createdBy}, ${creator}, '', ${now}, ${now})
				ON CONFLICT (id) DO NOTHING
			`;
			await transaction`
				INSERT INTO channels (
					id, repository_id, repository_owner, repository_name, title,
					created_by, revision, next_sequence, created_at, updated_at
				) VALUES (
					${id}, ${repository.id}, ${repository.owner}, ${repository.name},
					${`Test ${id.slice(0, 8)}`},
					${createdBy}, 0, 1, ${now}, ${now}
				)
			`;
			await transaction`
				INSERT INTO channel_slugs (
					repository_id, slug, channel_id, canonical, created_at
				) VALUES (${repository.id}, ${slug}, ${id}, true, ${now})
			`;
			await transaction`
				INSERT INTO channel_state (channel_id, sidecar) VALUES (${id}, 'null'::jsonb)
			`;
		});
	});
}

export async function createChildChannel(
	port: number,
	parentId: string,
	id: string,
	repository = SCORE,
): Promise<void> {
	await createChannel(port, id, repository);
	await sql(
		port,
		database => database`UPDATE channels SET parent_channel_id = ${parentId} WHERE id = ${id}`,
	);
}

export async function seedChildChannel(
	port: number,
	parentId: string,
	id: string,
	title: string,
	source: string,
	state: SeedState = {},
): Promise<{ id: string; path: string; slug: string }> {
	// A child is in its parent's repository.
	let [repository] = await sql(port, database =>
		database<TestRepository[]>`
			SELECT repository_id AS id, repository_owner AS owner, repository_name AS name
			FROM channels WHERE id = ${parentId}
		`);
	await createChannel(port, id, repository);
	let slug = `child-${id.slice(0, 8)}`;
	await sql(port, async database => {
		await database.begin(async transaction => {
			await transaction`
				UPDATE channels
				SET parent_channel_id = ${parentId}, title = ${title}, updated_at = ${new Date()}
				WHERE id = ${id}
			`;
			await transaction`
				UPDATE channel_slugs SET slug = ${slug} WHERE channel_id = ${id} AND canonical = true
			`;
		});
	});
	await seedChannel(port, id, withDocumentTitle(source, title), state);
	let parentPath = await sql(port, async database => {
		let [parent] = await database<{ owner: string; repository: string; slug: string }[]>`
			SELECT c.repository_owner AS owner, c.repository_name AS repository, s.slug
			FROM channels c JOIN channel_slugs s ON s.channel_id = c.id AND s.canonical = true
			WHERE c.id = ${parentId}
		`;
		return `/documents/${parent!.owner}/${parent!.repository}/${parent!.slug}`;
	});
	return { id, path: `${parentPath}/children/${slug}`, slug };
}

/** Before opening the root, give its Chat a document reference to this fixture child. */
export async function seedLinkedChildChannel(
	...args: Parameters<typeof seedChildChannel>
): ReturnType<typeof seedChildChannel> {
	let child = await seedChildChannel(...args);
	let [port, parentId, , title] = args;
	let entry: NonNullable<SeedState["transcript"]>[number] = {
		id: `child-link:${child.id}`,
		author: { kind: "member", handle: "ana" },
		text: `#${title}`,
		references: [{
			id: ulid(),
			kind: "document",
			channelId: child.id,
			label: `#${title}`,
			href: child.path,
			start: 0,
			end: title.length + 1,
			repositoryId: SCORE.id,
			observedRevision: 0,
			observedSourceHash: `sha256:${
				createHash("sha256").update(await readSource(port, child.id)).digest("hex")
			}`,
		}],
		ts: Math.floor(Date.now() / 1000),
	};
	let [snapshot] = await sql(port, database =>
		database<{ sidecar: SeedState | string }[]>`
		SELECT sidecar FROM channel_snapshots WHERE channel_id = ${parentId}
	`);
	if (!snapshot) {
		await seedChannel(port, parentId, `# Test ${parentId.slice(0, 8)}\n`, { transcript: [entry] });
	} else {
		let sidecar: SeedState = typeof snapshot.sidecar === "string"
			? JSON.parse(snapshot.sidecar)
			: snapshot.sidecar;
		let next = { ...sidecar, transcript: [...sidecar.transcript ?? [], entry] };
		await sql(port, database =>
			database`
			UPDATE channel_snapshots SET sidecar = ${JSON.stringify(next)}::jsonb
			WHERE channel_id = ${parentId}
		`);
	}
	return child;
}

export async function countChildChannels(port: number, parentId: string): Promise<number> {
	return sql(port, async database => {
		let [row] = await database<{ count: number }[]>`
			SELECT count(*)::int AS count FROM channels WHERE parent_channel_id = ${parentId}
		`;
		return row?.count ?? 0;
	});
}

export async function seedChannel(
	port: number,
	id: string,
	source: string,
	state: SeedState = {},
): Promise<void> {
	return seed(port, id, source, state, storedDocument);
}

/**
 * A session of Chopin's in the document's history, holding `source`, that ended `minutes` ago:
 * long enough before, people's next edits start a session of their own.
 */
export async function seedEarlierVersion(
	port: number,
	id: string,
	source: string,
	minutes: number,
): Promise<void> {
	let at = new Date(Date.now() - minutes * 60_000);
	await sql(port, database =>
		database`
			INSERT INTO document_versions (
				id, channel_id, revision, source, source_hash, started_at, updated_at
			) VALUES (
				${crypto.randomUUID()}, ${id}, 0, ${source},
				${`sha256:${createHash("sha256").update(source).digest("hex")}`}, ${at}, ${at}
			)
		`);
}

/** Store an image as this channel's own upload, as `upload_image` would, by an e2e account. */
export async function seedChannelImage(
	port: number,
	id: string,
	bytes: Uint8Array,
	mimeType: "image/png" | "image/jpeg" | "image/webp" | "image/gif",
): Promise<string> {
	let sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
	let now = new Date();
	await sql(port, async database => {
		await database`
			INSERT INTO users (id, login, avatar_url, created_at, updated_at)
			VALUES ('U_e2e-image-uploader', 'e2e-image-uploader', '', ${now}, ${now})
			ON CONFLICT (id) DO NOTHING
		`;
		await database`
			INSERT INTO plan_images (sha256, channel_id, mime_type, bytes, size, uploaded_by, created_at)
			VALUES (${sha256}, ${id}, ${mimeType}, ${bytes}, ${bytes.byteLength}, 'U_e2e-image-uploader', ${now})
			ON CONFLICT DO NOTHING
		`;
	});
	return `/images/${sha256}.${mimeType === "image/jpeg" ? "jpg" : mimeType.slice(6)}`;
}

export async function seedChannelDescription(
	port: number,
	id: string,
	description: string,
): Promise<void> {
	await sql(port, async database => {
		await database`
			UPDATE channels
			SET generated_description = ${description},
				generated_description_revision = 1,
				generated_description_plan_revision = 0,
				generated_description_source_hash = ${`sha256:${"a".repeat(64)}`},
				generated_description_generator_version = 1,
				generated_description_job_id = ${`e2e-description-${id}`},
				generated_description_updated_at = ${new Date()}
			WHERE id = ${id}
		`;
	});
}

/** Seed the channel with a paragraph that reads `kept`, each letter its own item (`storedScattered`). */
export async function seedScatteredChannel(port: number, id: string, kept: string): Promise<void> {
	return seed(port, id, "", {}, () => storedScattered(kept));
}

export async function seedLegacyCalloutChannel(
	port: number,
	id: string,
	source: string,
): Promise<void> {
	return seed(port, id, source, {}, storedLegacyCallout);
}

async function seed(
	port: number,
	id: string,
	source: string,
	state: SeedState,
	encode: typeof storedDocument,
): Promise<void> {
	let document = await encode(source);
	let sidecar = {
		version: 1,
		revision: state.revision ?? 0,
		documentSeq: 0,
		questions: state.questions ?? [],
		openQuestions: state.openQuestions ?? [],
		threads: state.threads ?? [],
		transcript: state.transcript ?? [],
		...(state.graph ? { graph: state.graph } : {}),
		...(state.builds ? { builds: state.builds } : {}),
		...(state.execution ? { execution: state.execution } : {}),
		...(state.lifecycle ? { lifecycle: state.lifecycle } : {}),
		...(state.planState ? { planState: state.planState } : {}),
	};
	await sql(port, async database => {
		await database`
				INSERT INTO channel_snapshots (
					channel_id, generation, revision, through_sequence, epoch, source,
					source_hash, document, sidecar, created_at
				) VALUES (
					${id}, ${crypto.randomUUID()}, 0, 0, ${document.epoch}, ${document.source},
					${`sha256:${createHash("sha256").update(document.source).digest("hex")}`},
					${document.update}, ${JSON.stringify(sidecar)}::jsonb, ${new Date()}
				)
			`;
	});
}

export async function readPlannerOwner(port: number, id: string): Promise<string | null> {
	return sql(port, async database => {
		let [row] = await database<{ owner: string | null }[]>`
			SELECT owner_session_id AS owner FROM agent_state WHERE channel_id = ${id}
		`;
		return row?.owner ?? null;
	});
}

/**
 * The document as storage holds it: its checkpoint and every update after it, as an opening
 * restores it. A document being edited is checkpointed only once edits pause, so the checkpoint
 * alone can be behind what was acknowledged.
 */
export async function readSource(port: number, id: string): Promise<string> {
	// One statement, so a checkpoint written meanwhile can't take updates out from under it.
	let row = await sql(port, async database => {
		let [row] = await database<
			{ epoch: string; source: string; document: Uint8Array; updates: string }[]
		>`
			SELECT s.epoch, s.source, s.document, (
				SELECT coalesce(
					json_agg(json_build_object('epoch', u.epoch, 'update', encode(u.update, 'base64'))
						ORDER BY u.sequence),
					'[]'
				)::text
				FROM channel_updates u
				WHERE u.channel_id = s.channel_id AND u.sequence > s.through_sequence
			) AS updates
			FROM channel_snapshots s WHERE s.channel_id = ${id}
		`;
		return row;
	});
	if (!row) return "";
	let updates = JSON.parse(row.updates) as Array<{ epoch: string; update: string }>;
	if (updates.length === 0) return row.source;
	let restored = await restoreProjected(
		row.epoch,
		new Uint8Array(row.document),
		row.source,
		updates.map(item => ({
			epoch: item.epoch,
			update: new Uint8Array(Buffer.from(item.update, "base64")),
		})),
	);
	restored.document.doc.destroy();
	return restored.source;
}

function researchAnswerFixture(question: string) {
	let workspaceId = `workspace-${crypto.randomUUID()}`;
	let turnId = `turn-${crypto.randomUUID()}`;
	let documentSource = "# Research parent\n";
	let documentSourceHash = `sha256:${createHash("sha256").update(documentSource).digest("hex")}`;
	return {
		workspaceId,
		turnId,
		targetKey: `research-answer:workspace:${workspaceId}:turn:${turnId}:answer`,
		input: {
			workspaceId,
			turnId,
			kind: "initial",
			question,
			document: {
				source: documentSource,
				revision: 0,
				sourceHash: documentSourceHash,
			},
			evidence: [],
			history: [],
		},
		artifact: {
			workspaceId,
			turnId,
			kind: "initial",
			documentRevision: 0,
			documentSourceHash,
			model: "e2e-model",
			report: {
				title: "Preview research report",
				summary: "The preview report is visible outside Chat.",
				findings: [{ text: "A cited finding", sourceUrls: ["https://example.com/source"] }],
				caveats: ["Generated evidence should be reviewed."],
			},
			sources: [{ title: "Example source", url: "https://example.com/source" }],
			publicFindings: ["A cited finding"],
			privateFindings: [],
		},
	};
}

export async function seedCompletedResearchAnswerJob(
	port: number,
	channelId: string,
	question: string,
): Promise<string> {
	let now = new Date();
	let jobId = crypto.randomUUID();
	let fixture = researchAnswerFixture(question);
	await sql(port, async database => {
		await database.begin(async transaction => {
			await transaction`
				INSERT INTO background_job_channels (channel_id, revision) VALUES (${channelId}, 1)
			`;
			await transaction`
				INSERT INTO background_job_targets (channel_id, target_key, generation)
				VALUES (${channelId}, ${fixture.targetKey}, 1)
			`;
			await transaction`
				INSERT INTO background_jobs (
					id, channel_id, type, version, origin, target_key, target_generation,
					idempotency_key, fingerprint, input, state, revision, attempts, failures,
					claim_generation, available_at, created_at, updated_at
				) VALUES (
					${jobId}, ${channelId}, 'research-answer', 1, 'user', ${fixture.targetKey}, 1,
					${`e2e-${jobId}`}, ${`fingerprint-${jobId}`},
					${JSON.stringify(fixture.input)}::jsonb,
					'completed', 1, 1, 0, 1, ${now}, ${now}, ${now}
				)
			`;
			await transaction`
				INSERT INTO background_job_artifacts (job_id, revision, value, created_at)
				VALUES (
					${jobId}, 1,
					${JSON.stringify(fixture.artifact)}::jsonb,
					${now}
				)
			`;
		});
	});
	return jobId;
}

export async function seedRunningResearchAnswerJob(
	port: number,
	channelId: string,
	question: string,
): Promise<void> {
	let now = new Date();
	let jobId = crypto.randomUUID();
	let fixture = researchAnswerFixture(question);
	let progress = [{
		revision: 2,
		attempt: 1,
		stage: "private-document",
		label: "Private document analysis",
		state: "started",
		createdAt: now.toISOString(),
	}, {
		revision: 3,
		attempt: 1,
		stage: "private-document",
		label: "Private document analysis",
		state: "interrupted",
		reason: "private-analysis-failed",
		createdAt: new Date(now.getTime() + 1).toISOString(),
	}, {
		revision: 4,
		attempt: 2,
		stage: "private-document",
		label: "Private document analysis",
		state: "started",
		createdAt: new Date(now.getTime() + 2).toISOString(),
	}, {
		revision: 5,
		attempt: 2,
		stage: "private-document",
		label: "Private document analysis",
		state: "completed",
		createdAt: new Date(now.getTime() + 3).toISOString(),
	}, {
		revision: 6,
		attempt: 2,
		stage: "report-synthesis",
		label: "Research report synthesis",
		state: "started",
		createdAt: new Date(now.getTime() + 4).toISOString(),
	}];
	await sql(port, async database => {
		await database.begin(async transaction => {
			await transaction`
				INSERT INTO background_job_channels (channel_id, revision) VALUES (${channelId}, 6)
			`;
			await transaction`
				INSERT INTO background_job_targets (channel_id, target_key, generation)
				VALUES (${channelId}, ${fixture.targetKey}, 1)
			`;
			await transaction`
				INSERT INTO background_jobs (
					id, channel_id, type, version, origin, target_key, target_generation,
					idempotency_key, fingerprint, input, state, revision, attempts, failures,
					claim_generation, claim_owner, claim_expires_at, available_at, progress,
					created_at, updated_at
				) VALUES (
					${jobId}, ${channelId}, 'research-answer', 1, 'user', ${fixture.targetKey}, 1,
					${`e2e-${jobId}`}, ${`fingerprint-${jobId}`},
					${JSON.stringify(fixture.input)}::jsonb,
					'running', 6, 2, 1, 2, 'e2e-worker', ${new Date(now.getTime() + 60_000)},
					${now}, ${JSON.stringify(progress)}::text::jsonb, ${now}, ${new Date(now.getTime() + 4)}
				)
			`;
		});
	});
}

export async function seedPendingLegacyResearchWorkspace(
	port: number,
	channelId: string,
	title: string,
): Promise<{ path: string; title: string; workspaceId: string }> {
	let workspaceId = `workspace-${crypto.randomUUID()}`;
	let now = new Date();
	await sql(port, async database => {
		await database`
			INSERT INTO research_workspaces (
				id, channel_id, title, proposed_question, origin, created_by, revision,
				next_turn_ordinal, next_message_sequence, idempotency_key, fingerprint,
				created_at, updated_at
			) VALUES (
				${workspaceId}, ${channelId}, ${title}, ${title}, 'sidebar', 'U_e2e', 0,
				1, 1, ${`e2e-pending-${workspaceId}`}, ${`fingerprint-${workspaceId}`},
				${now}, ${now}
			)
		`;
	});
	return {
		path: `${testChannelPath(channelId)}/research/${encodeURIComponent(workspaceId)}`,
		title,
		workspaceId,
	};
}

export async function seedCompletedResearchWorkspace(
	port: number,
	channelId: string,
	fixture: {
		question: string;
		report: {
			title: string;
			summary: string;
			finding: string;
			caveat: string;
			source: { title: string; url: string };
		};
	},
): Promise<{ workspaceId: string; path: string }> {
	let workspaceId = `workspace-${crypto.randomUUID()}`;
	let turnId = `turn-${crypto.randomUUID()}`;
	let evidenceJobId = `job-${crypto.randomUUID()}`;
	let answerJobId = `job-${crypto.randomUUID()}`;
	let evidenceTarget = `research-evidence:workspace:${workspaceId}:turn:${turnId}:evidence`;
	let answerTarget = `research-answer:workspace:${workspaceId}:turn:${turnId}:answer`;
	let createdAt = new Date();
	let confirmedAt = new Date(createdAt.getTime() + 1);
	let evidenceCreatedAt = new Date(createdAt.getTime() + 2);
	let evidenceCompletedAt = new Date(createdAt.getTime() + 3);
	let answerCreatedAt = new Date(createdAt.getTime() + 4);
	let answerCompletedAt = new Date(createdAt.getTime() + 5);
	let completedAt = new Date(createdAt.getTime() + 6);

	await sql(port, async database => {
		let [document] = await database<
			{
				revision: bigint | number | string;
				source: string;
				sourceHash: string;
			}[]
		>`
			SELECT revision, source, source_hash AS "sourceHash"
			FROM channel_snapshots
			WHERE channel_id = ${channelId}
		`;
		if (!document) throw new Error(`missing checkpoint for ${channelId}`);
		let documentRevision = Number(document.revision);
		let evidence = {
			workspaceId,
			turnId,
			query: fixture.question,
			findings: [fixture.report.finding],
			sources: [fixture.report.source],
			model: "e2e-research-model",
		};
		let answerInput = {
			workspaceId,
			turnId,
			kind: "initial",
			question: fixture.question,
			document: {
				source: document.source,
				revision: documentRevision,
				sourceHash: document.sourceHash,
			},
			evidence: [{
				findings: [fixture.report.finding],
				sources: [fixture.report.source],
			}],
			history: [{ author: "member", text: fixture.question }],
		};
		let answerArtifact = {
			workspaceId,
			turnId,
			kind: "initial",
			documentRevision,
			documentSourceHash: document.sourceHash,
			model: "e2e-research-model",
			report: {
				title: fixture.report.title,
				summary: fixture.report.summary,
				findings: [{
					text: fixture.report.finding,
					sourceUrls: [fixture.report.source.url],
				}],
				caveats: [fixture.report.caveat],
			},
			sources: [fixture.report.source],
			publicFindings: [fixture.report.finding],
			privateFindings: ["The private parent document supplied additional context."],
		};

		// Workspace and job revisions mirror their minimal durable production lifecycles.
		await database.begin(async transaction => {
			await transaction`
				INSERT INTO background_job_channels (channel_id, revision)
				VALUES (${channelId}, 6)
			`;
			await transaction`
				INSERT INTO background_job_targets (channel_id, target_key, generation)
				VALUES
					(${channelId}, ${evidenceTarget}, 1),
					(${channelId}, ${answerTarget}, 1)
			`;
			await transaction`
				INSERT INTO background_jobs (
					id, channel_id, type, version, origin, target_key, target_generation,
					idempotency_key, fingerprint, input, state, revision, attempts, failures,
					claim_generation, available_at, created_at, updated_at
				) VALUES (
					${evidenceJobId}, ${channelId}, 'research-evidence', 1, 'user',
					${evidenceTarget}, 1, ${`research-evidence:${turnId}`},
					${`fingerprint-${evidenceJobId}`},
					${JSON.stringify({ workspaceId, turnId, query: fixture.question })}::jsonb,
					'completed', 3, 1, 0, 1, ${evidenceCreatedAt}, ${evidenceCreatedAt},
					${evidenceCompletedAt}
				), (
					${answerJobId}, ${channelId}, 'research-answer', 1, 'user',
					${answerTarget}, 1, ${`research-answer:${turnId}`},
					${`fingerprint-${answerJobId}`}, ${JSON.stringify(answerInput)}::jsonb,
					'completed', 6, 1, 0, 1, ${answerCreatedAt}, ${answerCreatedAt},
					${answerCompletedAt}
				)
			`;
			await transaction`
				INSERT INTO background_job_artifacts (job_id, revision, value, created_at)
				VALUES
					(${evidenceJobId}, 3, ${JSON.stringify(evidence)}::jsonb, ${evidenceCompletedAt}),
					(${answerJobId}, 6, ${JSON.stringify(answerArtifact)}::jsonb, ${answerCompletedAt})
			`;
			await transaction`
				INSERT INTO research_workspaces (
					id, channel_id, title, proposed_question, confirmed_query, origin,
					created_by, confirmed_by, revision, next_turn_ordinal, next_message_sequence,
					idempotency_key, fingerprint, created_at, updated_at
				) VALUES (
					${workspaceId}, ${channelId}, ${fixture.question}, ${fixture.question},
					${fixture.question}, 'sidebar', 'U_e2e', 'U_e2e', 4, 2, 3,
					${`e2e-workspace-${workspaceId}`}, ${`fingerprint-${workspaceId}`},
					${createdAt}, ${completedAt}
				)
			`;
			await transaction`
				INSERT INTO research_turns (
					id, workspace_id, ordinal, kind, request_id, fingerprint, question,
					requested_by, evidence_job_id, answer_job_id, created_at, updated_at
				) VALUES (
					${turnId}, ${workspaceId}, 1, 'initial', ${crypto.randomUUID()},
					${`fingerprint-${turnId}`}, ${fixture.question}, 'U_e2e', ${evidenceJobId},
					${answerJobId}, ${confirmedAt}, ${answerCreatedAt}
				)
			`;
			await transaction`
				INSERT INTO research_messages (
					id, workspace_id, sequence, turn_id, author_kind, user_id, user_handle,
					text, source_job_id, created_at
				) VALUES (
					${`message-${crypto.randomUUID()}`}, ${workspaceId}, 1, ${turnId}, 'member',
					'U_e2e', 'e2e', ${fixture.question}, NULL, ${confirmedAt}
				), (
					${`message-${crypto.randomUUID()}`}, ${workspaceId}, 2, ${turnId}, 'agent',
					NULL, NULL, ${fixture.report.summary}, ${answerJobId}, ${completedAt}
				)
			`;
		});
	});

	return {
		workspaceId,
		path: `${testChannelPath(channelId)}/research/${encodeURIComponent(workspaceId)}`,
	};
}

export async function readResearchWorkspaceState(
	port: number,
	channelId: string,
	workspaceId: string,
): Promise<{
	confirmed: boolean;
	revision: number;
	nextTurnOrdinal: number;
	nextMessageSequence: number;
	turns: number;
	messages: number;
	jobs: number;
}> {
	return sql(port, async database => {
		let [row] = await database<
			{
				confirmedQuery: string | null;
				revision: bigint | number | string;
				nextTurnOrdinal: bigint | number | string;
				nextMessageSequence: bigint | number | string;
				turns: number;
				messages: number;
				jobs: number;
			}[]
		>`
			SELECT
				confirmed_query AS "confirmedQuery",
				revision,
				next_turn_ordinal AS "nextTurnOrdinal",
				next_message_sequence AS "nextMessageSequence",
				(SELECT count(*)::int FROM research_turns WHERE workspace_id = ${workspaceId}) AS turns,
				(SELECT count(*)::int FROM research_messages WHERE workspace_id = ${workspaceId}) AS messages,
				(
					SELECT count(*)::int FROM background_jobs
					WHERE channel_id = ${channelId} AND input ->> 'workspaceId' = ${workspaceId}
				) AS jobs
			FROM research_workspaces
			WHERE id = ${workspaceId} AND channel_id = ${channelId}
		`;
		if (!row) throw new Error(`missing research workspace ${workspaceId}`);
		return {
			confirmed: row.confirmedQuery !== null,
			revision: Number(row.revision),
			nextTurnOrdinal: Number(row.nextTurnOrdinal),
			nextMessageSequence: Number(row.nextMessageSequence),
			turns: row.turns,
			messages: row.messages,
			jobs: row.jobs,
		};
	});
}

/** The checkpoint that `plan:open` starts from, for protocol-level browser fixtures. */
export async function readDocument(port: number, id: string): Promise<{
	epoch: string;
	source: string;
	update: Uint8Array;
}> {
	return sql(port, async database => {
		let [row] = await database<{ document: Uint8Array; epoch: string; source: string }[]>`
			SELECT epoch, source, document FROM channel_snapshots WHERE channel_id = ${id}
		`;
		if (!row) throw new Error(`missing checkpoint for ${id}`);
		return { epoch: row.epoch, source: row.source, update: new Uint8Array(row.document) };
	});
}

export async function markAiKeyRejected(
	port: number,
	login: string,
	provider: "openai" | "anthropic",
): Promise<void> {
	await sql(port, database =>
		database`
			UPDATE ai_credentials SET rejected_at = now()
			WHERE user_id = (SELECT id FROM users WHERE login = ${login}) AND provider = ${provider}
		`);
}

export async function seedUnreadableAiKey(
	port: number,
	login: string,
	provider: "openai" | "anthropic",
	suffix: string,
): Promise<void> {
	await sql(port, database =>
		database`
			INSERT INTO ai_credentials (user_id, provider, kind, ciphertext, suffix, updated_at)
			VALUES (
				(SELECT id FROM users WHERE login = ${login}), ${provider}, 'api-key',
				${Buffer.alloc(48, 7)}, ${suffix}, now()
			)
			ON CONFLICT (user_id, provider) DO UPDATE SET
				kind = EXCLUDED.kind, ciphertext = EXCLUDED.ciphertext, suffix = EXCLUDED.suffix
		`);
}
