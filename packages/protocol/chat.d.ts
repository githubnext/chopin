import type { ClassifiedReason } from "./agent-failure";
import type { ConversationPlan, Frame, Request } from "./index";

type KIND<K extends string> = Frame & { kind: K };

/**
 * Chat drives the agent.
 *
 * Shared, like everything else in a room: one transcript, one turn at a time.
 * A message to the agent while a turn is running is given to that turn, which
 * reads it at its next step, where the harness takes input mid-run; otherwise it
 * waits in line (`Entry.queued`) and starts a turn of its own when the ones ahead
 * of it have ended. The composer stays live even when the plan does not — a
 * turn owns the document, not Chat.
 */
export declare namespace Chat {
	export type Incoming =
		| Request<Send>
		| Request<Retry>
		| Request<EditQueued>
		| Request<CancelQueued>
		| Request<OpenThread>
		| Request<Abort>
		| Request<Wake>
		| Request<React>
		| Request<SetParticipation>
		| Request<SetModel>
		| Request<Typing>
		| Request<Pacing>
		| Request<PageAsk>;

	export type Outgoing =
		| History
		| Page
		| Message
		| Delta
		| Tool
		| State
		| Sent
		| Retried
		| Yours
		| QueuedEdited
		| QueuedCancelled
		| Removed
		| ThreadOpened
		| ThreadSummaries
		| ThreadSummaryUpdated
		| ContextState
		| CompactionState
		| InThread
		| Woke
		| Reacted
		| Reactions
		| ParticipationState
		| ModelState
		| ModelUnreadable
		| Typists;

	/** Who said something. The agent is not a member, so it is named apart. */
	export type Author =
		| { kind: "member"; handle: string }
		| { kind: "agent" }
		| { kind: "system" };

	export type ToolStatus = "running" | "done" | "failed";

	/**
	 * A file or image sent with a message, as the server keeps it. `kind` is what its bytes are:
	 * `image` for a PNG, JPEG, WebP or GIF, `file` for text. `mimeType` is the type it is served
	 * as, never the one the sender claimed, and `size` is in bytes.
	 */
	export type Attachment = {
		id: string;
		name: string;
		kind: "image" | "file";
		mimeType: string;
		size: number;
		/**
		 * What an image was before the browser sent a smaller copy of it (bytes and pixels), so
		 * the viewer can say it is shown smaller. Additive: an older browser ignores it.
		 */
		original?: { size: number; width: number; height: number };
	};

	export type ReferenceRequest =
		| { kind: "document"; channelId: string; start: number; end: number }
		| { kind: "research"; workspaceId: string; start: number; end: number }
		| CommandRequest
		| HeadingRequest
		| DecisionRequest
		| FileRequest;

	/**
	 * A mention of one of this document's own parts, by its identity and not its words: a heading
	 * by its `anchor` (its text as a lowercase slug, `-1`, `-2` after a repeat, in document order),
	 * a Decision by its id and a file of the document's repository by its path. The range holds
	 * the `@` token the person saw.
	 */
	export type HeadingRequest = { kind: "heading"; anchor: string; start: number; end: number };
	export type DecisionRequest = {
		kind: "decision";
		decisionId: string;
		start: number;
		end: number;
	};
	export type FileRequest = { kind: "file"; path: string; start: number; end: number };

	/**
	 * A command the composer's `/` list offered, run as the Planner's own: `commandKind` is the
	 * `kind` the Planner reported for it, so a name two kinds share is never run as the other. The
	 * server checks both against the commands the document's Planner reports now. The range holds
	 * its `/name` token, which opens the message.
	 */
	export type CommandRequest = {
		kind: "command";
		name: string;
		commandKind: string;
		start: number;
		end: number;
	};

	type ReferenceBase = {
		id: string;
		start: number;
		end: number;
		label: string;
		href: string;
		repositoryId: string;
		observedRevision: number;
	};

	export type DocumentReference = ReferenceBase & {
		kind: "document";
		channelId: string;
		observedSourceHash: string;
	};

	export type ResearchReference = ReferenceBase & {
		kind: "research";
		parentChannelId: string;
		workspaceId: string;
	};

	/**
	 * What a reference that names no other document carries: where its token sits and what it
	 * reads. It has no address, repository or revision of its own.
	 */
	type PointerBase = { id: string; start: number; end: number; label: string };

	/** A command, kept with the message that ran it; `label` is the `/name` token it opens with. */
	export type CommandReference = PointerBase & {
		kind: "command";
		name: string;
		commandKind: string;
	};

	/**
	 * A heading of this document, as it read when the message was sent: `label` is `@` and its
	 * text, `level` its depth (1 to 6) and `line` the line of the source it starts on. `anchor`
	 * identifies it, as `HeadingRequest` describes.
	 */
	export type HeadingReference = PointerBase & {
		kind: "heading";
		anchor: string;
		level: number;
		line: number;
	};

	/** A Decision of this document: `label` is `@` and its header, `decisionId` the record's id. */
	export type DecisionReference = PointerBase & { kind: "decision"; decisionId: string };

