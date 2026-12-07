/**
 * Preloaded (`bun --preload`) into a server a test starts in a process of its own. The server's listener on
 * PORT binds whichever port the kernel gives it instead, and the server prints that port as
 * `test listening on <port>`, so tests running at once on one machine never ask for the same one.
 * PORT and APP_ORIGIN keep the values the test gave them; nothing else the server serves is moved.
 */
let configured = Number(process.env.PORT);
let serve = Bun.serve;
(Bun as { serve: typeof Bun.serve }).serve = ((options: Parameters<typeof Bun.serve>[0]) => {
	if (!("port" in options) || Number(options.port) !== configured) return serve(options);
	let server = serve({ ...options, port: 0 } as typeof options);
	console.log(`test listening on ${server.port}`);
	return server;
}) as typeof Bun.serve;
