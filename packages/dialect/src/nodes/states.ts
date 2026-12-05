/**
 * Every node state the dialect keeps, by key.
 *
 * A node that arrives through Yjs holds its state as raw values until something reads them with
 * their config. Lexical's Yjs binding writes only read state when it writes a node anew, which it
 * does whenever the node moves, so a client has to read a node's state before moving it or the
 * move drops it for everyone else. This is what it reads with.
 */

import { calloutFoldState } from "./callout-fold";
import { labelState, titleState, typeState } from "./containers";
import {
	altState,
	identifierState,
	imageWidthState,
	inlineState,
	languageState,
	metaState,
	srcState,
} from "./content";
import { decisionState } from "./decision";
import { summaryState } from "./details";
import { experimentDecisionState, experimentState, viewState } from "./experiment";
import { idState } from "./identity";
import { questionnaireState } from "./questionnaire";
import { alignState } from "./table";

import type { AnyStateConfig } from "lexical";

export const PLAN_STATES: ReadonlyMap<string, AnyStateConfig> = new Map(
	[
		idState,
		labelState,
		typeState,
		titleState,
		calloutFoldState,
		languageState,
		metaState,
		inlineState,
		srcState,
		altState,
		imageWidthState,
		identifierState,
		summaryState,
		alignState,
		questionnaireState,
		decisionState,
		experimentState,
		viewState,
		experimentDecisionState,
	].map((config): [string, AnyStateConfig] => [config.key, config]),
);