	/** A file of this document's repository, by its path from the root; `label` is `@` and the path. */
	export type FileReference = PointerBase & { kind: "file"; path: string };

	export type Reference =
		| DocumentReference
		| ResearchReference
		| CommandReference
		| HeadingReference
		| DecisionReference
		| FileReference;

	/** One tool call, as it appears beneath the message that made it. */
	export type Activity = {
		id: string;
		name: string;
		status: ToolStatus;
		/** Truncated and redacted; the arguments the model supplied, once its input finished. */
		args?: string;
		/**
		 * Truncated and redacted; partial output while running, final output once finished.
		 * With `error`, the failed tool's human-readable message.
		 */
		result?: string;
		/**
		 * Redacted; present, with status "failed", when the tool failed with a structured
		 * error. `code` is stable; `kind`, when present, is the name to show.
		 */
		error?: { code: string; kind?: string };
		/** Milliseconds since the epoch, set by the server when the tool's input began. */
		startedAt?: number;
		/** Present, with status "failed", when the Planner was refused permission to run the tool. */
		refused?: true;
		/** Milliseconds, once finished. */
		took?: number;
		/**
		 * Where the call goes among its entry's tool calls: how many the server had filed under the
		 * entry before it. It never changes. Absent on a call saved before it existed, which keeps
		 * its place in the stored list.
		 */
		order?: number;
		/**
		 * How many times the server has reported the call, this report included. A `chat:tool` with
		 * one carries the whole call as the server held it then, so the report of the larger one is
		 * the newer, whichever arrives first. Absent on a call saved before it existed.
		 */
		rev?: number;
	};

	/**
	 * One image in a message, stored as one of this document's own images. A browser loads it
	 * from `src` with `?document=` naming the document, which only people who can read the
	 * document are served.
	 */
	export type Image = {
		/** `/images/<sha256>.<png|jpg|webp|gif|avif|bmp|ico>`. */
		src: string;
		/** What the image shows, in words, as its source gave it; absent when it gave none. */
		alt?: string;
		caption?: string;
		/** Pixels, read from the stored image, so its frame keeps the image's shape while it loads. */
		width: number;
		height: number;
		/** The Planner or its harness made it during a turn. */
		generated?: true;
	};

	/**
	 * An image of the agent's turn that Chat could not show, in the place it would have had among
	 * the message's images. Additive: a client that does not know `Entry.refusedImages` shows the
	 * images alone.
	 */
	export type ImageRefusal = {
		/** How many of the entry's `images` come before it, from 0 to `images.length`. */
		before: number;
		/**
		 * A plain sentence that says why: it starts `Image couldn't be shown: `. Turns saved before
		 * a large image was stored as a smaller copy may say `Image too large to show (N MB, limit
		 * M MB)`.
		 */
		reason: string;
	};

	export type Entry = {
		id: string;
		author: Author;
		text: string;
		ts: number;
		/**
		 * Where the server put the entry among those of its second: entries are read by `ts`, then
		 * by `seq`. It only grows in a transcript, past every entry and snapshot (`History.seq`)
		 * before it, and an entry also in a thread has the same one in both. Absent on an entry saved
		 * before it existed, which keeps its place in the stored list among those of its second.
		 */
		seq?: number;
		/**
		 * Images the agent's turn made or showed, in order, on the turn's first message that has one.
		 * Absent on any other entry.
		 */
		images?: Image[];
		/**
		 * Images of the turn that Chat could not show, each with its reason and where it would have
		 * been, in the order of the tool result's blocks with duplicates kept. Present on the same
		 * entry as `images`, or alone on an entry that has none. Absent on any other entry.
		 */
		refusedImages?: ImageRefusal[];
		/** A system notice about a decision card; text remains its fallback. */
		decision?:
			| {
				questionnaireId: string;
				kind: "prompt";
				generation: number;
				label?: string;
				/** Stable source identity for a refreshed advisory; absent on legacy prompts. */
				sourceMessageIds?: string[];
				suggestedOptionId?: string;
			}
			| {
				questionnaireId: string;
				kind: "scoped-choice";
				threadId: string;
				proposalId: string;
				cardId: string;
				optionId: string;
				label: string;
				scope: "spike";
				generation: number;
				triggerEventId: string;
				sources: ConversationPlan.SourceRef[];
			}
			| { questionnaireId: string; kind: "activity"; label?: string; generation?: never };
		/**
		 * A system notice that a comment was sent to the Planner; text remains its fallback.
		 *
		 * `excerpt` is a short cut of the marked passage, `note` the comment as sent, and
		 * `channelId` the child document holding the thread, absent when it is this one.
		 */
		comment?: { thread: string; excerpt: string; note: string; channelId?: string };
		/**
		 * A system notice that the Planner created a top-level document; text remains its fallback.
		 * `path` is the document's address when it was created, which still opens it after a rename.
		 */
		document?: { channelId: string; title: string; path: string };
		/**
		 * A system notice about work that failed on a wait its model's provider asked for: when that
		 * wait ends, in milliseconds since the epoch, which Chat says on the reader's own clock. A
		 * client that predates it shows the text alone.
		 */
		retryAt?: number;
		/** True while the agent is still writing this one. */
		streaming?: boolean;
		tools?: Activity[];
		references?: Reference[];
		/**
		 * Images and files the sender sent with the message, in the order they were added. Everyone
		 * who can read the document reads them by `id` (see `attachmentPath`); a client that
		 * predates them ignores the field.
		 */
		attachments?: Attachment[];
		/** Present as `planner` on a member message sent to the Planner; the mention is stripped from `text`. */
		to?: "planner";
		/**
		 * On a thread's message that is also in the top-level Chat: the thread's root message id. It
		 * is a reply sent with Also send to Chat, the Planner's reply to such a message, or the notice
		 * that its turn failed. Both transcripts hold it under the same id, and it changes in both as
		 * it streams, so the top-level Chat can say where it was said and open that thread.
		 */
		fromThread?: string;
		/**
		 * On a system notice that says a Planner turn ended without finishing its reply: why, so a
		 * client can offer the way back. Absent on any other entry and on one saved before this
		 * existed, which is only its `text`.
		 */
		turnFailure?: TurnFailure;
		/**
		 * Who reacted to this message with which emoji, one item per distinct emoji in the order
		 * each was first used, with the handles in the order they reacted. Absent when nobody has.
		 * Only a member's or the Planner's message carries any.
		 */
		reactions?: Reaction[];
		/**
		 * Grows each time `reactions` changes: of two copies of the message, the one with the larger
		 * `reactionsSeq` has the newer list. Absent until someone first reacts.
		 */
		reactionsSeq?: number;
		/**
		 * On a member's message to the Planner that waited, or waits, in line for a turn of its own;
		 * absent on one that started a turn at once or was given to the turn running.
		 */
		queued?: Queued;
		/**
		 * On a member's message to the Planner given to the turn running, whose machine did not
		 * confirm taking it, or which that turn did not finish with (it failed, was stopped, or was
		 * cut off by a restart, or a server that stopped without warning had not seen it end): it may
		 * not have been read, and it is never given or started again, so nothing is read twice. Its
		 * sender can send it again.
		 */
		unconfirmed?: true;
	};

