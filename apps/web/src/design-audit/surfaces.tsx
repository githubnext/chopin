import { AiAccountsPlate } from "./plates/ai-accounts";
import { AssistantUiPlate } from "./plates/assistant-ui";
import { ChatMediaPlate } from "./plates/chat-media";
import { EmojiPlate } from "./plates/emoji";
import { ConversationPlate } from "./plates/conversation";
import { DecisionsPlate } from "./plates/decisions";
import { DecisionsInboxPlate } from "./plates/decisions-inbox";
import { DialogsPlate } from "./plates/dialogs";
import { EmptyStatesPlate } from "./plates/empty-states";
import { ErrorsPlate } from "./plates/errors";
import { IdentityPlate } from "./plates/identity";
import { ListsPlate } from "./plates/lists";
import { LoadingStatusPlate } from "./plates/loading-status";
import { MachineSettingsPlate } from "./plates/machine-settings";
import { PlanStatePlate } from "./plates/plan-state";
import { NavigationPlate } from "./plates/navigation";
import { ResolvedCommentsPlate } from "./plates/resolved-comments";
import { RunningBuildPlate } from "./plates/running-build";
import { BuildStatusPlate } from "./plates/build-status";

/** Each plate owns a `plates/<name>.tsx` and `.css` pair; surfaces.css imports the styles. */
export function Surfaces() {
	return (
		<>
			<DialogsPlate />
			<ListsPlate />
			<NavigationPlate />
			<DecisionsInboxPlate />
			<AiAccountsPlate />
			<MachineSettingsPlate />
			<ConversationPlate />
			<RunningBuildPlate />
			<BuildStatusPlate />
			<PlanStatePlate />
			<IdentityPlate />
			<DecisionsPlate />
			<ResolvedCommentsPlate />
			<LoadingStatusPlate />
			<EmptyStatesPlate />
			<ErrorsPlate />
			<AssistantUiPlate />
			<ChatMediaPlate />
			<EmojiPlate />
		</>
	);
}
