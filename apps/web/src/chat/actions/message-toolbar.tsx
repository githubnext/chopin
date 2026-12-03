import {
	cloneElement,
	lazy,
	memo,
	Suspense,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import {
	CloseIcon,
	EllipsisVerticalIcon,
	MessageIcon,
	PencilIcon,
	ReactionAddIcon,
	RestartIcon,
} from "@chopin/icons";

import { MessageActions } from "@/components/assistant-ui/elements/message-actions";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { usePopoverDismissal } from "@chopin/editor/popover-dismissal";
import { useMenuDismissal } from "../../menu-dismissal";
import { LongPress } from "../long-press";
import { QUICK_REACTIONS } from "../reactions";
import { AIM_REST_MS, keepsHeadingForBar, leavesTowardsBar } from "./toolbar-aim";
import { useCopyToClipboard } from "./use-copy-to-clipboard";

import "./message-actions.css";

import type { MessageActionItem } from "@/components/assistant-ui/elements/message-actions";
import type { Bar, Point } from "./toolbar-aim";
import type { CSSProperties, KeyboardEvent, RefObject } from "react";

export let COPIED_MS = 1500;

// The picker, its styles and its catalogue load the first time someone opens one.
const EmojiPicker = lazy(() =>
	import("./emoji-picker").then(module => ({ default: module.EmojiPicker }))
);

const TOOLBAR_MARGIN = 8;
const SHEET_WIDTH = 600;

type Which = "markdown" | "plain";

export type ToolbarActions = {
	plain: () => string;
	react: (emoji: string, on: boolean) => void;
	delete: () => void;
	retry: () => void;
	thread: () => void;
	/** Opens one's own message waiting in line for its words to be changed. */
	edit: () => void;
	/** Takes one's own message out of the line. */
	cancel: () => void;
};

export type MessageToolbarProps = {
	host: RefObject<HTMLElement | null>;
	markdown: string;
	reacted: ReadonlySet<string>;
	reactable: boolean;
	canDelete: boolean;
	canRetry: boolean;
	/** One's own message waiting in line: Edit and Remove from queue. */
	canEdit?: boolean;
	canCancel?: boolean;
	actions: RefObject<ToolbarActions>;
	/** Set to what opens this message's emoji picker, for the add-reaction pill under it. */
	openPicker: RefObject<(() => void) | undefined>;
	/** The message's id, when Reply in thread can open or start its thread. */
	thread?: string;
};

function sameToolbar(before: MessageToolbarProps, after: MessageToolbarProps): boolean {
	return before.host === after.host && before.markdown === after.markdown
		&& before.reactable === after.reactable
		&& before.canDelete === after.canDelete && before.canRetry === after.canRetry
		&& before.canEdit === after.canEdit && before.canCancel === after.canCancel
		&& before.openPicker === after.openPicker && before.thread === after.thread
		&& before.actions === after.actions && before.reacted.size === after.reacted.size
		&& [...before.reacted].every(emoji => after.reacted.has(emoji));
}

function useAnchored(
	open: boolean,
	anchor: RefObject<HTMLElement | null>,
	panel: RefObject<HTMLElement | null>,
) {
	let [position, setPosition] = useState<CSSProperties>();
	useLayoutEffect(() => {
		let element = panel.current;
		if (!open || !element) {
			setPosition(undefined);
			return;
		}
		let margin = 8;
		let gap = 4;
		let place = () => {
			// A phone's picker is a sheet along the bottom edge, as Slack's is.
			if (window.innerWidth <= SHEET_WIDTH) {
				setPosition(current =>
					current?.bottom === 0 ? current : { left: 0, right: 0, bottom: 0, visibility: "visible" }
				);
				return;
			}
			let box = anchor.current?.getBoundingClientRect();
			if (!box) return;
			let width = element.offsetWidth;
			let height = element.offsetHeight;
			let below = box.bottom + gap;
			let above = box.top - gap - height;
			let top = below + height + margin <= window.innerHeight
				? below
				: above >= margin
				? above
				: Math.max(margin, Math.min(below, window.innerHeight - margin - height));
			let wanted = box.right - width;
			let left = Math.max(margin, Math.min(wanted, window.innerWidth - width - margin));
			// It grows from the corner at its button: the top end below it, the bottom end above it.
			let transformOrigin = top === below ? "right top" : "right bottom";
			setPosition(current =>
				current?.left === left && current.top === top
					&& current.transformOrigin === transformOrigin
					? current
					: { left, top, transformOrigin, visibility: "visible" }
			);
		};
		place();
		let observer = new ResizeObserver(place);
		observer.observe(element);
		window.addEventListener("resize", place);
		return () => {
			observer.disconnect();
			window.removeEventListener("resize", place);
		};
	}, [open, anchor, panel]);
	return position;
}

function pointOf(event: PointerEvent): Point {
	return { x: event.clientX, y: event.clientY };
}

function useToolbarAim(host: RefObject<HTMLElement | null>) {
	useEffect(() => {
		let element = host.current;
		if (!element) return;
		let lastInside: Point | undefined;
		let heading: { bar: Bar; at: Point } | undefined;
		let crossed: Element | undefined;
		let restTimer = 0;
		let uncross = () => {
			crossed?.removeAttribute("data-chat-crossed");
			crossed = undefined;
		};
		let rowAt = (target: EventTarget | null) => {
			if (!(target instanceof Element)) return null;
			let head = target.closest("[data-chat-head]");
			return head ? head.nextElementSibling : target.closest(".chat-message-body");
		};
		let cross = (target: EventTarget | null) => {
			let row = rowAt(target);
			if (row === crossed) return;
			uncross();
			if (!row || row === element) return;
			crossed = row;
			crossed.setAttribute("data-chat-crossed", "");
		};
		let stop = () => {
			clearTimeout(restTimer);
			window.removeEventListener("pointermove", follow);
			window.removeEventListener("pointerdown", stop);
			heading = undefined;
			uncross();
			element.removeAttribute("data-chat-aiming");
		};
		let rest = () => {
			clearTimeout(restTimer);
			restTimer = window.setTimeout(stop, AIM_REST_MS);
		};
		let follow = (event: PointerEvent) => {
			if (!heading) return;
			let next = pointOf(event);
			if (!keepsHeadingForBar(heading.bar, heading.at, next)) return stop();
			heading.at = next;
			cross(event.target);
			rest();
		};
		let track = (event: PointerEvent) => {
			lastInside = pointOf(event);
		};
		let leave = (event: PointerEvent) => {
			let from = lastInside;
			lastInside = undefined;
			let leftAt = pointOf(event);
			if (event.pointerType !== "mouse" || !from || leftAt.y >= from.y) return;
			let toolbar = element.querySelector(":scope > .chat-toolbar-slot > .chat-message-toolbar");
			if (!toolbar) return;
			let bar = toolbar.getBoundingClientRect();
			if (bar.width === 0 || !leavesTowardsBar(bar, from, leftAt)) return;
			heading = { bar, at: leftAt };
			element.setAttribute("data-chat-aiming", "");
			cross(event.relatedTarget);
			window.addEventListener("pointermove", follow, { passive: true });
			window.addEventListener("pointerdown", stop, { passive: true });
			rest();
		};
		element.addEventListener("pointermove", track);
		element.addEventListener("pointerleave", leave);
		element.addEventListener("pointerenter", stop);
		return () => {
			stop();
			element.removeEventListener("pointermove", track);
			element.removeEventListener("pointerleave", leave);
			element.removeEventListener("pointerenter", stop);
		};
	}, [host]);
}

function CopyMenuIcon({ copied }: { copied: boolean }) {
	return (
		<MessageActions
			copied={copied}
			renderCopy={icons => (
				<span
					aria-hidden="true"
					className="chat-copy-swap inline-grid place-items-center"
					data-copied={copied || undefined}
				>
					{icons}
				</span>
			)}
		/>
	);
}

export let MessageToolbar = memo(function MessageToolbar(
	{
		actions,
		canCancel = false,
		canDelete,
		canEdit = false,
		canRetry,
		host,
		markdown,
		openPicker,
		reactable,
		reacted,
		thread,
	}: MessageToolbarProps,
) {
	let pickerId = useId();
	let addButton = useRef<HTMLButtonElement>(null);
	let moreButton = useRef<HTMLButtonElement>(null);
	let picker = useRef<HTMLDivElement>(null);
	let [active, setActive] = useState(0);
	let [menuOpen, setMenuOpen] = useState(false);
	let [pickerOpen, setPickerOpen] = useState(false);
	let [pinned, setPinned] = useState(false);
	let [copying, setCopying] = useState<Which>();
	let { isCopied, isFailed, copyToClipboard } = useCopyToClipboard({ copiedDuration: COPIED_MS });
	let engaged = pinned || menuOpen || pickerOpen || isCopied || isFailed;

	useToolbarAim(host);
	let pickerPosition = useAnchored(pickerOpen, addButton, picker);
	let pickerPlaced = !!pickerPosition;
	let closePicker = (restoreFocus = false) => {
		setPickerOpen(false);
		if (restoreFocus) addButton.current?.focus();
	};
	useMenuDismissal(pickerOpen, [addButton, picker], closePicker);
	// Focus that lands on this message's own transcript (a press in the message, as the messages are a
	// region the keyboard reaches) goes to nothing else, so it keeps the bar; a press elsewhere does not.
	usePopoverDismissal(
		pinned && !menuOpen && !pickerOpen,
		(target, event) =>
			!!host.current?.contains(target) || !!picker.current?.contains(target)
			|| (event.type === "focusin" && target === host.current?.closest("[data-chat-scroll]")),
		() => setPinned(false),
	);

	useEffect(() => {
		let element = host.current;
		if (!element) return;
		// The transcript says that one of its messages is engaged, so the others give way to it without
		// the stylesheet asking every message of the transcript which one it is.
		let view = element.closest<HTMLElement>("[data-chat-scroll]");
		let mark = () =>
			view?.toggleAttribute("data-chat-engaging", !!view.querySelector("[data-chat-engaged]"));
		element.toggleAttribute("data-chat-engaged", engaged);
		if (engaged || view?.hasAttribute("data-chat-engaging")) mark();
		return () => {
			element.removeAttribute("data-chat-engaged");
			if (view?.hasAttribute("data-chat-engaging")) mark();
		};
	}, [host, engaged]);

	useEffect(() => {
		openPicker.current = () => {
			setMenuOpen(false);
			setPickerOpen(true);
		};
		return () => {
			openPicker.current = undefined;
		};
	}, [openPicker]);

	useEffect(() => {
		if (!pinned) return;
		let bar = host.current?.querySelector<HTMLElement>(".chat-message-toolbar");
		let view = bar?.closest<HTMLElement>("[data-chat-scroll]");
		if (!bar || !view) return;
		let box = bar.getBoundingClientRect();
		let frame = view.getBoundingClientRect();
		// On a phone the transcript runs under the top bar, and its scroll padding is the bar's height.
		let top = frame.top + (parseFloat(getComputedStyle(view).scrollPaddingTop) || 0);
		if (box.top < top || box.bottom > frame.bottom) {
			view.scrollTop += box.top - top - TOOLBAR_MARGIN;
		}
	}, [host, pinned]);

	useEffect(() => {
		if (pickerPlaced) picker.current?.querySelector("input")?.focus();
	}, [pickerPlaced]);

	let was = useRef(false);
	useEffect(() => {
		if (was.current && !isCopied && !isFailed) {
			let restore = !!document.activeElement?.closest(".chat-message-menu");
			setMenuOpen(false);
			setPinned(false);
			if (restore) moreButton.current?.focus();
		}
		was.current = isCopied;
	}, [isCopied, isFailed]);

	useEffect(() => {
		let element = host.current;
		if (!element) return;
		let suppress = false;
		let press = new LongPress(() => setPinned(true));
		let down = (event: PointerEvent) => {
			if (event.pointerType === "touch") press.start(event.clientX, event.clientY);
		};
		let moved = (event: PointerEvent) => press.move(event.clientX, event.clientY);
		let up = () => {
			if (press.end()) {
				suppress = true;
				setTimeout(() => suppress = false, 500);
			}
		};
		let click = (event: MouseEvent) => {
			if (!suppress) return;
			suppress = false;
			event.preventDefault();
			event.stopPropagation();
		};
		let contextMenu = (event: Event) => {
			if (matchMedia("(hover: none)").matches) event.preventDefault();
		};
		element.addEventListener("pointerdown", down);
		element.addEventListener("pointermove", moved);
		element.addEventListener("pointerup", up);
		element.addEventListener("pointercancel", up);
		element.addEventListener("click", click, true);
		element.addEventListener("contextmenu", contextMenu);
		return () => {
			press.cancel();
			element.removeEventListener("pointerdown", down);
			element.removeEventListener("pointermove", moved);
			element.removeEventListener("pointerup", up);
			element.removeEventListener("pointercancel", up);
			element.removeEventListener("click", click, true);
			element.removeEventListener("contextmenu", contextMenu);
		};
	}, [host]);

	let reply = reactable ? QUICK_REACTIONS.length + 1 : 0;
	let count = reply + (thread ? 1 : 0) + 1;
	let tab = (index: number) => Math.min(active, count - 1) === index ? 0 : -1;
	let toolbarKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		let step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
		let target = event.key === "Home" ? 0 : event.key === "End" ? count - 1 : undefined;
		if (!step && target === undefined) return;
		let buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("button")];
		let current = buttons.indexOf(document.activeElement as HTMLButtonElement);
		if (current < 0) return;
		event.preventDefault();
		let next = target ?? (current + step + buttons.length) % buttons.length;
		setActive(next);
		buttons[next]?.focus();
	};

	let copy = (which: Which) => {
		setCopying(which);
		copyToClipboard(which === "markdown" ? markdown : actions.current.plain());
	};
	// Tab moves through the picker's field, tabs, grid and skin tone, and closes it past either end.
	let pickerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "Tab") return;
		let stops = [
			...event.currentTarget.querySelectorAll<HTMLElement>(
				"input, button[tabindex='0'], button:not([tabindex])",
			),
		];
		let at = stops.indexOf(document.activeElement as HTMLElement);
		if (at === -1 || (event.shiftKey ? at === 0 : at === stops.length - 1)) closePicker();
	};

	let items: MessageActionItem[] = reactable
		? [
			...QUICK_REACTIONS.map((item, index): MessageActionItem => ({
				key: item.emoji,
				label: item.label,
				pressed: reacted.has(item.emoji),
				onClick: () => {
					actions.current.react(item.emoji, !reacted.has(item.emoji));
					setPinned(false);
				},
				buttonProps: {
					"data-tooltip": item.label,
					"data-tooltip-verbatim": "",
					onFocus: () => setActive(index),
					tabIndex: tab(index),
				} as MessageActionItem["buttonProps"],
				children: <span aria-hidden="true" className="message-actions-emoji">{item.emoji}</span>,
			})),
			{
				key: "add-reaction",
				label: "Add reaction",
				onClick: () => {
					setMenuOpen(false);
					setPickerOpen(open => !open);
				},
				buttonProps: {
					"aria-controls": pickerOpen ? pickerId : undefined,
					"aria-expanded": pickerOpen,
					"aria-haspopup": "dialog",
					"data-tooltip": "Add reaction",
					onFocus: () => setActive(QUICK_REACTIONS.length),
					ref: addButton,
					tabIndex: tab(QUICK_REACTIONS.length),
				} as MessageActionItem["buttonProps"],
				children: <ReactionAddIcon aria-hidden="true" />,
			},
		]
		: [];
	if (thread) {
		items.push({
			key: "thread",
			label: "Reply in thread",
			onClick: () => {
				setPinned(false);
				actions.current.thread();
			},
			buttonProps: {
				"data-thread-trigger": thread,
				"data-tooltip": "Reply in thread",
				onFocus: () => setActive(reply),
				tabIndex: tab(reply),
			} as MessageActionItem["buttonProps"],
			children: <MessageIcon aria-hidden="true" />,
		});
	}

	return (
		<>
			<DropdownMenu
				modal={false}
				onOpenChange={(next, details) => {
					if (next) {
						setPickerOpen(false);
						setCopying(undefined);
					} else if (details.reason === "outside-press") {
						setPinned(false);
					}
					setMenuOpen(next);
				}}
				open={menuOpen}
			>
				<div className="chat-toolbar-slot">
					<MessageActions
						aria-label="Reactions and actions"
						aria-orientation="horizontal"
						className="chat-message-toolbar"
						items={items}
						moreProps={{
							"aria-label": "Message actions",
							"data-tooltip": "Message actions",
							onFocus: () => setActive(count - 1),
							ref: moreButton,
							tabIndex: tab(count - 1),
						} as Record<string, unknown>}
						onKeyDown={toolbarKeyDown}
						renderMore={button => (
							<DropdownMenuTrigger
								render={cloneElement(button, {}, <EllipsisVerticalIcon aria-hidden="true" />)}
								tabIndex={tab(count - 1)}
							/>
						)}
						role="toolbar"
					/>
				</div>
				{menuOpen && (
					<DropdownMenuContent
						align="end"
						aria-label="Message actions"
						className="chat-message-menu w-max"
					>
						<DropdownMenuItem closeOnClick={false} onClick={() => copy("markdown")}>
							<CopyMenuIcon copied={isCopied && copying === "markdown"} />
							{isCopied && copying === "markdown"
								? "Copied"
								: isFailed && copying === "markdown"
								? "Couldn't copy"
								: "Copy"}
						</DropdownMenuItem>
						<DropdownMenuItem closeOnClick={false} onClick={() => copy("plain")}>
							<CopyMenuIcon copied={isCopied && copying === "plain"} />
							{isCopied && copying === "plain"
								? "Copied"
								: isFailed && copying === "plain"
								? "Couldn't copy"
								: "Copy as plain text"}
						</DropdownMenuItem>
						{canRetry && (
							<DropdownMenuItem
								onClick={() => {
									setPinned(false);
									actions.current.retry();
								}}
							>
								<RestartIcon aria-hidden="true" />
								Try again
							</DropdownMenuItem>
						)}
						{canEdit && (
							<DropdownMenuItem
								onClick={() => {
									setPinned(false);
									actions.current.edit();
								}}
							>
								<PencilIcon aria-hidden="true" />
								Edit
							</DropdownMenuItem>
						)}
						{canCancel && <DropdownMenuSeparator />}
						{canCancel && (
							<DropdownMenuItem
								onClick={() => {
									setPinned(false);
									actions.current.cancel();
								}}
								variant="destructive"
							>
								<CloseIcon aria-hidden="true" />
								Remove from queue
							</DropdownMenuItem>
						)}
						{canDelete && <DropdownMenuSeparator />}
						{canDelete && (
							<DropdownMenuItem
								onClick={() => {
									setPinned(false);
									actions.current.delete();
								}}
								variant="destructive"
							>
								<CloseIcon aria-hidden="true" />
								Delete
							</DropdownMenuItem>
						)}
					</DropdownMenuContent>
				)}
			</DropdownMenu>
			<span aria-atomic="true" aria-live="polite" className="sr-only" role="status">
				{isCopied ? "Copied" : isFailed ? "Couldn't copy" : ""}
			</span>
			{pickerOpen && createPortal(
				<div
					className="chat-message-picker"
					data-sheet={pickerPosition?.bottom === 0 ? "" : undefined}
					onKeyDownCapture={pickerKeyDown}
					ref={picker}
					style={pickerPosition ?? { visibility: "hidden" }}
				>
					<Suspense fallback={<p className="sr-only" role="status">Loading emoji</p>}>
						<EmojiPicker
							id={pickerId}
							onPick={emoji => {
								actions.current.react(emoji, true);
								closePicker(true);
								setPinned(false);
							}}
						/>
					</Suspense>
				</div>,
				document.body,
			)}
		</>
	);
}, sameToolbar);