	/**
	 * Why a Planner turn ended. `error` is the model's or harness's own failure, `detail` a reason
	 * for it from Chopin's fixed set, never their words, which can echo a credential (see
	 * `@chopin/protocol/agent-failure`); `refused` a tool the turn was not allowed to run, `tool`
	 * one it needed that is not offered, `timed-out` a turn that took too long, `unreachable` an
	 * agent that could not be reached, and `dropped` the machine's connection going while it
	 * replied (the connection's to tell while the machine is away; its sender may ask again once
	 * it is back). `request` is the member message that began the turn, and `focus` the child
	 * document that was open when it was sent, so a retry is the same turn.
	 * `code` is `no-ai-account` where the session was not started because the account its AI
	 * launch is for has no AI account Chopin can use, as a message is refused with that code.
	 */
	export type TurnFailure = {
		kind: "error" | "refused" | "tool" | "timed-out" | "unreachable" | "dropped";
		detail?: ClassifiedReason;
		request?: string;
		focus?: string;
		/**
		 * `no-ai-account`: the sender has no AI account the Planner can use. `machine-didnt-start`:
		 * the message waited for its session's machine (`Queued.machine`), which didn't start, so no
		 * reply began; `detail` says why.
		 */
		code?: "no-ai-account" | "machine-didnt-start";
		/**
		 * When the wait the model's provider asked for ends, in milliseconds since the epoch: the turn
		 * fails the same way before then, so Retry waits for it. Absent on any other failure.
		 */
		retryAt?: number;
	};

	/** One emoji on a message and everyone who used it. The emoji is kept exactly as sent. */
	export type Reaction = { emoji: string; handles: string[] };

	/** Transient Planner turn state. */
	export type Turn = {
		id: string;
		handle: string;
		started: number;
		/** Index of the first transcript entry after this turn began; transient like the turn. */
		entryOffset: number;
		/**
		 * The transcript's sequence (`History.seq`) when the turn began: the turn's entries are those
		 * with a larger `seq`. A client that holds only the newest entries places the turn by it, since
		 * it cannot count from the first. Absent on earlier servers, which send every entry.
		 */
		startSeq?: number;
		/** Optional so earlier clients ignore it; milliseconds since the epoch, set by the server. */
		startedAt?: number;
		/** True after the Planner has sent non-empty prose. */
		responded: boolean;
		/**
		 * Nothing more of this turn is for people to watch: a background job's (keeping a title), or
		 * a reply whose words are all out while its after-answer check runs. Chat draws it as ended and
		 * offers no Stop for it unless a message was refused because of it. A repair step that the
		 * check starts is work again, and clears it. Absent on earlier servers.
		 */
		quiet?: boolean;
	};

