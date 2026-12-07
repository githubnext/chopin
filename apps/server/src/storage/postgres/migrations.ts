import { join } from "node:path";

import { backfillDocumentSlugs } from "./migrations/002_document_slugs";
import { backfillUnansweredDecisions } from "./migrations/017_unanswered_decisions";

import type { SQL, TransactionSQL } from "bun";

type Migration = {
	id: string;
	path: string;
	applyPath?: string;
	checksumTag?: string;
	apply?: (sql: TransactionSQL) => Promise<void>;
};

const MIGRATIONS = [{
	id: "001_initial",
	path: join(import.meta.dir, "migrations/001_initial.sql"),
}, {
	id: "002_document_slugs",
	path: join(import.meta.dir, "migrations/002_document_slugs.sql"),
	applyPath: join(import.meta.dir, "migrations/002_document_slugs.ts"),
	checksumTag: "apply:backfillDocumentSlugs:v1",
	apply: backfillDocumentSlugs,
}, {
	id: "003_user_navigation",
	path: join(import.meta.dir, "migrations/003_user_navigation.sql"),
}, {
	id: "004_background_jobs",
	path: join(import.meta.dir, "migrations/004_background_jobs.sql"),
}, {
	id: "005_background_job_failures",
	path: join(import.meta.dir, "migrations/005_background_job_failures.sql"),
}, {
	id: "006_background_job_progress",
	path: join(import.meta.dir, "migrations/006_background_job_progress.sql"),
}, {
	id: "007_research_workspaces",
	path: join(import.meta.dir, "migrations/007_research_workspaces.sql"),
}, {
	id: "008_research_repository_listing",
	path: join(import.meta.dir, "migrations/008_research_repository_listing.sql"),
}, {
	id: "009_navigation_revision",
	path: join(import.meta.dir, "migrations/009_navigation_revision.sql"),
}, {
	id: "010_document_archival",
	path: join(import.meta.dir, "migrations/010_document_archival.sql"),
}, {
	id: "011_document_descriptions",
	path: join(import.meta.dir, "migrations/011_document_descriptions.sql"),
}, {
	id: "012_child_channels",
	path: join(import.meta.dir, "migrations/012_child_channels.sql"),
}, {
	id: "013_research_child_publication",
	path: join(import.meta.dir, "migrations/013_research_child_publication.sql"),
}, {
	id: "014_inline_research",
	path: join(import.meta.dir, "migrations/014_inline_research.sql"),
}, {
	id: "015_planner_inline_reference",
	path: join(import.meta.dir, "migrations/015_planner_inline_reference.sql"),
}, {
	id: "016_persistent_sessions",
	path: join(import.meta.dir, "migrations/016_persistent_sessions.sql"),
}, {
	id: "017_unanswered_decisions",
	path: join(import.meta.dir, "migrations/017_unanswered_decisions.sql"),
	applyPath: join(import.meta.dir, "migrations/017_unanswered_decisions.ts"),
	checksumTag: "apply:backfillUnansweredDecisions:v1",
	apply: backfillUnansweredDecisions,
}, {
	id: "017_experiments",
	path: join(import.meta.dir, "migrations/017_experiments.sql"),
}, {
	id: "018_plan_images",
	path: join(import.meta.dir, "migrations/018_plan_images.sql"),
}, {
	id: "019_investigation_children",
	path: join(import.meta.dir, "migrations/019_investigation_children.sql"),
}, {
	id: "020_machines",
	path: join(import.meta.dir, "migrations/020_machines.sql"),
}, {
	id: "021_document_titles",
	path: join(import.meta.dir, "migrations/021_document_titles.sql"),
}, {
	id: "022_machine_choices",
	path: join(import.meta.dir, "migrations/022_machine_choices.sql"),
}, {
	id: "023_machine_favorites",
	path: join(import.meta.dir, "migrations/023_machine_favorites.sql"),
}, {
	id: "024_document_versions",
	path: join(import.meta.dir, "migrations/024_document_versions.sql"),
}, {
	id: "025_document_version_summaries",
	path: join(import.meta.dir, "migrations/025_document_version_summaries.sql"),
}, {
	id: "026_workflow_run_stages",
	path: join(import.meta.dir, "migrations/026_workflow_run_stages.sql"),
}, {
	id: "027_decision_answers",
	path: join(import.meta.dir, "migrations/027_decision_answers.sql"),
}, {
	id: "028_machine_sharing",
	path: join(import.meta.dir, "migrations/028_machine_sharing.sql"),
}, {
	id: "029_planner_link_holds",
	path: join(import.meta.dir, "migrations/029_planner_link_holds.sql"),
}, {
	id: "030_planner_credentials",
	path: join(import.meta.dir, "migrations/030_planner_credentials.sql"),
}, {
	id: "031_planner_deferred_turns",
	path: join(import.meta.dir, "migrations/031_planner_deferred_turns.sql"),
}, {
	id: "032_mcp_sessions",
	path: join(import.meta.dir, "migrations/032_mcp_sessions.sql"),
}, {
	id: "033_planner_hold_machine_owner",
	path: join(import.meta.dir, "migrations/033_planner_hold_machine_owner.sql"),
}, {
	id: "034_planner_model_choices",
	path: join(import.meta.dir, "migrations/034_planner_model_choices.sql"),
}, {
	id: "035_planner_model_name",
	path: join(import.meta.dir, "migrations/035_planner_model_name.sql"),
}, {
	id: "036_chat_attachments",
	path: join(import.meta.dir, "migrations/036_chat_attachments.sql"),
}, {
	id: "037_chat_threads",
	path: join(import.meta.dir, "migrations/037_chat_threads.sql"),
}, {
	id: "038_plan_image_sizes",
	path: join(import.meta.dir, "migrations/038_plan_image_sizes.sql"),
}, {
	id: "039_plan_image_types",
	path: join(import.meta.dir, "migrations/039_plan_image_types.sql"),
}, {
	id: "040_chat_attachment_originals",
	path: join(import.meta.dir, "migrations/040_chat_attachment_originals.sql"),
}, {
	id: "041_document_full_width",
	path: join(import.meta.dir, "migrations/041_document_full_width.sql"),
}, {
	id: "042_chat_thread_notes",
	path: join(import.meta.dir, "migrations/042_chat_thread_notes.sql"),
}, {
	id: "043_chat_thread_seq",
	path: join(import.meta.dir, "migrations/043_chat_thread_seq.sql"),
}, {
	id: "044_ai_credentials",
	path: join(import.meta.dir, "migrations/044_ai_credentials.sql"),
}, {
	id: "045_ai_usage",
	path: join(import.meta.dir, "migrations/045_ai_usage.sql"),
}, {
	id: "046_ai_placeholder_owner",
	path: join(import.meta.dir, "migrations/046_ai_placeholder_owner.sql"),
}, {
	id: "047_ai_subscriptions",
	path: join(import.meta.dir, "migrations/047_ai_subscriptions.sql"),
}, {
	id: "048_machine_databases",
	path: join(import.meta.dir, "migrations/048_machine_databases.sql"),
}, {
	id: "049_mcp_invocations",
	path: join(import.meta.dir, "migrations/049_mcp_invocations.sql"),
}, {
	id: "050_planner_catalogs",
	path: join(import.meta.dir, "migrations/050_planner_catalogs.sql"),
}, {
	id: "051_machine_vm_problem",
	path: join(import.meta.dir, "migrations/051_machine_vm_problem.sql"),
}, {
	id: "052_planner_reset",
	path: join(import.meta.dir, "migrations/052_planner_reset.sql"),
}, {
	id: "053_planner_catalogs_latest",
	path: join(import.meta.dir, "migrations/053_planner_catalogs_latest.sql"),
}, {
	id: "054_documents_created_from",
	path: join(import.meta.dir, "migrations/054_documents_created_from.sql"),
}, {
	id: "055_copilot_answers",
	path: join(import.meta.dir, "migrations/055_copilot_answers.sql"),
}, {
	id: "056_ai_placeholder_account",
	path: join(import.meta.dir, "migrations/056_ai_placeholder_account.sql"),
}, {
	id: "057_machine_resources",
	path: join(import.meta.dir, "migrations/057_machine_resources.sql"),
}, {
	id: "058_decision_inbox",
	path: join(import.meta.dir, "migrations/058_decision_inbox.sql"),
	// No data step: the summaries are filled after it, with the logic this file keeps.
	applyPath: join(import.meta.dir, "migrations/058_decision_inbox.ts"),
	checksumTag: "summary:migratedOpenCards:v1",
}, {
	id: "059_chat_queue",
	path: join(import.meta.dir, "migrations/059_chat_queue.sql"),
}, {
	id: "060_repository_logins",
	path: join(import.meta.dir, "migrations/060_repository_logins.sql"),
}, {
	// No data step: the writer lease's holder fills each document's rows after it.
	id: "061_decision_history",
	path: join(import.meta.dir, "migrations/061_decision_history.sql"),
}, {
	// No data step: a document's rows are written with its next sidecar, and read only once they are.
	id: "062_chat_entries",
	path: join(import.meta.dir, "migrations/062_chat_entries.sql"),
}, {
	id: "063_planner_credential_requester",
	path: join(import.meta.dir, "migrations/063_planner_credential_requester.sql"),
}, {
	id: "064_pool_machines",
	path: join(import.meta.dir, "migrations/064_pool_machines.sql"),
}, {
	id: "065_pool_operators",
	path: join(import.meta.dir, "migrations/065_pool_operators.sql"),
}, {
	id: "066_capabilities_needs",
	path: join(import.meta.dir, "migrations/066_capabilities_needs.sql"),
}, {
	id: "067_pool_choices",
	path: join(import.meta.dir, "migrations/067_pool_choices.sql"),
}, {
	id: "068_pool_attestation_scaler",
	path: join(import.meta.dir, "migrations/068_pool_attestation_scaler.sql"),
}, {
	id: "069_pool_draining",
	path: join(import.meta.dir, "migrations/069_pool_draining.sql"),
}, {
	id: "070_machine_token_rotation",
	path: join(import.meta.dir, "migrations/070_machine_token_rotation.sql"),
}, {
	id: "071_one_pool",
	path: join(import.meta.dir, "migrations/071_one_pool.sql"),
}, {
	id: "072_allowed_teams",
	path: join(import.meta.dir, "migrations/072_allowed_teams.sql"),
}, {
	id: "073_github_refusals",
	path: join(import.meta.dir, "migrations/073_github_refusals.sql"),
}, {
	id: "074_pool_runners",
	path: join(import.meta.dir, "migrations/074_pool_runners.sql"),
}, {
	id: "075_pool_size",
	path: join(import.meta.dir, "migrations/075_pool_size.sql"),
}, {
	id: "076_person_machines_revoked",
	path: join(import.meta.dir, "migrations/076_person_machines_revoked.sql"),
}, {
	id: "077_document_os_fixed",
	path: join(import.meta.dir, "migrations/077_document_os_fixed.sql"),
}, {
	id: "078_oauth",
	path: join(import.meta.dir, "migrations/078_oauth.sql"),
}, {
	id: "079_oauth_grant_acknowledged",
	path: join(import.meta.dir, "migrations/079_oauth_grant_acknowledged.sql"),
}, {
	id: "080_snapshot_pairing",
	path: join(import.meta.dir, "migrations/080_snapshot_pairing.sql"),
}, {
	id: "081_snapshot_generations",
	path: join(import.meta.dir, "migrations/081_snapshot_generations.sql"),
}, {
	id: "082_github_revocations",
	path: join(import.meta.dir, "migrations/082_github_revocations.sql"),
}, {
	id: "083_oauth_dpop",
	path: join(import.meta.dir, "migrations/083_oauth_dpop.sql"),
}, {
	id: "084_snapshot_builders",
	path: join(import.meta.dir, "migrations/084_snapshot_builders.sql"),
}, {
	id: "085_github_refusal_pending",
	path: join(import.meta.dir, "migrations/085_github_refusal_pending.sql"),
}, {
	id: "086_planner_system_instructions",
	path: join(import.meta.dir, "migrations/086_planner_system_instructions.sql"),
}, {
	id: "087_document_refs",
	path: join(import.meta.dir, "migrations/087_document_refs.sql"),
}, {
	id: "088_oauth_device_requests",
	path: join(import.meta.dir, "migrations/088_oauth_device_requests.sql"),
}, {
	id: "089_github_refusals_last",
	path: join(import.meta.dir, "migrations/089_github_refusals_last.sql"),
}, {
	id: "090_held_logins",
	path: join(import.meta.dir, "migrations/090_held_logins.sql"),
}, {
	id: "091_investigation_claim",
	path: join(import.meta.dir, "migrations/091_investigation_claim.sql"),
}, {
	id: "092_planner_unsaved",
	path: join(import.meta.dir, "migrations/092_planner_unsaved.sql"),
}, {
	id: "093_planner_system_instruction_tries",
	path: join(import.meta.dir, "migrations/093_planner_system_instruction_tries.sql"),
}, {
	id: "094_snapshot_base_asks",
	path: join(import.meta.dir, "migrations/094_snapshot_base_asks.sql"),
}, {
	id: "095_build_holds",
	path: join(import.meta.dir, "migrations/095_build_holds.sql"),
}, {
	id: "096_build_hold_options",
	path: join(import.meta.dir, "migrations/096_build_hold_options.sql"),
}, {
	id: "097_revocations_owed",
	path: join(import.meta.dir, "migrations/097_revocations_owed.sql"),
}, {
	id: "100_runner_lease_fencing",
	path: join(import.meta.dir, "migrations/100_runner_lease_fencing.sql"),
}, {
	id: "103_document_version_authors",
	path: join(import.meta.dir, "migrations/103_document_version_authors.sql"),
}, {
	id: "109_signed_out_everywhere_pending",
	path: join(import.meta.dir, "migrations/109_signed_out_everywhere_pending.sql"),
}, {
	id: "110_sign_out_generation",
	path: join(import.meta.dir, "migrations/110_sign_out_generation.sql"),
}, {
	id: "112_github_refusals_database_clock",
	path: join(import.meta.dir, "migrations/112_github_refusals_database_clock.sql"),
}, {
	id: "113_chat_queue_caller",
	path: join(import.meta.dir, "migrations/113_chat_queue_caller.sql"),
}, {
	id: "115_credential_forms",
	path: join(import.meta.dir, "migrations/115_credential_forms.sql"),
}, {
	id: "117_channel_threads",
	path: join(import.meta.dir, "migrations/117_channel_threads.sql"),
}, {
	id: "118_snapshot_base_guest",
	path: join(import.meta.dir, "migrations/118_snapshot_base_guest.sql"),
}, {
	id: "119_builder_lease_too_large",
	path: join(import.meta.dir, "migrations/119_builder_lease_too_large.sql"),
}, {
	id: "120_snapshot_collections",
	path: join(import.meta.dir, "migrations/120_snapshot_collections.sql"),
}, {
	id: "126_ai_credential_binding",
	path: join(import.meta.dir, "migrations/126_ai_credential_binding.sql"),
}, {
	id: "127_snapshot_keys",
	path: join(import.meta.dir, "migrations/127_snapshot_keys.sql"),
}, {
	id: "128_snapshot_memory",
	path: join(import.meta.dir, "migrations/128_snapshot_memory.sql"),
}, {
	id: "129_snapshot_memory_write_keys",
	path: join(import.meta.dir, "migrations/129_snapshot_memory_write_keys.sql"),
}, {
	id: "130_snapshot_base_keys",
	path: join(import.meta.dir, "migrations/130_snapshot_base_keys.sql"),
}, {
	id: "131_machine_deleted",
	path: join(import.meta.dir, "migrations/131_machine_deleted.sql"),
}, {
	id: "132_fork_copies",
	path: join(import.meta.dir, "migrations/132_fork_copies.sql"),
}, {
	id: "133_pool_vm_scale_sets",
	path: join(import.meta.dir, "migrations/133_pool_vm_scale_sets.sql"),
}, {
	id: "134_builder_lease_ended",
	path: join(import.meta.dir, "migrations/134_builder_lease_ended.sql"),
}, {
	id: "135_git_ref_generations",
	path: join(import.meta.dir, "migrations/135_git_ref_generations.sql"),
}] satisfies Migration[];

