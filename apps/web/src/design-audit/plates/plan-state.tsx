import { StaticPlanEditor } from "@chopin/editor/static";

import { BuildPlanButton } from "../../build-plan-button";
import { planStateBlocker } from "../../build-model";
import { PlanStateCard, PlanStateHeader, PlanStatePromptBody } from "../../plan-state";
import { planStateLook, planStatePrompt } from "../../plan-state-model";
import { AuditPlate, StateLabel } from "../frame";

import type { PlanStateView } from "@chopin/protocol/implementation";
import type { BuildPlan } from "../../build-plan-button";

let noop = () => {};
let now = Date.now();
/** Whole minutes before `now`, the one reading every age here is told from. */
let at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();
const REVISION = 14;

const DRAFT: PlanStateView = {
	state: "draft",
	reason: "Planning is writing the formal files",
	revision: REVISION,
	by: { kind: "planner" },
	at: at(3),
	seq: 3,
};
const READY: PlanStateView = {
	state: "ready",
	reason: "Spec and SPOTs are in and published",
	revision: REVISION,
	by: { kind: "planner" },
	at: at(6),
	seq: 2,
};
const CHANGED: PlanStateView = {
	...READY,
	revision: 12,
	at: at(25),
	changedSince: { readyRevision: 12, currentRevision: REVISION },
	checking: true,
};
const BY_MEMBER: PlanStateView = {
	state: "ready",
	reason: "Marked ready by @mona",
	revision: REVISION,
	by: { kind: "member", login: "mona" },
	at: at(1),
	seq: 4,
};

function build(view: PlanStateView): BuildPlan {
	let blocked = planStateBlocker(view, REVISION);
	return {
		look: { kind: "plan", ...(blocked ? { blocked } : {}) },
		tabReady: false,
		needsAgent: false,
		busy: false,
		press: noop,
		rebuild: noop,
		rebuildNeedsAgent: false,
		rebuilding: false,
		reload: noop,
	};
}

/** The document header's Build plan as the plan's state leaves it, then the Build view's card. */
function Specimen({ label, view }: { label: string; view: PlanStateView }) {
	let look = planStateLook(view, REVISION, now, true);
	return (
		<div className="design-audit-plan-state-specimen">
			<StateLabel>{label}</StateLabel>
			<div className="design-audit-plan-state-header">
				<PlanStateHeader look={look} onAction={noop} />
				<BuildPlanButton build={build(view)} canEdit onHover={noop} onOpen={noop} />
			</div>
			<PlanStateCard look={look} onAction={noop} />
		</div>
	);
}

let index = [
	"## Documents created from this one",
	"",
	"| Document | Planner | Open decisions | Build | Plan |",
	"| --- | --- | --- | --- | --- |",
	"| [Verify session tokens](https://example.com) | idle | 0 | building | ready: Spec and SPOTs are in and published |",
	"| [Verify the checkout route](https://example.com) | working | 2 | not built | draft: Planning is writing the formal files |",
	"| [Verify the cart screen](https://example.com) | idle | 1 | built | draft: changed since ready at revision 9 |",
].join("\n") + "\n";

const HELD: PlanStateView = {
	state: "draft",
	reason: "The checkout route needs a rethink",
	revision: REVISION,
	by: { kind: "member", login: "mona" },
	at: at(2),
	seq: 5,
	heldBy: { login: "mona" },
};

export function PlanStatePlate() {
	let prompt = planStatePrompt(DRAFT, "ready", REVISION);
	let convert = planStatePrompt(READY, "draft", REVISION);
	return (
		<AuditPlate
			description="A plan is a Draft or Ready, as a pull request is: Build plan waits while it is a draft, and a member can mark it ready or convert it back, each recorded in Chat. Convert to draft is greyed out while a build runs, its reason in the tooltip."
			item="plan-state"
			title="Plan state"
		>
			<div className="design-audit-plan-state">
				<Specimen label="Draft, by the Planner" view={DRAFT} />
				<Specimen label="Ready, by the Planner" view={READY} />
				<Specimen label="Changed since it was marked ready" view={CHANGED} />
				<Specimen label="Ready, by a member" view={BY_MEMBER} />
				<Specimen label="Held as a draft by a member" view={HELD} />
				<div className="design-audit-plan-state-specimen">
					<StateLabel>Ready, while a build runs</StateLabel>
					<PlanStateCard
						look={planStateLook(READY, REVISION, now, true, { stoppable: true })}
						onAction={noop}
					/>
				</div>
				<div className="design-audit-plan-state-specimen">
					<StateLabel>Mark ready</StateLabel>
					<div
						aria-labelledby="audit-plan-ready-title"
						className="design-audit-dialog"
						role="group"
					>
						<h4 id="audit-plan-ready-title">{prompt.title}</h4>
						<PlanStatePromptBody onCancel={noop} onConfirm={noop} prompt={prompt} />
					</div>
				</div>
				<div className="design-audit-plan-state-specimen">
					<StateLabel>Convert to draft, refused</StateLabel>
					<div
						aria-labelledby="audit-plan-draft-title"
						className="design-audit-dialog"
						role="group"
					>
						<h4 id="audit-plan-draft-title">{convert.title}</h4>
						<PlanStatePromptBody
							error="The plan changed meanwhile. Check the latest version, then try again."
							onCancel={noop}
							onConfirm={noop}
							prompt={convert}
						/>
					</div>
				</div>
			</div>
			<StateLabel>A fan-out document’s index</StateLabel>
			<StaticPlanEditor className="design-audit-document" source={index} />
		</AuditPlate>
	);
}
