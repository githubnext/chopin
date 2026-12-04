import { useCallback, useLayoutEffect, useRef } from "react";
import { RestartIcon } from "@chopin/icons";
import { InlineNotice } from "@chopin/visuals/inline-notice";
import { pool as livePool, useLivePool } from "../pool-summary";
import { RunnerPool } from "./runner-pool";

import type { ReactNode } from "react";

import "./runners.css";

/** Where the Runners page's Learn more goes: how the runners take every document's work. */
const POOL_GUIDE = "https://github.com/githubnext/chopin/blob/main/docs/chopin-cli.md#the-pool";

/**
 * The frame of /runners inside the navigation: the page title and a line under it, on the ground,
 * scrolling on its own.
 */
function RunnersFrame(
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
		<div className="runners-page" data-hosted="">
			<main className="runners-main">
				<div className="runners-heading">
					<div className="runners-title">
						<div className="min-w-0">
							<h1 className="text-xl font-semibold" ref={heading} tabIndex={-1}>{title}</h1>
							{description && (
								<p className="runners-description mt-1 text-sm text-text-secondary">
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

/** A failed load of the runners, in words, and whether asking again now can help. */
function poolProblem(code: string): { title: string; body: string; retry: boolean } {
	if (code === "authentication-required") {
		return {
			title: "Sign in to see the runners",
			body: "Your Chopin session has ended. Reload the page to sign in again.",
			retry: false,
		};
	}
	return {
		title: "Couldn't load the runners",
		body: "Chopin keeps trying every few seconds. Check your connection, or try again now.",
		retry: true,
	};
}

/**
 * /runners: the server's runners, the Linux and Windows machines of its pool, which everyone reads
 * and an operator sizes, asked for again every few seconds while the page is in view. On a server
 * with no pool, who can add runners. Nobody pairs a machine of their own: every document's work
 * runs on a runner.
 */
export default function RunnersPage() {
	let { loaded, pool, error } = useLivePool(true);
	let retry = useCallback(() => void livePool.load(), []);
	let problem = error ? poolProblem(error) : undefined;
	return (
		<RunnersFrame
			description={
				<>
					Runners are the Linux and Windows machines where chopin works for your documents. Chopin
					keeps some ready and starts more as work queues, at the size operators choose.{" "}
					<a className="runners-link" href={POOL_GUIDE} rel="noreferrer" target="_blank">
						Learn more
					</a>
				</>
			}
			title="Runners"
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
						This Chopin server has no runners yet. Ask whoever runs it to add some.
					</p>
				)}
			{!loaded && !error && <p className="sr-only" role="status">Loading the runners…</p>}
		</RunnersFrame>
	);
}