/** Navigation shipped as 002 before document slugs claimed that number on main. */
const LEGACY_MIGRATION_IDS = new Map([["002_user_navigation", "003_user_navigation"]]);

/**
 * The one pair of migrations that share a number, as both shipped before the rule: the second id
 * (the key) may come right after the first (its value), and nothing else repeats a number.
 */
const SHARED_NUMBERS = new Map([["017_experiments", "017_unanswered_decisions"]]);

/**
 * What is wrong with a list of migrations, or nothing: each id is a three-digit number and a name,
 * used once, its SQL file named for it, and each number greater than the one before (two branches
 * that took the same number would otherwise both land, and a database that applied either one would
 * be asked to apply the other out of order). `SHARED_NUMBERS` names the only pair that repeats a
 * number: its second id, right after its first.
 */
export function migrationListProblem(
	migrations: readonly { id: string; path: string }[],
): string | undefined {
	let seen = new Set<string>();
	let last = 0;
	let lastId: string | undefined;
	for (let { id, path } of migrations) {
		let number = /^(\d{3})_[a-z0-9_]+$/.exec(id)?.[1];
		if (!number) return `migration ${id} isn't named as NNN_name`;
		if (seen.has(id)) return `migration ${id} is listed twice`;
		seen.add(id);
		if (!path.replaceAll("\\", "/").endsWith(`/migrations/${id}.sql`)) {
			return `migration ${id} doesn't run ${id}.sql`;
		}
		let at = Number(number);
		if (at < last || (at === last && SHARED_NUMBERS.get(id) !== lastId)) {
			return `migration ${id} doesn't come after the number before it (${
				String(last).padStart(3, "0")
			}): give it the next free number`;
		}
		last = at;
		lastId = id;
	}
	return undefined;
}