	/**
	 * Shared automatic participation; direct Planner messages still work while paused. `alone` says
	 * that at most one person is in the conversation (writers with the document open, whoever spoke
	 * in the last two minutes, whoever is typing): that person's every message goes to the Planner,
	 * as if it named it. Absent means false.
	 */
	export type Participation = { enabled: boolean; paused: boolean; alone?: boolean };
	export type ParticipationState = KIND<"chat:participation"> & Participation;
	export type SetParticipation = KIND<"chat:participation"> & { paused: boolean };

	/**
	 * A model the document's agent can run, as its harness (or the client attached to the document)
	 * reports it. `id` is the exact string a turn names; `thinkingLevels` are the levels the model
	 * supports in the order to show them, absent or empty for a model with no reasoning control.
	 */
	export type ModelOption = {
		id: string;
		name: string;
		provider?: { id: string; name?: string };
		description?: string;
		thinkingLevels?: string[];
		/**
		 * What the model reads, as its client reported it: `image` where it reads images, `text`
		 * where it reads text. Absent when nothing was reported, which reads as text only: an
		 * image is sent to a model only when it says it reads them.
		 */
		inputTypes?: string[];
	};

	/** What a document's agent offers: absent entirely where its harness offers no choice. */
	export type ModelCatalog = {
		models: ModelOption[];
		/** The model, and thinking level, the agent uses until somebody chooses. */
		default?: { model: string; thinkingLevel?: string };
	};

	/**
	 * The model and thinking level somebody chose for the document's agent. A field left out means
	 * the agent's own default; an empty choice is the default of both.
	 */
	export type ModelChoice = { model?: string; thinkingLevel?: string };

	/**
	 * The document's model choice and what it can be chosen from, shared by everyone in the room:
	 * sent on join, to everyone when the choice or the catalog changes, and to the sender as the
	 * answer to `SetModel`. `catalog` is absent when nothing can be chosen, and the composer then
	 * offers no control. `choice` is the stored choice, which can name a model the catalog no longer
	 * offers, or one offered by no catalog at all (a client withdrew its models, an older one took
	 * its place); the agent then runs its default and says so in Chat, and the composer says so
	 * too. `choice` is left out, though one is stored, while what the harness offers is unknown (a
	 * remote Planner with no client attached, or one yet to report): it is neither gone nor honored.
	 * A turn that falls back for want of a catalog its client offered and never reported ends that
	 * for the client, and `choice` is then sent.
	 */
	export type ModelState = KIND<"chat:model"> & {
		catalog?: ModelCatalog;
		choice?: ModelChoice;
		/** The chosen model's catalog name, kept when the model is no longer offered. */
		modelName?: string;
		/**
		 * Present while what the harness offers is not known yet (a remote Planner with no client
		 * attached, or one that offered its models and has yet to report them), with the stored
		 * choice and its name, if any: what a composer shows while it waits for the models. It is
		 * not `choice`, which says only what a known offer honours or not. Absent once the offer is
		 * known, though it may be nothing, and for every harness that always knows. `outdated` says
		 * the document's Planner can't list the models of the AI accounts it runs on as they are now
		 * without an update, so they are not on their way.
		 */
		waiting?: { choice?: ModelChoice; modelName?: string; outdated?: true };
		/**
		 * Sent to one person only, while what the harness offers is not known: the models the
		 * document's Planner last reported for that person's own account, and when (milliseconds
		 * since the epoch). It is not `catalog`: a composer shows it marked as the last known list
		 * until a catalog arrives, and the server checks a choice against the catalog alone, so one
		 * picked from this list is saved only if the Planner offers it once it reports. Absent once
		 * the offer is known, and where no list was kept for that account.
		 */
		lastKnown?: { catalog: ModelCatalog; reportedAt: number };
		/**
		 * Sent to one person only, while what the harness offers is not known, ahead of `lastKnown`
		 * and in its place: the models that person's own AI accounts offer, as Chopin lists them
		 * itself, with no agent, the way an agent on a launch for them lists its own. Its default is
		 * the one of their list from last time, where it offers that model. It is not `catalog`
		 * either: a composer shows it marked as the models from their accounts until a catalog
		 * arrives, and a choice picked from it is checked against the catalog alone. Absent once the
		 * offer is known, and where Chopin can list nothing of their accounts.
		 */
		accounts?: { catalog: ModelCatalog };
		/**
		 * What `/` offers beyond Chopin's own commands: the commands the document's agent reports,
		 * in the order, spelling and with the duplicates it reported them. Absent where it
		 * reports none (an older client, or a harness with no commands), and the composer then
		 * offers only Chopin's own.
		 */
		commands?: CommandOption[];
	};

	/**
	 * One command the document's agent offers. `kind` says what it is, as the agent defines it:
	 * `skill` and `prompt` (a prompt template) are the ones Chopin knows. A command of any kind is
	 * run as `/name args`.
	 */
	export type CommandOption = { name: string; description?: string; kind: string };

	/**
	 * Sent to everyone in the room when a turn could not read the document's model choice, or the
	 * catalog to check it against, and so ran the agent's default (`unreadable: true`), and again
	 * when a later turn could read it (`false`). Only a change is sent; a person who joins while it
	 * holds is sent it after `History`, which ends what an earlier connection was told. The composer
	 * says so, in the words of `UNREADABLE_NOTICE`, until it ends.
	 */
	export type ModelUnreadable = KIND<"chat:model-unreadable"> & { unreadable: boolean };

