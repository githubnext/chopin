const DRAIN_REPORT_MS = 30_000;

export function startExperimentSweeps(sweep: () => Promise<void>, intervalMs: number) {
	let running: Promise<void> | undefined;
	let timer = setInterval(() => {
		if (running) return;
		running = sweep().catch(error => console.error("chopin: experiment recovery failed", error))
			.finally(() => {
				running = undefined;
			});
	}, intervalMs);
	timer.unref();
	let stopping: Promise<void> | undefined;
	return (expiring?: Promise<void>) =>
		stopping ??= (async () => {
			clearInterval(timer);
			if (!running && !expiring) return;
			let waitingForExpiry = expiring !== undefined;
			let expiry = expiring?.finally(() => {
				waitingForExpiry = false;
			});
			let start = performance.now();
			let metric = () => `experiment_sweep_drain_ms=${Math.round(performance.now() - start)}`;
			let report = setInterval(() => {
				let pending = [
					running && "experiment sweep",
					waitingForExpiry && "expired machine connection cleanup",
				];
				console.warn(
					`chopin: still waiting for ${pending.filter(Boolean).join(" and ")} (${metric()})`,
				);
			}, DRAIN_REPORT_MS);
			report.unref();
			try {
				await Promise.all([running, expiry]);
			} finally {
				clearInterval(report);
				console.info(
					`chopin: experiment sweep and connection cleanup settled during shutdown (${metric()})`,
				);
			}
		})();
}
