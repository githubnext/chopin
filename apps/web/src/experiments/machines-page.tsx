import { useCallback, useLayoutEffect, useRef } from "react";
import { RestartIcon } from "@chopin/icons";
import { InlineNotice } from "@chopin/visuals/inline-notice";
import { pool as livePool, useLivePool } from "../pool-summary";
import { RunnerPool } from "./runner-pool";

import type { ReactNode } from "react";

import "./machines.css";

/** Where the Machines page's Learn more goes: how the pool runs every document's work. */
const POOL_GUIDE = "https://github.com/githubnext/chopin/blob/main/docs/chopin-cli.md#the-pool";

/**
 * The frame of /machines inside the navigation: the page title and a line under it, on the ground,
 * scrolling on its own.
 */
function MachinesFrame(
	{ children, description, title }: {
		children: ReactNode;
		description?: ReactNode;
		title: string;
	},
) {
	let heading = useRef<HTMLHeadingElement>(null);
	useLayoutEffect(() => {
		if (!document.activeElement?.closest('[role="dialog"]')) {
			heading.current?.focus({ preventScroll: true });
		}
	}, [title]);
	return (
		<div className="machines-page" data-hosted="">
			<main className="machines-main">
				<div className="machines-heading">
					<div className="machines-title">
						<div className="min-w-0">
							<h1 className="text-xl font-semibold" ref={heading} tabIndex={-1}>{title}</h1>
							{description && (
								<p className="machines-description mt-1 text-sm text-text-secondary">
									{description}
								</p>
							)}
						</div>
					</div>
				</div>
				{children}
			</main>
		</div>
	);
}

/** A failed load of the pool, in words, and whether asking again now can help. */
function poolProblem(code: string): { title: string; body: string; retry: boolean } {
	if (code === "authentication-required") {
		return {
			title: "Sign in to see the pool",
			body: "Your Chopin session has ended. Reload the page to sign in again.",
			retry: false,
		};
	}
	return {
		title: "Couldn't load the pool",
		body: "Chopin keeps trying every few seconds. Check your connection, or try again now.",
		retry: true,
	};
}

/**
 * /machines: the server's pool, which everyone reads and an operator sizes, asked for again every
 * few seconds while the page is in view. On a server with no pool, who can add machines to one.
 * Nobody pairs a machine of their own: every document's work runs on the pool.
 */
export default function MachinesPage() {
	let { loaded, pool, error } = useLivePool(true);
	let retry = useCallback(() => void livePool.load(), []);
	let problem = error ? poolProblem(error) : undefined;
	return (
		<MachinesFrame
			description={
				<>
					Your documents plan and build on shared Linux and Windows machines that Chopin starts for
					you. Operators set their size.{" "}
					<a className="machines-link" href={POOL_GUIDE} rel="noreferrer" target="_blank">
						Learn more
					</a>
				</>
			}
			title="Machines"
		>
			{problem && (
				<InlineNotice
					actions={problem.retry && (
						<button className="btn btn-xs btn-outline" onClick={retry} type="button">
							<RestartIcon aria-hidden="true" />
							Retry
						</button>
					)}
					message={problem.body}
					title={problem.title}
				/>
			)}
			{pool
				? <RunnerPool onSaved={retry} pool={pool} />
				: loaded && !error && (
					<p className="m-0 text-sm text-text-secondary">
						This Chopin server has no pool yet. Ask whoever runs it to add machines to its pool.
					</p>
				)}
			{!loaded && !error && <p className="sr-only" role="status">Loading the pool…</p>}
		</MachinesFrame>
	);
}
