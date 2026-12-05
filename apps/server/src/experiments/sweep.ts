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
	return () =>
		stopping ??= (async () => {
			clearInterval(timer);
			if (!running) return;
			let start = performance.now();
			let metric = () => `experiment_sweep_drain_ms=${Math.round(performance.now() - start)}`;
			let report = setInterval(() => {
				console.warn(
					`chopin: still waiting for the experiment sweep and its cleanup (${metric()})`,
				);
			}, DRAIN_REPORT_MS);
			report.unref();
			try {
				await running;
			} finally {
				clearInterval(report);
				console.info(`chopin: experiment sweep finished during shutdown (${metric()})`);
			}
		})();
}
