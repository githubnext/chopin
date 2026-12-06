import { rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { errorLine } from "./terminal-text";

/**
 * What chopin starts and doesn't wait on: a promise, or a callback a timer or an event runs. One
 * that fails is said on stderr, as `what` failing, and chopin goes on: nothing it runs beside its
 * work rejects or throws unhandled, which would stop it, every build and Planner with it
 * (`connect`'s catch-all, for what is truly unexpected). Every such promise and callback of chopin's
 * goes through here, `later` and `every` (see background.test.ts).
 */
export function background(what: string, work: PromiseLike<unknown> | (() => unknown)): void {
	try {
		let started = typeof work === "function" ? work() : work;
		if (thenable(started)) started.then(undefined, error => failed(what, error));
	} catch (error) {
		failed(what, error);
	}
}

/** `setTimeout`, its callback run as `background` runs one. */
export function later(what: string, ms: number, run: () => unknown) {
	return setTimeout(() => background(what, run), ms);
}

/** `setInterval`, its callback run as `background` runs one. */
export function every(what: string, ms: number, run: () => unknown) {
	return setInterval(() => background(what, run), ms);
}

/**
 * `work`, waited on for at most `ms`: what it settles to, or undefined once `ms` passed first. Its
 * timer goes as soon as either happens, so a wait that is over never keeps chopin's process alive.
 */
export async function atMost<T>(work: PromiseLike<T>, ms: number): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	let over = new Promise<undefined>(resolve => {
		timer = setTimeout(() => resolve(undefined), ms);
	});
	try {
		return await Promise.race([work, over]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Removes `path`, chopin's own, where failing does no harm but to leave it: gone already is done;
 * anything else, as a file a launch still holds open on Windows (EBUSY), is said and left. Never
 * rejects; answers whether it is gone.
 */
export async function removeQuietly(path: string, recursive = false) {
	try {
		await rm(path, { force: true, recursive });
		return true;
	} catch (error) {
		return gone(path, error);
	}
}

/** `removeQuietly`, at once. */
export function removeQuietlySync(path: string, recursive = false) {
	try {
		rmSync(path, { force: true, recursive });
		return true;
	} catch (error) {
		return gone(path, error);
	}
}

function gone(path: string, error: unknown) {
	if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
	console.error(`chopin couldn't remove ${path} (${errorLine(error)}), and left it.`);
	return false;
}

function failed(what: string, error: unknown) {
	console.error(`chopin couldn't ${what} (${errorLine(error)}), and goes on.`);
}

function thenable(value: unknown): value is PromiseLike<unknown> {
	return !!value && typeof (value as { then?: unknown }).then === "function";
}