	/**
	 * Choose the document's model and thinking level, from the next turn. Anyone who can write may.
	 * The server checks the choice against the catalog it reports now, and refuses one the catalog
	 * does not offer. Without a field the agent's own default applies.
	 */
	export type SetModel = KIND<"chat:model"> & ModelChoice;

	/**
	 * Ephemeral composer activity, with no draft content, for the person and document of the
	 * connection it is sent on. `active` is true from an edit and false once the sender sends, clears
	 * the draft, leaves the field or makes no edit for five seconds. While edits keep coming a report
	 * is sent at most every two seconds, the last of them carrying the latest edit. `at`, required
	 * while active, is when that edit was made in the server's milliseconds: the client places it by
	 * taking the `now` of its connection's `session:hello` as the server's time when the hello arrived,
	 * so it is never later than the edit was on the server's clock (but for the client's clock gaining
	 * since) and earlier by the hello's transit at most. The writer is shown until five seconds after
	 * `at`: a report that arrives later than that shows no one and changes nothing, and so does one
	 * whose `at` is more than a second past the server's clock (one within it counts as now).
	 * `thread` names the thread's root message when the composer is a thread's, and is absent for
	 * Chat. `seq` rises with each report a tab sends: the server keeps each connection's newest per
	 * place and ignores an older or repeated one. A report is never kept to send again on another
	 * connection. It is shown and nothing more: automatic participation reads `Pacing`.
	 */
	export type Typing = KIND<"chat:typing"> & {
		active: boolean;
		thread?: string;
		seq?: number;
		at?: number;
	};

	/**
	 * Whether the sender is writing in Chat, for automatic participation alone: who counts as alone
	 * with the Planner and when a reply waiting for silence starts. Sent by Chat's composer while
	 * automatic participation is on, with no draft content: `true` on an edit, at most every two
	 * seconds while edits keep coming, and `false` once the sender sends, leaves the field or makes
	 * no edit for two and a half seconds. Never shown.
	 */
	export type Pacing = KIND<"chat:pacing"> & { active: boolean };

	/**
	 * Someone writing in Chat (`thread` absent) or in a thread: a person whose composer says so, or
	 * the Planner while a turn there is writing its reply. `since` is when they began, in the server's
	 * milliseconds, and orders them.
	 */
	export type Typist = {
		author: { kind: "member"; handle: string } | { kind: "agent" };
		thread?: string;
		since: number;
	};

	/**
	 * Everyone writing in Chat and its threads now, but the person it is sent to: presence, never
	 * saved. Sent to everyone who can read the document when it changes, and on join after the
	 * history, empty or not, each time once a fresh check of the recipient's access allows it; a
	 * roster names a person only once a fresh check finds they can still write. Each replaces the one
	 * before. They are ordered by `generation`, which a later opening of the document's room has
	 * larger, then by `seq`, which rises with each change: an older one is ignored.
	 */
	export type Typists = KIND<"chat:typists"> & {
		generation: number;
		seq: number;
		typists: Typist[];
	};

	/**
	 * What has been said, sent on join: everything, or, to a client whose room socket asked for pages
	 * (`chatPages=1` on its address), the newest entries alone, with `more` when older ones are left
	 * out. Such a client asks for the older ones with `PageAsk`. A server that predates pages sends
	 * everything and neither field, whatever the address says.
	 */
	export type History = KIND<"chat:history"> & {
		entries: Entry[];
		/**
		 * Which messages among `entries` whose reply failed this browser's account sent, as `Yours`
		 * tells them later. An earlier server sends none, and a browser then goes by the login.
		 */
		yours?: string[];
		/** The transcript holds entries older than `entries`, which only a `PageAsk` sends. */
		more?: true;
		/**
		 * At least every entry's `seq` in `entries` and smaller than any appended after, and larger
		 * once an entry is taken out: an entry whose `seq` is at most this and that `entries` lacks
		 * had been taken out. A history with a smaller one than a history already applied is older
		 * than it. The server saves it with the transcript, so it never goes back, even across a
		 * restart whose clock is behind.
		 */
		seq?: number;
		busy: boolean;
		turn?: Turn;
		participation?: Participation;
	};

	/**
	 * Ask for the entries read before the oldest place the client has read back to: `time` and `seq`
	 * are that place (an entry's `ts` and `seq`), and `before` the id of the entry that was there,
	 * which only tells it from entries of its second that have no sequence. The place, not the entry,
	 * is the cursor: the entry may have been taken out, or moved to the end, since. At most `limit`
	 * entries (the server caps it), and every one back to `until` where that names an older entry, with
	 * a screenful before it, so a link to an old message is one ask and the message is shown with what
	 * led to it. Anyone who can read the document may. Answered with `Page`.
	 */
	export type PageAsk = KIND<"chat:page"> & {
		before: string;
		time: number;
		seq?: number;
		limit?: number;
		until?: string;
	};

