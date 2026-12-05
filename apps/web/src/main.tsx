import { lazy, StrictMode, Suspense } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { usePointerCapabilities } from "@chopin/editor/pointer";

import { App } from "./app";
import { isDesignAuditRoute } from "./design-audit/route";
import { isDiagramGalleryRoute } from "./diagram-gallery/route";
import { startEarlyRoom } from "./early-start";
import { useFocusInput } from "./focus-input";
import { useMotionInput } from "./motion-input";
import { watchPreloadErrors } from "./preload-recovery";
import { watchScrollbarStyle } from "./scrollbars";
import { useVisualViewport } from "./viewport";

import "@fontsource-variable/inter/opsz.css";
import "@fontsource-variable/inter/opsz-italic.css";
import "@fontsource/lora/latin-400.css";

import "./theme.css";
import "@chopin/visuals/styles.css";
import "./navigation.css";
import "./phone-skeleton.css";
import "./icon-tooltip.css";
import "./local-login.css";
import "./chat/run-card.css";

let root = document.getElementById("root");
if (!root) throw new Error("missing #root");
watchScrollbarStyle();
watchPreloadErrors();
// Before the session and the shell: a document's page asks for the document now.
startEarlyRoom(location.pathname, location.search);

function Root() {
	useFocusInput();
	useMotionInput();
	useVisualViewport(root!);
	return <App />;
}

/** Every route, development pages included, mirrors the phone class into CSS. */
function PointerCapabilities() {
	usePointerCapabilities();
	return null;
}

function developmentPage(): ReactNode | Promise<ReactNode> {
	return isDesignAuditRoute(location.pathname, true)
		? import("./design-audit/page").then(({ DesignAuditPage }) => <DesignAuditPage />)
		: isDiagramGalleryRoute(location.pathname, true)
		? import("./diagram-gallery/page").then(({ DiagramGalleryPage }) => <DiagramGalleryPage />)
		: <Root />;
}

let mount = (
	value: ReactNode,
	{ IconTooltip }: typeof import("./icon-tooltip"),
	feedback?: ReactNode,
) => {
	createRoot(root).render(
		<StrictMode>
			<PointerCapabilities />
			{value}
			<IconTooltip />
			{feedback}
		</StrictMode>,
	);
};

/** The design suites' build (`VITE_DESIGN_AUDIT=on`) serves the development pages without the dev server. */
const DEVELOPMENT_PAGES = import.meta.env.DEV || import.meta.env.VITE_DESIGN_AUDIT === "on";

if (import.meta.env.DEV) {
	let Feedback = lazy(() =>
		import("agentation").then(({ Agentation }) => ({ default: Agentation })).catch(() => ({
			default: () => null,
		}))
	);
	void Promise.all([developmentPage(), import("./icon-tooltip")]).then(
		([value, tooltips]) =>
			mount(
				value,
				tooltips,
				<Suspense fallback={null}>
					<Feedback appName="Chopin" endpoint="http://127.0.0.1:4747" />
				</Suspense>,
			),
	);
} else if (DEVELOPMENT_PAGES) {
	void Promise.all([developmentPage(), import("./icon-tooltip")]).then(([value, tooltips]) =>
		mount(value, tooltips)
	);
} else {
	void import("./icon-tooltip").then(tooltips => mount(<Root />, tooltips));
}
