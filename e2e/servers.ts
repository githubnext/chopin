/**
 * Where the servers under test live.
 *
 * Shared by the config and the database-backed test fixtures.
 */

import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { e2ePort } from "./ports";

export const HOST = "127.0.0.1";

/**
 * Clear of 8787, which `bun run dev` binds, and of the 8898–8971 band the unit
 * suites spawn servers on. Somebody with the app already running is the normal
 * case, not a conflict worth resolving.
 */
export const PLAIN = e2ePort("plain");

/**
 * A second server, because `DEV_QUESTIONS` and `DEV_COMMENTS` are read from the
 * environment on every room open. One server would put a questionnaire and a
 * comment thread into every other suite's room.
 */
export const FIXTURES = e2ePort("fixtures");

/**
 * A third, isolated server: `AGENT=on` with a fake harness and fake GitHub MCP,
 * so a scripted Planner turn can run without touching the other two projects'
 * `AGENT=off` servers or ports. Clear of #157's 8790/8791.
 */
export const HARNESS = e2ePort("harness");

/** The repository root, from this file rather than from the current directory. */
export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
