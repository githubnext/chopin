/**
 * A comment thread, as a card beside its passage.
 *
 * Two shapes. A draft has a passage but no thread yet, so it is only a
 * composer. An open thread lists its notes and takes replies from anyone; its
 * header actions copy a link to it or resolve it. Resolving hides the thread
 * at once and is undone from a toast, so it needs no confirmation.
 *
 * Accepted and dismissed threads come only from the earlier lifecycle and are
 * never shown here: an accepted one renders through its `<Decision>`.
 */

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ArrowUpIcon, CheckIcon, ChevronIcon, EllipsisIcon, LinkIcon } from "@chopin/icons";

import { limits } from "@chopin/dialect";

import { ChopinMark } from "./chopin-mark";
import { displayName } from "./display-name";
import { Face } from "./face";
import { usePendingWork } from "./pending-work";
import { PLANNER_NAME } from "./people";
import { PRIMARY_COARSE_POINTER_QUERY } from "./pointer";

import type { KeyboardEvent, ReactNode } from "react";
import type { Comment } from "@chopin/protocol";
import type { Sent, ThreadView } from "./threads";

/** Notes past which the middle of a thread folds behind "Show N replies". */
const FOLD_AFTER = 3;

/** A time today, or a date otherwise: the shortest stamp that is still unambiguous. */
export function stamp(ts: number, now = new Date()): string {
	let date = new Date(ts * 1_000);
	if (Number.isNaN(date.getTime())) return "";
	let today = date.toDateString() === now.toDateString();
	return date.toLocaleString(
		undefined,
		today
			? { hour: "numeric", minute: "2-digit" }
			: {
				month: "short",
				day: "numeric",
				...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
			},
	);
}

/** Chat's author row: face, the handle as written (or a demo actor's name), quiet timestamp. */
export function Author(
	{ handle, textSize = "sm", ts }: {
		handle: string;
		textSize?: "xs" | "sm";
		ts?: number;
	},
) {
	let name = displayName(handle);
	return (
		<span
			className={`flex min-w-0 items-center gap-2 ${textSize === "xs" ? "text-xs" : "text-sm"}`}
		>
			<Face decorative handle={handle} size={20} titled={false} />
			<span className="min-w-0 truncate font-semibold text-text-primary" title={`@${handle}`}>
				{name}
				{name !== handle && <span className="sr-only">(@{handle})</span>}
			</span>
			{ts !== undefined && (
				<time
					className="shrink-0 text-xs text-text-quaternary tabular-nums"
					dateTime={new Date(ts * 1_000).toISOString()}
				>
					{stamp(ts)}
				</time>
			)}
		</span>
	);
}

/** Chopin's author row: Chat's mark at the note-avatar size, its name, the time. */
function ChopinAuthor({ textSize = "sm", ts }: { textSize?: "xs" | "sm"; ts?: number }) {
	return (
		<span
			className={`flex min-w-0 items-center gap-2 ${textSize === "xs" ? "text-xs" : "text-sm"}`}
		>
			<span aria-hidden="true" className="plan-comment-agent">
				<ChopinMark circle />
			</span>
			<span className="min-w-0 truncate font-semibold text-text-primary">{PLANNER_NAME}</span>
			{ts !== undefined && (
				<time
					className="shrink-0 text-xs text-text-quaternary tabular-nums"
					dateTime={new Date(ts * 1_000).toISOString()}
				>
					{stamp(ts)}
				</time>
			)}
		</span>
	);
}

/** Whoever wrote a note: a member by their face and name, or Chopin by its mark. */
export function NoteAuthor(
	{ note, textSize, ts }: { note: Comment.Note; textSize?: "xs" | "sm"; ts?: number },
) {
	return note.author === "planner"
		? <ChopinAuthor textSize={textSize} ts={ts} />
		: <Author handle={note.handle} textSize={textSize} ts={ts} />;
}

/** The address a note was sent with, drawn from `to` because the text never carries it. */
function Mention() {
	return <span className="plan-comment-mention">@{PLANNER_NAME}</span>;
}

