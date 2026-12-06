import { storageConfig } from "../config";
import { createStorage } from "./registry";

let storage: ReturnType<typeof createStorage> | undefined;
try {
	storage = createStorage(storageConfig());
	await storage.migrate();
	console.log(`chopin: ${storage.driver} storage is up to date`);
} catch (err) {
	let reason = err instanceof Error ? err.message : String(err);
	console.error(`chopin: storage migration failed - ${reason}`);
	process.exitCode = 1;
} finally {
	await storage?.close().catch(() => {});
}
