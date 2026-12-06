import { GitHubIcon } from "@chopin/icons";
import { useEffect, useState } from "react";

import {
	forgetSignedOutApps,
	signedOutApps,
	signedOutEverywhere,
	signedOutLine,
} from "./connected-apps/sign-out";
import { clearDocumentCache } from "./document-cache";
import { LocalLoginShell } from "./local-login-shell";

export function HostedLogin({ signInAgain }: { signInAgain?: "refused-since" }) {
	let href = githubLoginHref(location.pathname, location.search, location.hash);
	let [disconnected] = useState(() => signedOutLine(signedOutApps(), signedOutEverywhere()));
	// Nobody is signed in, so no document kept in this browser is anyone's to read.
	useEffect(() => void clearDocumentCache(), []);
	useEffect(forgetSignedOutApps, []);
	return (
		<LocalLoginShell>
			<p className="mt-2 text-sm text-text-secondary">
				Sign in with GitHub to open your projects and documents.
			</p>
			{signInAgain && (
				<p className="mt-4 text-sm text-text-secondary" role="status">{signInAgainLine}</p>
			)}
			{disconnected && (
				<p className="mt-4 text-sm text-text-secondary" role="status">{disconnected}</p>
			)}
			<a className="btn btn-md btn-primary mt-6 w-full" href={href}>
				<GitHubIcon />
				Continue with GitHub
			</a>
		</LocalLoginShell>
	);
}

/** Why a browser's sign-in from before wasn't kept (`Session.signInAgain`). */
export const signInAgainLine =
	"GitHub refused a sign-in of yours, and Chopin can't tell whether this one came before or after it, so sign in again.";

export function githubLoginHref(pathname: string, search = "", hash = ""): string {
	let parameters = new URLSearchParams({ return_to: `${pathname}${search}${hash}` });
	return `/auth/github?${parameters}`;
}