/** One note: its author row and body. Also read back, without actions, in a resolved thread. */
export function Note({ actions, note }: { actions?: ReactNode; note: Comment.Note }) {
	return (
		<li className="plan-comment-note" data-planner={note.author === "planner" || undefined}>
			<div className="plan-comment-note-head">
				<NoteAuthor note={note} ts={note.ts} />
				{actions}
			</div>
			<p className="plan-comment-note-body">
				{note.to === "planner" && (
					<>
						<Mention />
						{" "}
					</>
				)}
				{note.text}
			</p>
		</li>
	);
}

/** Three dots that rise in turn; still under reduced motion. */
function Dots() {
	return (
		<span aria-hidden="true" className="plan-comment-dots">
			<i />
			<i />
			<i />
		</span>
	);
}

/** What the reader is told about Chopin's turn on this thread, while it runs or once it stopped. */
const OUTCOME: Record<NonNullable<ThreadView["planner"]>, string> = {
	working: `${PLANNER_NAME} is working on it`,
	stopped: `${PLANNER_NAME} stopped`,
	failed: `${PLANNER_NAME} couldn't reply`,
	off: `${PLANNER_NAME} isn't running`,
};

function PlannerStatus(
	{ onRetry, state }: {
		onRetry?: () => void | Promise<Sent>;
		state: NonNullable<ThreadView["planner"]>;
	},
) {
	let [refused, setRefused] = useState<string>();
	let retry = async () => {
		setRefused(undefined);
		let sent = await onRetry?.();
		if (sent && !sent.ok) setRefused(sent.message);
	};
	return (
		<div
			aria-live="polite"
			className="plan-comment-planner"
			data-plan-comment-planner={state}
			role="status"
		>
			{state === "working" && <Dots />}
			<span>{OUTCOME[state]}</span>
			{state === "failed" && onRetry && (
				<button
					className="plan-comment-retry"
					onClick={() => void retry()}
					type="button"
				>
					Retry
				</button>
			)}
			{state === "failed" && refused && <span>{refused}</span>}
		</div>
	);
}

/** The resolve check, always shown, and the `…` menu, revealed on hover or focus. */
function Actions({ link, onResolve }: { link?: string; onResolve?: () => void }) {
	let [menu, setMenu] = useState(false);
	let trigger = useRef<HTMLButtonElement>(null);
	let list = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!menu) return;
		list.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
		let outside = (event: PointerEvent) => {
			let target = event.target as Node;
			if (!list.current?.contains(target) && !trigger.current?.contains(target)) setMenu(false);
		};
		document.addEventListener("pointerdown", outside);
		return () => document.removeEventListener("pointerdown", outside);
	}, [menu]);

	let close = () => {
		setMenu(false);
		trigger.current?.focus();
	};

	return (
		<div className="plan-comment-actions" data-open={menu || undefined}>
			{link && (
				<span className="plan-comment-menu-anchor">
					<button
						aria-expanded={menu}
						aria-haspopup="menu"
						aria-label="More actions"
						className="plan-comment-action btn btn-icon btn-ghost"
						data-press="small"
						onClick={() => setMenu(open => !open)}
						ref={trigger}
						type="button"
					>
						<EllipsisIcon aria-hidden="true" size={16} />
					</button>
					{menu && (
						<div
							aria-label="Comment actions"
							className="plan-comment-menu"
							onKeyDown={event => {
								if (event.key !== "Escape" && event.key !== "Tab") return;
								// The card's own Escape would close it; this only closes the menu.
								if (event.key === "Escape") {
									event.preventDefault();
									event.stopPropagation();
								}
								close();
							}}
							ref={list}
							role="menu"
						>
							<button
								className="plan-comment-menu-item"
								onClick={() => {
									void navigator.clipboard?.writeText(link).catch(() => {});
									close();
								}}
								role="menuitem"
								type="button"
							>
								<LinkIcon aria-hidden="true" size={16} />
								Copy link
							</button>
						</div>
					)}
				</span>
			)}
			{onResolve && (
				<button
					aria-label="Resolve"
					className="plan-comment-action btn btn-icon btn-ghost"
					data-press="small"
					data-tooltip="Resolve"
					onClick={onResolve}
					type="button"
				>
					<CheckIcon aria-hidden="true" size={16} />
				</button>
			)}
		</div>
	);
}