	/**
	 * The entries read right before the place asked for, in the transcript's order, as the server
	 * holds them when it answers: nothing between them and that place is left out, so they join what
	 * the client holds with no gap. An entry of that second with no sequence, whose order against the
	 * place is unknown, is sent too, and the client keeps one copy. `more` says older ones remain.
	 */
	export type Page = KIND<"chat:page"> & {
		before: string;
		entries: Entry[];
		more?: true;
	};

	/** A new entry, or a finished one replacing its streaming self. */
	export type Message = KIND<"chat:message"> & { entry: Entry };

	/** Text appended to an entry still being written. */
	export type Delta = KIND<"chat:delta"> & {
		id: string;
		text: string;
		/**
		 * Where in the entry's text the piece begins. A client that already holds it, after a
		 * reconnect or a second copy, does not add it again, and keeps one that begins past its text
		 * until the text before it arrives. Absent from older servers.
		 */
		at?: number;
	};

	/** A tool call starting, or finishing. */
	export type Tool = KIND<"chat:tool"> & { entry: string; activity: Activity };

	/** Whether a turn is running, and for whom. */
	export type State = KIND<"chat:state"> & {
		busy: boolean;
		turn?: Turn;
	};

	export type Destination = "room" | "planner";

	/**
	 * Say something.
	 *
	 * To the room, always accepted. To the Planner: with no turn running and nothing waiting it
	 * starts one; while a turn runs and nothing waits it is posted at once and given to that turn,
	 * to be read at its next step, when the document's harness takes input mid-run. Otherwise it is
	 * saved, acknowledged at once and waits in line (`Entry.queued`): people's messages in the order
	 * they were sent, ahead of instructions another document's orchestration sent and of Chopin's
	 * own turns, each starting a turn of its own, as its sender's request, once the turns ahead of
	 * it have ended. A background job gives way to it. The line is saved with the transcript, so a
	 * restart or a machine that reconnects starts what waits; only a message that can no longer be
	 * read (its document archived, or its sender no longer able to edit it) is let go, and Chat
	 * says why. One given to the running turn whose machine did not confirm taking it is marked
	 * `Entry.unconfirmed` and not given again. One sent while its session's machine is being found
	 * or started (which a message to the Planner asks for) waits in line for it (`Queued.machine`).
	 * A send is refused and saves nothing with `planner-not-attached` where no machine can take it
	 * (none attached, its machine offline, or its start failed), `no-ai-account` where the sender has no
	 * AI account the Planner can use, and `queue-full` where the line is full. The same write
	 * access as starting a turn is required.
	 */
	export type Send = KIND<"chat:send"> & {
		/**
		 * The message's id, a UUIDv4 its browser chooses. Sent again with the same words to the same
		 * place, it is the same message. One that another of the document's transcripts (its Chat or
		 * a thread) already has is refused, but for a thread message's copy in Chat.
		 */
		requestId: string;
		text: string;
		to: Destination;
		references?: ReferenceRequest[];
		/**
		 * The images and files to send with the message, by the `id` the upload returned (at most
		 * the server's per-message count). The server reads each from its own record, and refuses
		 * one that is not the sender's, not from this document, already sent with another
		 * message, or a kind the destination cannot take.
		 */
		attachments?: string[];
		/**
		 * The child document open beside this Chat, by channel id. Context for the
		 * Planner only: the server resolves it against this root's children and
		 * refuses one it cannot, and the Planner's child tools recheck it again.
		 */
		focus?: string;
		/**
		 * The root message id of the thread this reply belongs to. Absent for top-level
		 * Chat messages.
		 */
		thread?: string;
		/**
		 * With `thread`: also post this reply into the top-level Chat so collaborators
		 * and the top-level Planner see it there. A reply to the Planner sent this way has the
		 * Planner's answer in both places too, streamed live, while the turn runs in the
		 * thread's session; the top-level Planner reads both later as two lines of Chat.
		 */
		alsoToChat?: boolean;
	};

	/**
	 * Run the Planner turn of a message again, after it failed: the same message, never a new one.
	 *
	 * `message` is the member message to the Planner whose turn failed. Only its sender may ask, in
	 * the top-level Chat or in the message's thread (`thread`; a reply also sent to Chat may be
	 * retried from either), while no turn is running and that failure is the latest Planner turn: no
	 * agent entry, Planner message or other failure after its notice. A failure that sending again
	 * cannot help (`refused`, `dropped`) is refused. The server takes the failed attempt out of the
	 * transcript (its failure notice and every agent entry the attempt wrote), saves that, answers
	 * with `Retried`, tells the room with `Removed`, and runs the turn for `message` as it began the
	 * first time. The agent is given the message once and nothing of the failed attempt (see
	 * `retry-turn` in the agent connection). It takes the same write access as `Send`, and is
	 * refused like it (`planner-not-attached`, `no-ai-account` or a passing trouble) and while a
	 * turn runs; nothing is held.
	 */
	export type Retry = KIND<"chat:retry"> & {
		message: string;
		/** The root message id of the thread `message` was sent in. Absent for top-level Chat. */
		thread?: string;
	};

