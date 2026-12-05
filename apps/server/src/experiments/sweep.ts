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
	return async () => {
		clearInterval(timer);
		await running;
	};
}
