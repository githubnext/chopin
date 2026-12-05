/**
 * Mounts widget chrome into the editor.
 *
 * Composer children run inside the Lexical context, which is what the tab strip
 * needs to read the document and portal into each node's chrome slot.
 *
 * Options reach those children through a cell rather than a closure. A realm is
 * built once, from the plugin array as it stood on the first render, so
 * anything captured in `init` is frozen at whatever it was before the document
 * had loaded. `update` runs on every render, and publishing from both is the
 * only way a later value arrives.
 */

import { addComposerChild$, realmPlugin } from "@mdxeditor/editor";

import { ChangeObserver } from "./changes-observer";
import { CommentLayer } from "./comment-layer";
import { DocumentTitlePlugin } from "./document-title-plugin";
import { GitHubHoverCards } from "./github-hover";
import { GitHubReferencesPlugin } from "./github-references";
import { MarkdownPastePlugin } from "./markdown-paste";
import { QuestionnaireObserver } from "./questionnaires";
import { RepositoryLinksPlugin } from "./repository-links";
import { ResolvedLayer } from "./resolved-layer";
import { TableChrome } from "./table/chrome";
import { ThreadObserver } from "./threads";
import { Toolbar } from "./toolbar";
import {
	BlockHandlePlugin,
	BlockKeysPlugin,
	BlockSelectionPlugin,
	CalloutPlugin,
	CardGapPlugin,
	CodeKeysPlugin,
	CodePaintPlugin,
	ColumnsPlugin,
	DecisionDeletionPlugin,
	DecoratorSelectionPlugin,
	DetailsPlugin,
	DiscardedNavigationPlugin,
	EnterPlugin,
	FigurePlugin,
	PreviewPlugin,
	ResearchDeletionPlugin,
	TabKeyPlugin,
	TabsPlugin,
} from "./widgets";
import { widgets$ } from "./widget-options";

import type { WidgetOptions } from "./widget-options";

export { widgets$ } from "./widget-options";
export type { WidgetOptions } from "./widget-options";

export const widgetsPlugin = realmPlugin<WidgetOptions>({
	init(realm, params) {
		realm.pub(widgets$, params ?? {});
		// The store is identity-stable and only ever observed, so unlike the
		// rest of the options it can be captured once.
		if (params?.questions) {
			let store = params.questions;
			realm.pub(addComposerChild$, () => <QuestionnaireObserver store={store} />);
			let threads = params.threads;
			// One lane, and one pin, for resolved decisions and resolved comments alike.
			realm.pub(addComposerChild$, () => <ResolvedLayer store={store} threads={threads} />);
		}
		if (params?.threads) {
			let store = params.threads;
			realm.pub(addComposerChild$, () => <ThreadObserver store={store} />);
			realm.pub(addComposerChild$, () => <CommentLayer store={store} />);
		}
		if (params?.changes) {
			let store = params.changes;
			realm.pub(addComposerChild$, () => <ChangeObserver store={store} />);
		}
		realm.pub(addComposerChild$, GitHubReferencesPlugin);
		realm.pub(addComposerChild$, RepositoryLinksPlugin);
		realm.pub(addComposerChild$, GitHubHoverCards);
		realm.pub(addComposerChild$, TabsPlugin);
		realm.pub(addComposerChild$, ColumnsPlugin);
		realm.pub(addComposerChild$, FigurePlugin);
		realm.pub(addComposerChild$, DetailsPlugin);
		realm.pub(addComposerChild$, DiscardedNavigationPlugin);
		realm.pub(addComposerChild$, CardGapPlugin);
		realm.pub(addComposerChild$, PreviewPlugin);
		realm.pub(addComposerChild$, CodePaintPlugin);
		realm.pub(addComposerChild$, CodeKeysPlugin);
		realm.pub(addComposerChild$, BlockKeysPlugin);
		realm.pub(addComposerChild$, BlockSelectionPlugin);
		realm.pub(addComposerChild$, BlockHandlePlugin);
		realm.pub(addComposerChild$, CalloutPlugin);
		realm.pub(addComposerChild$, DocumentTitlePlugin);
		realm.pub(addComposerChild$, EnterPlugin);
		realm.pub(addComposerChild$, TabKeyPlugin);
		realm.pub(addComposerChild$, DecoratorSelectionPlugin);
		realm.pub(addComposerChild$, ResearchDeletionPlugin);
		realm.pub(addComposerChild$, DecisionDeletionPlugin);
		realm.pub(addComposerChild$, MarkdownPastePlugin);
		// Also where `@lexical/table`'s own plugins are registered, which the
		// editor otherwise runs without.
		realm.pub(addComposerChild$, TableChrome);
		realm.pub(addComposerChild$, Toolbar);
	},
	update(realm, params) {
		realm.pub(widgets$, params ?? {});
	},
});