	/** The retry is accepted: the turn of `message` is running again. */
	export type Retried = KIND<"chat:retry"> & { message: string };

	/**
	 * Messages whose reply failed and that this browser's account sent, so it may retry them
	 * (`Retry`): told to that account's own browsers alone, as each such reply fails, so Chat names
	 * no account to anyone. The account decides, never the login a message shows.
	 */
	export type Yours = KIND<"chat:yours"> & { requests: string[] };

	/**
	 * Change the words of one's own message while it waits in line (`Entry.queued` with a
	 * `position`), keeping its place. `text` is plain words, read as a message to the Planner is:
	 * a leading `@chopin` is dropped. Only its sender may, and only until its turn starts; the
	 * files sent with it stay. Answered with `QueuedEdited`; the room is sent the entry again.
	 */
	export type EditQueued = KIND<"chat:edit-queued"> & {
		message: string;
		text: string;
		/** The root message id of the thread `message` was sent in. Absent for top-level Chat. */
		thread?: string;
	};

	/** The edit is saved: the entry carries the new words. */
	export type QueuedEdited = KIND<"chat:edit-queued"> & { message: string };

	/**
	 * Take one's own message out of the line before its turn starts. It leaves the transcript for
	 * everyone (`Removed`), saved first. Only its sender may. Answered with `QueuedCancelled`.
	 */
	export type CancelQueued = KIND<"chat:cancel-queued"> & {
		message: string;
		/** The root message id of the thread `message` was sent in. Absent for top-level Chat. */
		thread?: string;
	};

	/** The message left the line and the transcript. */
	export type QueuedCancelled = KIND<"chat:cancel-queued"> & { message: string };

	/**
	 * Where a message to the Planner stands in line, on its entry. `position` is its place while it
	 * waits (1 starts next), absent once it no longer waits; `started` the second its turn began. A
	 * message that waited and neither started nor waits any more was let go, and a system entry says
	 * why. `rev` grows with every change, so of two copies of the entry the one with the larger
	 * `rev` is newer, its words included.
	 */
	export type Queued = {
		rev: number;
		position?: number;
		started?: number;
		edited?: number;
		/**
		 * While its sender's access to the document cannot be read: it waits, and no longer orders
		 * the others, until it can. Any writer may take it out.
		 */
		held?: true;
		/**
		 * It was sent while its session's machine was still being started, which a message to the
		 * Planner asks for: it waits for the Planner, starts once it runs, and ends failed, with
		 * Retry (`TurnFailure.code` `machine-didnt-start`), if the machine doesn't start or it has
		 * waited an hour. Absent on earlier servers, which refused such a message.
		 */
		machine?: true;
		/**
		 * When it began to wait for its machine, in seconds since the epoch, where that isn't when it
		 * was sent: a Retry's, selected later (`retry`). Its hour counts from then.
		 */
		waitingSince?: number;
		/**
		 * What waits is its sender's Retry of its failed reply, not the message as sent: its turn runs
		 * the message again as a Retry does, nothing of the failed attempt kept.
		 */
		retry?: true;
	};

	/**
	 * Entries that are no longer in the transcript, saved before this is sent: a failed attempt a
	 * Retry replaced. A client drops them. One that does not know the frame keeps showing them
	 * until its next `History`.
	 */
	export type Removed = KIND<"chat:removed"> & { ids: string[] };

	/** Summary of replies under a root Chat message, shown in the main transcript. */
	export type ThreadSummary = {
		rootId: string;
		replyCount: number;
		/** Unique repliers in order of first reply (members and the Planner). */
		participants: Author[];
		lastReplyTs: number;
		forkedAt: number;
	};

	/** Token usage of a Chat or thread session, reported by its harness. */
	export type ContextUsage = {
		system?: number;
		tools?: number;
		messages: number;
		inputTokens: number;
		outputTokens: number;
		cachedTokens?: number;
		totalTokens: number;
		contextWindow: number;
	};

	/** A completed context compaction in a Chat or thread transcript. */
	export type CompactionRecord = {
		id: string;
		/** Entry id immediately preceding this compaction divider; absent when before all remaining entries. */
		afterEntryId?: string;
		summary: string;
		messagesSummarized: number;
		tokensBefore?: number;
		tokensAfter?: number;
		trigger: "manual" | "auto";
		ts: number;
	};

	/** Open a thread rooted at `rootId` (readable by any viewer; `create` records the fork when editable). */
	export type OpenThread = KIND<"chat:thread"> & {
		rootId: string;
		create?: boolean;
	};

	/** Full snapshot of an opened thread, answering `OpenThread`. */
	export type ThreadOpened = KIND<"chat:thread"> & {
		rootId: string;
		root: Entry;
		forkedAt: number;
		entries: Entry[];
		/** As `History.yours`, for the thread's entries. */
		yours?: string[];
		/** As `History.seq`, for the thread's entries; absent when the thread has none yet. */
		seq?: number;
		busy: boolean;
		turn?: Turn;
		usage?: ContextUsage;
		compactions?: CompactionRecord[];
		compacting?: boolean;
	};

