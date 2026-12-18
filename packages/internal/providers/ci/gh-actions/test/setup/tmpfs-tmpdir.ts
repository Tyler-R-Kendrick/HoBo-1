import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export default function setup(): (() => void) | undefined {
	if (process.env.HOBO_CI_TEST_TMPFS === "0") return;
	const directory = mkdtempSync(join(tmpdir(), "hobo-ci-gh-actions-test-"));
	const previous = process.env.TMPDIR;
	process.env.TMPDIR = directory;
	return () => {
		if (previous === undefined) delete process.env.TMPDIR;
		else process.env.TMPDIR = previous;
		rmSync(directory, { recursive: true, force: true });
	};
}