/**
 * What a key does in a comment composer.
 *
 * Enter sends and Shift-Enter is a newline, the convention the chat composer
 * follows. A soft keyboard has no Shift-Enter, so on a coarse pointer Enter is a
 * newline and only the send button sends. Enter that confirms an IME candidate
 * never sends.
 */
export function composerKey(
	event: { key: string; shiftKey: boolean; isComposing: boolean; keyCode?: number },
	coarse: boolean,
): "send" | "cancel" | undefined {
	if (event.key === "Escape") return "cancel";
	if (event.key !== "Enter" || event.shiftKey || coarse) return undefined;
	if (event.isComposing || event.keyCode === 229) return undefined;
	return "send";
}

/**
 * Whether the text just typed addresses Chopin: `@chopin` as a word of its own,
 * once the next character ends it. Returns the text without the mention, and
 * where the caret belongs afterwards, or nothing when there is no mention.
 */
export function mention(
	value: string,
	caret: number,
	final = false,
): { text: string; caret: number } | undefined {
	// While typing, the word must be ended, or `@chopinesque` could never be
	// written. At send it may end the text.
	let match = (final ? /(^|\s)@chopin(?=[\s,.;:!?]|$)/i : /(^|\s)@chopin(?=[\s,.;:!?])/i)
		.exec(value);
	if (!match) return undefined;
	let start = match.index + match[1]!.length;
	let end = start + "@chopin".length;
	// The chip carries its own gap, so the space that ended the mention goes too.
	if (/\s/.test(value[end] ?? "")) end += 1;
	let text = (value.slice(0, start) + value.slice(end)).replace(/^\s+/, "");
	let removed = value.length - text.length;
	return { text, caret: Math.max(0, Math.min(text.length, caret - removed)) };
}

/**
 * Whether a comment composer holds words a reload would lose: text typed and not sent, or a send
 * whose answer has not come. The words leave the field when sent and return if the send is refused,
 * so the field alone does not say.
 */
export function composerUnsent(text: string, sending: boolean): boolean {
	return sending || text.trim() !== "";
}

/**
 * The field and its send, shared by new comments and replies.
 *
 * Its footer holds Send to Chopin and the send. A new comment shows the footer
 * always; a reply is one quiet line until it is focused or holds something,
 * then grows to reveal it. Addressing Chopin — the checkbox, or `@chopin` typed
 * as a word — puts an `@Chopin` chip at the start of the text. The chip is not
 * text and is never sent: the destination is.
 */
