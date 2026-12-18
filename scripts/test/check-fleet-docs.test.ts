import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { checkFleetDocs, RUNBOOK_FILES } from "../checks/fleet-docs.mts";

const repoRoot = join(import.meta.dirname, "..", "..");

const EVENTS = `export const FLEET_TOKEN_EVENTS = [
	"fleet.TokenIssued",
	"fleet.TokenRevoked",
] as const;
export const POLICY_DECIDED_EVENT = "policy.Decided";
export const FLEET_TRUST_STREAM = "fleet-trust";
`;

type Tree = Map<string, string>;

function complete(): Tree {
	const tree: Tree = new Map(
		Object.entries({
			"packages/internal/fleet/core/src/events.ts": EVENTS,
			"packages/internal/fleet/core/README.md":
				"# Fleet\n\nEvents: `fleet.TokenIssued`, `fleet.TokenRevoked`.\n",
		}),
	);
	for (const runbook of RUNBOOK_FILES)
		tree.set(`docs/runbooks/fleet/${runbook}`, "# Runbook\n");
	return tree;
}

const made: string[] = [];

function write(tree: Tree): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-fleet-docs-"));
	made.push(dir);
	for (const [path, text] of tree) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), text);
	}
	return dir;
}

afterEach(() => {
	for (const dir of made.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

describe("checkFleetDocs", () => {
	it("finds no gap in a complete tree", () => {
		expect(checkFleetDocs(write(complete()))).toEqual([]);
	});

	it("refuses an event missing from the fleet README", () => {
		const tree = complete();
		tree.set(
			"packages/internal/fleet/core/README.md",
			"# Fleet\n\nEvents: `fleet.TokenIssued`, `fleet.TokenRevokedLater`.\n",
		);
		expect(checkFleetDocs(write(tree))).toEqual([
			{
				kind: "event",
				subject: "fleet.TokenRevoked",
				detail:
					"fleet.TokenRevoked is not in packages/internal/fleet/core/README.md",
			},
		]);
	});

	it("refuses a missing runbook", () => {
		const tree = complete();
		const [first] = RUNBOOK_FILES;
		tree.delete(`docs/runbooks/fleet/${first}`);
		expect(checkFleetDocs(write(tree))).toEqual([
			{
				kind: "runbook",
				subject: `docs/runbooks/fleet/${first}`,
				detail: `runbook docs/runbooks/fleet/${first} does not exist`,
			},
		]);
	});

	it("refuses a missing fleet README as a gap, not a crash", () => {
		const tree = complete();
		tree.delete("packages/internal/fleet/core/README.md");
		const kinds = checkFleetDocs(write(tree)).map((gap) => gap.kind);
		expect(kinds).toContain("document");
		expect(kinds).toContain("event");
	});

	it("names one runbook per runbook of the operations section", () => {
		expect(RUNBOOK_FILES).toHaveLength(11);
		for (const runbook of RUNBOOK_FILES)
			expect(runbook).toMatch(/^[a-z0-9-]+\.md$/u);
	});
});

describe("fleet:docs command", () => {
	function cli(root: string) {
		return spawnSync(
			process.execPath,
			[join(repoRoot, "scripts/checks/fleet-docs.mts"), `--root=${root}`],
			{ cwd: repoRoot, encoding: "utf8" },
		);
	}

	it("exits 0 on a complete tree and 1 with each gap on stderr otherwise", () => {
		expect(cli(write(complete())).status).toBe(0);
		const tree = complete();
		tree.delete("docs/runbooks/fleet/clone-alarm.md");
		const result = cli(write(tree));
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("docs/runbooks/fleet/clone-alarm.md");
	});
});
