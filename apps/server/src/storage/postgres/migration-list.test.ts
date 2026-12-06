import { expect, test } from "bun:test";
import { migrationListProblem } from "./migrations";

// Chopin's own list is checked as its module loads, which refuses to start a server whose list
// breaks the rule; these cases pin the rule itself.
let entry = (id: string) => ({ id, path: `/srv/storage/postgres/migrations/${id}.sql` });

test("a migration list with a number taken twice, out of order, or a file not named for its id is refused", () => {
	expect(migrationListProblem([entry("001_a"), entry("002_b"), entry("002_c")])).toBe(
		"migration 002_c doesn't come after the number before it (002): give it the next free number",
	);
	expect(migrationListProblem([entry("001_a"), entry("003_b"), entry("002_c")])).toBe(
		"migration 002_c doesn't come after the number before it (003): give it the next free number",
	);
	expect(migrationListProblem([entry("001_a"), entry("002_b"), entry("002_b")])).toBe(
		"migration 002_b is listed twice",
	);
	expect(migrationListProblem([entry("001_a"), { id: "002_b", path: "/x/migrations/002_c.sql" }]))
		.toBe("migration 002_b doesn't run 002_b.sql");
	expect(migrationListProblem([entry("1_a")])).toBe("migration 1_a isn't named as NNN_name");
	// A file path as Windows writes it is the same file.
	expect(migrationListProblem([{ id: "001_a", path: "C:\\srv\\migrations\\001_a.sql" }]))
		.toBeUndefined();
	// Only the one pair that shipped before the rule shares a number.
	expect(
		migrationListProblem([
			entry("016_a"),
			entry("017_unanswered_decisions"),
			entry("017_experiments"),
			entry("018_b"),
		]),
	)
		.toBeUndefined();
	// The second of that pair only right after the first: not after another migration of 017.
	expect(migrationListProblem([entry("016_a"), entry("017_other"), entry("017_experiments")])).toBe(
		"migration 017_experiments doesn't come after the number before it (017): give it the next free number",
	);
	expect(migrationListProblem([entry("017_experiments"), entry("017_unanswered_decisions")])).toBe(
		"migration 017_unanswered_decisions doesn't come after the number before it (017): give it the next free number",
	);
});