function Composer({
	addressed: initial = false,
	autoFocus,
	expanded,
	light,
	mode,
	onCancel,
	onSend,
	onTyping,
}: {
	/** Start with Send to Chopin ticked, and return to it after each send. */
	addressed?: boolean;
	autoFocus?: boolean;
	/** Keep Send to Chopin showing, as a sheet's pinned composer does. */
	expanded?: boolean;
	/**
	 * The machine's light on the field's edge, drawn by the app's `.machine-light` rules, while the
	 * document's machine starts for a note this person sent to Chopin here.
	 */
	light?: ThreadView["light"];
	mode: "new" | "reply";
	onCancel?: () => void;
	onSend: (text: string, to?: "planner") => void | Promise<Sent>;
	onTyping?: (writing: boolean) => void;
}) {
	let [text, setText] = useState("");
	let [sending, setSending] = useState(false);
	let [to, setTo] = useState(initial);
	let [focused, setFocused] = useState(false);
	let [coarse, setCoarse] = useState(false);
	let [indent, setIndent] = useState(0);
	let [refusal, setRefusal] = useState<string>();
	let ref = useRef<HTMLTextAreaElement>(null);
	let chip = useRef<HTMLSpanElement>(null);
	let caret = useRef<number | undefined>(undefined);
	let checkbox = useId();
	usePendingWork(composerUnsent(text, sending));

	useEffect(() => {
		setCoarse(matchMedia(PRIMARY_COARSE_POINTER_QUERY).matches);
		if (autoFocus) ref.current?.focus({ preventScroll: true });
	}, [autoFocus]);

	useLayoutEffect(() => {
		setIndent(to && chip.current ? chip.current.offsetWidth : 0);
	}, [to]);

	useLayoutEffect(() => {
		let field = ref.current;
		if (!field) return;
		field.style.height = "0px";
		let height = Math.min(field.scrollHeight, 160);
		field.style.height = `${height}px`;
		field.style.overflowY = field.scrollHeight > height ? "auto" : "hidden";
		if (caret.current !== undefined) {
			field.setSelectionRange(caret.current, caret.current);
			caret.current = undefined;
		}
	}, [text, indent]);

	// Whoever is typing stops being told about the moment this goes away, so
	// an unmount does not leave a caret blinking in somebody else's card.
	useEffect(() => () => onTyping?.(false), [onTyping]);

	let change = (value: string, at: number) => {
		let found = mention(value, at);
		if (found) {
			caret.current = found.caret;
			setTo(true);
			value = found.text;
		} else if (to) {
			value = value.replace(/^\s+/, "");
		}
		setText(value);
		setRefusal(undefined);
		onTyping?.(value.length > 0);
	};

	let send = () => {
		let typed = text.trim();
		if (!typed) return;
		// A mention that ends the text has nothing after it to end the word while typing.
		let found = mention(typed, typed.length, true);
		let value = (found?.text ?? typed).trim();
		let addressed = to || !!found;
		if (!value) {
			setText("");
			setTo(addressed);
			return;
		}
		setText("");
		setTo(initial);
		setRefusal(undefined);
		onTyping?.(false);
		let sent = onSend(value, addressed ? "planner" : undefined);
		if (sent) setSending(true);
		// Refused: put the words back, unless something new was typed meanwhile, and say why.
		void sent?.then(result => {
			if (result.ok) return;
			setRefusal(result.message);
			setText(current => current ? current : value);
			setTo(current => current || addressed);
		}).finally(() => setSending(false));
		// A clicked send disables itself and drops focus without a blur, which would leave
		// the field believing it still had focus; the field takes it back instead.
		ref.current?.focus({ preventScroll: true });
	};

	let key = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		let field = event.currentTarget;
		if (
			event.key === "Backspace" && to && field.selectionStart === 0 && field.selectionEnd === 0
		) {
			event.preventDefault();
			setTo(false);
			return;
		}
		let action = composerKey(
			{
				key: event.key,
				shiftKey: event.shiftKey,
				isComposing: event.nativeEvent.isComposing,
				keyCode: event.keyCode,
			},
			coarse,
		);
		if (action === "cancel" && onCancel) {
			event.preventDefault();
			onCancel();
		} else if (action === "send") {
			event.preventDefault();
			send();
		}
	};

	let open = expanded || mode === "new" || focused || text.length > 0 || to;
	let label = mode === "new" ? "Post comment" : "Send reply";

	return (
		<div
			className="plan-comment-composer field"
			data-light={light}
			data-mode={mode}
			data-open={open || undefined}
			onBlur={event => {
				if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
			}}
			onFocus={() => setFocused(true)}
		>
			{light && <span aria-hidden="true" className="machine-light" data-light={light} />}
			<div className="plan-comment-composer-input">
				{to && (
					<span aria-hidden="true" className="plan-comment-address-chip" ref={chip}>
						@{PLANNER_NAME}
					</span>
				)}
				<textarea
					aria-label={mode === "new" ? "Comment" : "Reply"}
					className="plan-comment-composer-field"
					maxLength={limits.MAX_NOTE}
					onChange={event => change(event.target.value, event.target.selectionStart)}
					onKeyDown={key}
					placeholder={mode === "new" ? "Add a comment" : "Reply"}
					ref={ref}
					rows={1}
					style={indent ? { textIndent: `calc(${indent}px + 0.25rem)` } : undefined}
					value={text}
				/>
			</div>
			{refusal && <p className="plan-comment-refusal" role="alert">{refusal}</p>}
			<div className="plan-comment-composer-fold">
				<div className="plan-comment-composer-footer" inert={!open || undefined}>
					<label className="plan-comment-address" htmlFor={checkbox}>
						<input
							checked={to}
							className="plan-comment-address-box choice-control"
							id={checkbox}
							onChange={event => {
								setTo(event.target.checked);
								ref.current?.focus({ preventScroll: true });
							}}
							type="checkbox"
						/>
						Send to {PLANNER_NAME}
					</label>
					<button
						aria-label={label}
						className="plan-comment-send btn btn-icon btn-primary rounded-full"
						data-press="small"
						data-tooltip="Send"
						data-tooltip-shortcut={coarse ? undefined : "↵"}
						disabled={!text.trim()}
						onClick={send}
						type="button"
					>
						<ArrowUpIcon aria-hidden="true" size={16} />
					</button>
				</div>
			</div>
		</div>
	);
}

