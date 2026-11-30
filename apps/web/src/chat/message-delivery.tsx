/** The mark on a person's own message while only this browser has it, and the line a refused one carries. */

import { useEffect, useId, useRef, useState } from "react";
import { WarningIcon } from "@chopin/icons";

import { FAILED_LABEL, MARK_LABEL, queuedLabel, UNCONFIRMED_LABEL } from "./delivery";
import "./message-delivery.css";

import type { Chat } from "@chopin/protocol";
import type { Mark } from "./delivery";

/** Says Sending while only this browser has the message; once the server has it, there is no mark. */
export function DeliveryMark({ mark }: { mark: Mark }) {
	return <span className="chat-delivery" data-chat-delivery={mark}>{MARK_LABEL[mark]}</span>;
}

/**
 * Where a message to the Planner stands in line, at its line's end: Queued and its place while it
 * waits, then the time its turn started, and, after a long wait, when it was sent. Everyone in the
 * room reads it. Its pieces are siblings set apart by a gap and weight, never by a glyph.
 */
export function QueuedMark({ queued, sent }: { queued: Chat.Queued; sent?: number }) {
	let label = queuedLabel(queued, sent);
	if (!label) return null;
	return (
		<span
			className="chat-queued"
			data-chat-queued={queued.position !== undefined ? "waiting" : "started"}
		>
			<span aria-hidden="true" className="chat-queued-shown">
				<span className="chat-queued-state">{label.state}</span>
				{label.detail && (
					<>
						{" "}
						<span className="chat-queued-detail">{label.detail}</span>
					</>
				)}
				{label.edited && (
					<>
						{" "}
						<span className="chat-queued-edited">edited</span>
					</>
				)}
			</span>
			<span className="sr-only">{label.spoken}</span>
		</span>
	);
}

/**
 * What a message given to the running turn says when its machine did not confirm taking it: it may
 * not have been read, and is not sent again by itself. Its sender can send it again, as a new
 * message.
 */
export function UnconfirmedLine({ onSendAgain }: { onSendAgain?: () => void }) {
	return (
		<div className="chat-message-unconfirmed" data-chat-unconfirmed="">
			<p className="chat-message-unconfirmed-text">{UNCONFIRMED_LABEL}</p>
			{onSendAgain && (
				<button className="btn btn-xs btn-outline" onClick={onSendAgain} type="button">
					Send again
				</button>
			)}
		</div>
	);
}

/** What a message the server refused says on itself. Try again and Delete are in its menu. */
export function FailedLine({ reason }: { reason: string }) {
	return (
		<div className="chat-message-failed" data-chat-failed="" role="status">
			<WarningIcon
				aria-hidden="true"
				className="chat-message-failed-icon icon-first-line"
				size={14}
			/>
			<p className="chat-message-failed-text">
				<span className="chat-message-failed-title">{FAILED_LABEL}.</span> {reason}
			</p>
		</div>
	);
}

/**
 * One's own message waiting in line, opened for its words to be changed in place: Save sends the
 * new words and keeps its place, Cancel (or Escape) leaves it as it was. Enter saves, Shift+Enter
 * starts a new line.
 */
export function QueuedEditor(
	{ text, onSave, onCancel }: {
		text: string;
		onSave: (text: string) => Promise<void>;
		onCancel: () => void;
	},
) {
	let [value, setValue] = useState(text);
	let [saving, setSaving] = useState(false);
	let [error, setError] = useState<string>();
	let field = useRef<HTMLTextAreaElement>(null);
	let errorId = useId();
	useEffect(() => {
		let element = field.current;
		if (!element) return;
		element.focus();
		element.setSelectionRange(element.value.length, element.value.length);
	}, []);
	let save = () => {
		if (saving || !value.trim()) return;
		if (value === text) return onCancel();
		setSaving(true);
		setError(undefined);
		onSave(value).catch((err: Error) => {
			setSaving(false);
			setError(err.message || "Couldn't save the message.");
		});
	};
	return (
		<div className="chat-queued-editor" data-chat-queued-editor="">
			<textarea
				aria-describedby={error ? errorId : undefined}
				aria-invalid={error ? true : undefined}
				aria-label="Edit your queued message"
				className="field chat-queued-editor-field"
				disabled={saving}
				onChange={event => setValue(event.target.value)}
				onKeyDown={event => {
					if (event.key === "Escape") {
						event.preventDefault();
						onCancel();
					} else if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
						event.preventDefault();
						save();
					}
				}}
				ref={field}
				rows={Math.min(8, Math.max(2, value.split("\n").length))}
				value={value}
			/>
			{error && (
				<p className="chat-queued-editor-error" id={errorId} role="alert">
					{error}
				</p>
			)}
			<div className="chat-queued-editor-actions">
				<button className="btn btn-sm btn-ghost" disabled={saving} onClick={onCancel} type="button">
					Cancel
				</button>
				<button
					className="btn btn-sm btn-primary"
					disabled={saving || !value.trim()}
					onClick={save}
					type="button"
				>
					Save
				</button>
			</div>
		</div>
	);
}
