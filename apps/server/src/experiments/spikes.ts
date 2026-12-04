import { serialize } from "@chopin/dialect/serialize";
import { z } from "zod";

import type { BlockContent, ListItem, PhrasingContent, Root } from "mdast";

/** What a spike's local agent submits; the server turns it into the report. */
export const spikeSubmissionSchema = z.object({
	headline: z.string().trim().min(1).max(100),
	findings: z.array(z.string().trim().min(1).max(600)).min(1).max(6),
	recommendation: z.string().trim().min(1).max(1200),
	images: z.array(z.string().regex(/^\/images\/[0-9a-f]{64}\.(png|jpg|jpeg|webp|gif)$/)).max(3),
}).strict();
export type SpikeSubmission = z.infer<typeof spikeSubmissionSchema>;

function paragraph(...children: PhrasingContent[]): BlockContent {
	return { type: "paragraph", children };
}

/** Agents often over-escape quotes in tool arguments; prose never needs a backslash before one. */
function unescaped(value: string): string {
	return value.replace(/\\+(["'“”‘’])/g, "$1");
}

/** Canonical report MDX: bold headline, the recommendation first, findings, then screenshots. */
export function spikeReport(input: SpikeSubmission): string {
	let items: ListItem[] = input.findings.map(finding => ({
		type: "listItem",
		spread: false,
		children: [paragraph({ type: "text", value: unescaped(finding) })],
	}));
	let root: Root = {
		type: "root",
		children: [
			paragraph({ type: "strong", children: [{ type: "text", value: unescaped(input.headline) }] }),
			paragraph(
				{ type: "strong", children: [{ type: "text", value: "Recommendation:" }] },
				{ type: "text", value: ` ${unescaped(input.recommendation)}` },
			),
			{ type: "list", ordered: false, spread: false, children: items },
			...input.images.map((url, index) =>
				paragraph({ type: "image", url, alt: `Prototype screenshot ${index + 1}` })
			),
		],
	};
	return serialize(root);
}