export type ThreadCardProps = {
	view: ThreadView;
	writing?: string[];
	/** Whether durable thread actions are available to this viewer. */
	canEdit?: boolean;
	/** An address that opens this thread, for Copy link. */
	link?: string;
	onReply: (text: string, to?: "planner") => void | Promise<Sent>;
	onResolve: () => void;
	/** Sends the note Chopin's failed turn was for to Chopin again; absent where it can't be. */
	onRetry?: () => void | Promise<Sent>;
	onTyping: (writing: boolean) => void;
	onFocus: () => void;
	onBlur: () => void;
	/** Return to the list of a block's threads this one was opened from. */
	onBack?: () => void;
	backLabel?: string;
	/** In a sheet the notes scroll and the composer stays pinned beneath them. */
	sheet?: boolean;
};

export function ThreadCard({
	backLabel,
	canEdit = true,
	link,
	onBack,
	onBlur,
	onFocus,
	onReply,
	onResolve,
	onRetry,
	onTyping,
	sheet,
	view,
	writing,
}: ThreadCardProps) {
	let { thread } = view;
	let [unfolded, setUnfolded] = useState(false);
	let notes = thread.notes;
	let first = notes[0];
	let folded = notes.length > FOLD_AFTER && !unfolded;
	let rest = folded ? notes.slice(-1) : notes.slice(1);
	let hidden = notes.length - 2;

	return (
		<article
			aria-label="Comment"
			className="plan-comment-thread"
			data-focus-boundary=""
			data-plan-comment-card
			data-plan-comment-thread={thread.id}
			onBlur={onBlur}
			onFocus={onFocus}
			onMouseEnter={onFocus}
			onMouseLeave={onBlur}
		>
			{onBack && (
				<button
					className="plan-comment-back btn btn-sm btn-ghost gap-1"
					data-plan-comment-back
					onClick={onBack}
					type="button"
				>
					<ChevronIcon aria-hidden="true" className="rotate-180" size={16} />
					{backLabel}
				</button>
			)}

			<Scroll sheet={sheet}>
				<ol className="plan-comment-notes">
					{first && (
						<Note
							actions={canEdit || link
								? <Actions link={link} onResolve={canEdit ? onResolve : undefined} />
								: undefined}
							note={first}
						/>
					)}
					{folded && (
						<li>
							<button
								className="plan-comment-more"
								onClick={() => setUnfolded(true)}
								type="button"
							>
								<span aria-hidden="true" className="plan-comment-more-rule" />
								Show {hidden} {hidden === 1 ? "reply" : "replies"}
								<span aria-hidden="true" className="plan-comment-more-rule" />
							</button>
						</li>
					)}
					{rest.map(note => <Note key={note.id} note={note} />)}
				</ol>

				{view.drifted && (
					<div className="plan-comment-context" data-plan-comment-context>
						<p className="m-0 text-sm text-warning-ink">
							This passage has changed since the comment was added.
						</p>
					</div>
				)}

				{view.planner && (
					<PlannerStatus onRetry={canEdit ? onRetry : undefined} state={view.planner} />
				)}

				{writing && writing.length > 0 && (
					<p className="m-0 text-sm text-text-secondary">
						{writing.join(", ")} {writing.length === 1 ? "is" : "are"} writing…
					</p>
				)}
			</Scroll>

			{canEdit && (
				<Pinned sheet={sheet}>
					<Composer
						expanded={sheet}
						light={view.light}
						mode="reply"
						onSend={onReply}
						onTyping={onTyping}
					/>
				</Pinned>
			)}
		</article>
	);
}