{
	let problem = migrationListProblem(MIGRATIONS);
	if (problem) throw new Error(`chopin's migration list is wrong: ${problem}`);
}

/** Stable across deployments; it serializes migrations, not ordinary writes. */
const MIGRATION_LOCK = 2_043_237_431;

type Applied = { id: string; checksum: string };
type Expected = Migration & { source: string; checksum: string };

function checksum(source: string): string {
	return new Bun.CryptoHasher("sha256").update(source).digest("hex");
}

async function expected(): Promise<Expected[]> {
	return Promise.all(MIGRATIONS.map(async migration => {
		let source = await Bun.file(migration.path).text();
		let applySource = migration.applyPath ? await Bun.file(migration.applyPath).text() : "";
		let fingerprint = applySource || migration.checksumTag
			? `${source}\n-- ${migration.checksumTag ?? "data migration"}\n${applySource}`
			: source;
		return { ...migration, source, checksum: checksum(fingerprint) };
	}));
}

function checked(rows: Applied[], migrations: Expected[], complete: boolean): Map<string, string> {
	let known = new Map(migrations.map(migration => [migration.id, migration.checksum]));
	let applied = new Map<string, string>();
	for (let row of rows) {
		let id = LEGACY_MIGRATION_IDS.get(row.id) ?? row.id;
		let digest = known.get(id);
		if (!digest) throw new Error(`database has unknown migration ${row.id}`);
		if (digest !== row.checksum) {
			throw new Error(`migration ${row.id} changed after it was applied`);
		}
		if (applied.has(id)) throw new Error(`database has duplicate migration ${id}`);
		applied.set(id, row.checksum);
	}
	if (complete) {
		let missing = migrations.find(migration => !applied.has(migration.id));
		if (missing) throw new Error(`database is missing migration ${missing.id}`);
	}
	return applied;
}

export async function migrate(sql: SQL): Promise<void> {
	let migrations = await expected();
	await sql.begin(async transaction => {
		await transaction`SELECT pg_advisory_xact_lock(${MIGRATION_LOCK})`;
		await transaction`
			CREATE TABLE IF NOT EXISTS chopin_migrations (
				id text PRIMARY KEY,
				checksum text NOT NULL,
				applied_at timestamptz NOT NULL DEFAULT now()
			)
		`;

		let rows = await transaction<Applied[]>`SELECT id, checksum FROM chopin_migrations`;
		let applied = checked(rows, migrations, false);
		for (let migration of migrations) {
			let previous = applied.get(migration.id);
			if (previous) continue;
			await transaction.unsafe(migration.source).simple();
			await migration.apply?.(transaction);
			await transaction`
				INSERT INTO chopin_migrations (id, checksum)
				VALUES (${migration.id}, ${migration.checksum})
			`;
		}
	});
}

export async function verifyMigrations(sql: SQL): Promise<void> {
	let migrations = await expected();
	let rows = await sql<Applied[]>`SELECT id, checksum FROM chopin_migrations`;
	checked(rows, migrations, true);
}