	/** Sent after `History` on join: summaries of threads in this document, plus top-level usage/compactions. */
	export type ThreadSummaries = KIND<"chat:threads"> & {
		summaries: ThreadSummary[];
		usage?: ContextUsage;
		compactions?: CompactionRecord[];
		compacting?: boolean;
	};

	/** Broadcast when a thread's reply count, participants or last-reply timestamp changes. */
	export type ThreadSummaryUpdated = KIND<"chat:thread-summary"> & {
		summary: ThreadSummary;
	};

	/** Latest context-window usage reported by the harness. */
	export type ContextState = KIND<"chat:context"> & {
		usage?: ContextUsage;
	};

	/** Compaction progress or completion in a session. */
	export type CompactionState =
		& KIND<"chat:compaction">
		& (
			| { status: "compacting" }
			| { status: "idle" }
			| { status: "compacted"; compaction: CompactionRecord }
		);

	/** Any live frame belonging to a specific thread rather than top-level Chat. */
	export type InThreadFrame =
		| Message
		| Delta
		| Tool
		| State
		| Removed
		| ContextState
		| CompactionState
		| Reactions;

	/** Multiplexes a thread's live frames over the room socket; older clients ignore it. */
	export type InThread = KIND<"chat:in-thread"> & {
		rootId: string;
		frame: InThreadFrame;
	};

	/**
	 * The member message is accepted by the server: in the transcript, and started, given to the
	 * running turn, or waiting in line for a turn of its own.
	 */
	export type Sent = KIND<"chat:send"> & { id: string };

	/**
	 * Stop the running turn, or withdraw the question a Planner waits on. Anyone may; the
	 * transcript records who did.
	 */
	export type Abort = KIND<"chat:abort"> & { thread?: string };

	/**
	 * Ask a machine to start the document's Planner now, as sending it a message does, without
	 * sending one. Authorized like `chat:send`: repository write access, and a document that is
	 * not archived or deleted. It changes nothing about a Planner that is attached, or whose
	 * connection dropped and whose work is kept for its return: the answer says so and the
	 * machine's own client is what resumes. It never replays a turn. It is the root document's;
	 * a child's Chat is its root's.
	 */
	export type Wake = KIND<"chat:wake">;

	/**
	 * `asked` is true when a machine that can run the Planner was asked to start it; its progress
	 * arrives as `session:planner`. When false, `why` says so: `attached` (nothing to start),
	 * `disconnected` (its machine's connection dropped; only that machine can resume it) or
	 * `held` (another account holds it) leave it as it is; `no-machine` means no machine that can
	 * run it is connected; `unavailable` means this server does not run Planners on machines.
	 */
	export type Woke = KIND<"chat:wake"> & {
		asked: boolean;
		why?: "attached" | "disconnected" | "held" | "no-machine" | "unavailable";
	};

	/**
	 * Add (`on`) or take back the sender's own reaction to a member's or the Planner's message.
	 * Anyone who can read the document may, including a reader who cannot write. Asking for what
	 * is already so changes nothing. The emoji is kept exactly as sent but must be one extended
	 * grapheme cluster of at most 64 UTF-8 bytes (the longest emoji Unicode lists is 35), and one
	 * person may hold at most 20 different reactions to a message; a message takes as many as
	 * people give it. Anything else is refused with no code, and nothing is saved or told to the
	 * room. `seq` numbers the sender's asks, rising with each, so that the answer and the broadcast
	 * of an earlier ask are told from those of a later one. `tab` names the sender's tab, which
	 * numbers its own asks: the broadcast of a numbered ask carries it, because the sequences of one
	 * person's tabs are not comparable.
	 *
	 * `thread` says the reaction was made in that thread's view, to its root or to one of its
	 * replies. A reply's reactions are told as `chat:in-thread` frames and a root's as the Chat's own,
	 * since the root is a Chat message. A reaction the Planner answers is answered in that thread, by
	 * its own session.
	 */
	export type React = KIND<"chat:react"> & {
		id: string;
		emoji: string;
		on: boolean;
		seq?: number;
		tab?: string;
		thread?: string;
	};

	/** The reaction is as asked, saved. `seq` is the ask's own. */
	export type Reacted = KIND<"chat:react"> & {
		id: string;
		emoji: string;
		on: boolean;
		seq?: number;
	};

	/**
	 * A message's reactions changed, saved first; sent to everyone with the Chat open. The list
	 * replaces the one the message had, in the order `Entry.reactions` has. `by`, `emoji` and
	 * `seq` name the ask that changed it, when that ask carried a `seq`, and `tab` the tab that
	 * made it, when that ask named one.
	 */
	export type Reactions = KIND<"chat:reactions"> & {
		id: string;
		reactions: Reaction[];
		/** The message's `reactionsSeq` with this list. */
		reactionsSeq?: number;
		by?: string;
		emoji?: string;
		seq?: number;
		tab?: string;
	};
}