/** A sheet scrolls the notes on their own, beneath a fixed header and above a pinned composer. */
function Scroll({ children, sheet }: { children: ReactNode; sheet?: boolean }) {
	return sheet ? <div className="plan-comment-thread-scroll">{children}</div> : <>{children}</>;
}

function Pinned({ children, sheet }: { children: ReactNode; sheet?: boolean }) {
	return sheet ? <div className="plan-comment-thread-compose">{children}</div> : <>{children}</>;
}

export type ThreadListProps = {
	views: ThreadView[];
	/** A sheet counts the threads in its own header row. */
	heading?: boolean;
	/** A compact sheet focuses its own grabber instead. */
	autoFocus?: boolean;
	/** The thread just left with Back; its item takes focus, even in a sheet. */
	returnTo?: string;
	/** Threads from across the document say which passage each one is about. */
	quotes?: boolean;
	onSelect: (id: string) => void;
};

/** Several threads on one block, as one stop that opens into each of them. */
export function ThreadList(
	{ autoFocus = true, heading = true, onSelect, quotes, returnTo, views }: ThreadListProps,
) {
	let list = useRef<HTMLUListElement>(null);

	useEffect(() => {
		let items = list.current;
		let item = returnTo
			? items?.querySelector<HTMLElement>(`[data-plan-comment-group-item="${returnTo}"]`)
			: undefined;
		if (item) item.focus();
		else if (autoFocus) {
			items?.querySelector<HTMLElement>("[data-plan-comment-group-item]")?.focus();
		}
		// Focus once, when the list opens; later changes to its threads leave focus where it is.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	let move = (event: KeyboardEvent<HTMLUListElement>) => {
		let items = Array.from(
			list.current?.querySelectorAll<HTMLElement>("[data-plan-comment-group-item]") ?? [],
		);
		let index = items.indexOf(document.activeElement as HTMLElement);
		let next = event.key === "ArrowDown"
			? (index + 1) % items.length
			: event.key === "ArrowUp"
			? (index - 1 + items.length) % items.length
			: event.key === "Home"
			? 0
			: event.key === "End"
			? items.length - 1
			: undefined;
		if (next === undefined || items.length === 0) return;
		event.preventDefault();
		items[next]?.focus();
	};

	return (
		<article
			aria-label="Comments"
			className="plan-comment-thread plan-comment-list"
			data-focus-boundary=""
			data-plan-comment-card
			data-plan-comment-group
		>
			{heading && <header className="plan-comment-list-head">{views.length} comments</header>}
			<ul className="plan-comment-list-items" onKeyDown={move} ref={list}>
				{views.map(view => {
					let opening = view.thread.notes[0];
					let replies = Math.max(0, view.thread.notes.length - 1);
					return (
						<li key={view.thread.id}>
							<button
								className="plan-comment-group-item"
								data-plan-comment-group-item={view.thread.id}
								onClick={() => onSelect(view.thread.id)}
								type="button"
							>
								<span className="plan-comment-note-head">
									{opening && <NoteAuthor note={opening} ts={opening.ts} />}
									{replies > 0 && (
										<span className="plan-comment-group-replies">
											{replies} {replies === 1 ? "reply" : "replies"}
										</span>
									)}
								</span>
								{quotes && view.quote.trim() && (
									<span className="plan-comment-group-quote">{view.quote}</span>
								)}
								<span className="plan-comment-group-note">{opening?.text}</span>
							</button>
						</li>
					);
				})}
			</ul>
		</article>
	);
}

export type DraftCardProps = {
	onSend: (text: string, to?: "planner") => void | Promise<Sent>;
	onCancel: () => void;
	/** False when no Planner runs here, so a new comment is not sent to Chopin by default. */
	planner?: boolean;
	sheet?: boolean;
};

/** A new comment: only the composer, with no header to say what the card already shows. */
export function DraftCard({ onCancel, onSend, planner = true, sheet }: DraftCardProps) {
	return (
		<article
			aria-label="New comment"
			className="plan-comment-thread"
			data-focus-boundary=""
			data-plan-comment-card
			data-plan-comment-draft
		>
			<Pinned sheet={sheet}>
				<Composer
					addressed={planner}
					autoFocus
					mode="new"
					onCancel={onCancel}
					onSend={onSend}
				/>
			</Pinned>
		</article>
	);
}
