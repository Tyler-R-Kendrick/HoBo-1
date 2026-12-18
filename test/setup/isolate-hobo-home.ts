/**
 * Give every test file a throwaway `HOBO_HOME`.
 *
 * Much of this workspace resolves its state directory as
 * `process.env.HOBO_HOME ?? join(HOME, ".hobo")`. A test that calls such an API
 * without passing an explicit `hoboHome` therefore writes into the *developer's
 * own* `~/.hobo` — the same directory a real session persists chats, auth
 * sessions and evidence to.
 *
 * That was not hypothetical. A clean run of one package's suite left 33 files
 * under `~/.hobo/durable`, including an auth session written by a test whose
 * whole assertion was that `auth --help` prints a topic-scoped help page.
 *
 * Three things are wrong with that, in increasing order of seriousness:
 *
 *  1. It mutates a directory outside the repository that the developer uses for
 *     real work.
 *  2. State leaks *between test files and between runs*, so a suite can pass on
 *     one machine and fail on another, or pass for the wrong reason — a test
 *     asserting "logged in" may be reading a session an earlier file wrote.
 *  3. It hides real defects: a test that only passes because the ambient home
 *     already had the right shape would fail on a fresh CI image, and nobody
 *     would know until it did.
 *
 * Each file gets a home of its own inside the run's root, which the global
 * setup `test/setup/hobo-test-homes.ts` makes and removes when the run ends.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DELIBERATE_HOME_ENV,
	HOMES_ROOT_ENV,
	WORKER_HOME_ENV,
} from "./hobo-test-homes.js";

const root = process.env[HOMES_ROOT_ENV];
const deliberate = process.env[DELIBERATE_HOME_ENV]?.trim();

function throwawayHome(): string {
	if (root) return mkdtempSync(join(root, "home-"));
	const made =
		process.env[WORKER_HOME_ENV] ??
		mkdtempSync(join(tmpdir(), "hobo-test-home-"));
	process.env[WORKER_HOME_ENV] = made;
	return made;
}

process.env.HOBO_HOME = deliberate || throwawayHome();
