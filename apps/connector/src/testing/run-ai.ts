/**
 * The AI launch Chopin hands a run in tests, which every run needs: it never runs on models of the
 * machine's (see `RunOptions.ai`).
 */
export const RUN_AI = {
	launch: async () => ({
		launch: "chopin_launch_run",
		expiresAt: Date.now() + 3_600_000,
		providers: [{
			provider: "openai" as const,
			baseUrl: "http://127.0.0.1:1/api/v1/ai/openai/v1",
			placeholder: "chopin_ai_run",
			keyVariable: "OPENAI_API_KEY",
		}],
		withheld: [],
	}),
	end: async () => {},
};
