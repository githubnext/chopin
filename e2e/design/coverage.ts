// An explicit, reviewable subset; the full catalogue contains illustrative static markup too.
export let specimens = [
	{ id: "typography", covers: "Fluid scale and document title role" },
	{ id: "badge", covers: "Shared neutral, success, warning and danger semantics" },
	...[
		"primary",
		"secondary",
		"ghost",
		"destructive",
		"sizes",
	].map(sample => ({
		id: `buttons-${sample}`,
		item: "buttons",
		sample,
		covers: "Real button classes: hierarchy, focus, disabled and busy states",
	})),
	{ id: "fields", covers: "Labelled input, focus, invalid, readonly, disabled and textarea" },
	{
		id: "chat",
		covers: "Real transcript, tool activity and composer pictured; every composer state scanned",
		part: ".design-audit-chat-stage",
	},
	{
		id: "machine-light",
		covers:
			"Real composer, OS chip, session strip and Build card in each phase of the machine's light",
		part: "[data-machine-light-static]",
		narrow: '[data-machine-light-sample="starting"]',
	},
	{
		id: "callouts",
		covers: "Real static editor and five authored callout variants",
		narrow: ".design-audit-document",
	},
	{ id: "code", covers: "Real plain and highlighted code previews" },
	{ id: "diff", covers: "Real patch previews, valid and invalid" },
	{
		id: "table",
		covers: "Real static editor table, its phone overflow lane and action dock",
		narrow: ".design-audit-table-states",
	},
] as const;
