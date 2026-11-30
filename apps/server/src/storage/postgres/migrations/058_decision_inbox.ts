import { sidecarOpenCards } from "../../../questions/open-cards";

import type { TransactionSQL } from "bun";

const BATCH_SIZE = 500;

type State = { channelId: string; sidecar: unknown };

function parsed(sidecar: unknown): unknown {
	if (typeof sidecar !== "string") return sidecar;
	try {
		return JSON.parse(sidecar);
	} catch {
		return undefined;
	}
}

/** Fill `open_cards` for documents saved before it existed; each commit keeps it after. */
export async function backfillOpenCards(sql: TransactionSQL): Promise<void> {
	let after = "";
	while (true) {
		let rows = await sql<State[]>`
			SELECT channel_id AS "channelId", sidecar
			FROM channel_state
			WHERE channel_id > ${after} AND unanswered_decisions > 0
			ORDER BY channel_id
			LIMIT ${BATCH_SIZE}
			FOR UPDATE
		`;
		if (rows.length === 0) return;
		for (let row of rows) {
			let cards = sidecarOpenCards(parsed(row.sidecar));
			if (cards.length === 0) continue;
			await sql`
				UPDATE channel_state
				SET open_cards = ${JSON.stringify(cards)}::text::jsonb
				WHERE channel_id = ${row.channelId}
			`;
		}
		after = rows.at(-1)!.channelId;
	}
}
