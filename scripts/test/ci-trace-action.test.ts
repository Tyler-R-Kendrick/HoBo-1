import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadLanes, plan } from "../ci/ci-lanes.mts";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

const ACTION = readFileSync(
	join(root, ".github/actions/ci-trace/action.yml"),
	"utf8",
);
const WORKFLOW = readFileSync(
	join(root, "scripts/test/fixtures/legacy-hobo-fabric.yml"),
	"utf8",
);
const LANE_BUCKET = readFileSync(
	join(root, ".github/workflows/lane-bucket.yml"),
	"utf8",
);

function traceArtifactName(
	jobId: string,
	disambiguator: string,
	attempt: string,
) {
	const match = ACTION.match(
		/Upload trace artifact[\s\S]*?\n\s+name:\s*(.+)$/m,
	);
	const template = match?.[1]?.trim();
	expect(template, "ci-trace action declares artifact name").toBeTruthy();
	if (!template) throw new Error("ci-trace action declares no artifact name");
	return template
		.replace(/\$\{\{\s*github\.job\s*\}\}/gu, jobId)
		.replace(/\$\{\{\s*inputs\.disambiguator\s*\}\}/gu, disambiguator)
		.replace(/\$\{\{\s*github\.run_attempt\s*\}\}/gu, attempt);
}

describe("ci-trace action artifact names", () => {
	it("skips export when the trace script is absent", () => {
		expect(ACTION).toMatch(/CI trace skipped/u);
		expect(ACTION).toMatch(/scripts\/ci\/ci-trace\.mts/u);
	});

	it("skips artifact upload when export reports no turbo runs", () => {
		expect(ACTION).toMatch(/id: export/m);
		expect(ACTION).toMatch(/upload=false.*GITHUB_OUTPUT/s);
		const upload = ACTION.slice(
			ACTION.indexOf("- name: Upload trace artifact"),
		);
		expect(upload).toMatch(/if: steps\.export\.outputs\.upload == 'true'/);
	});

	it("never fails the job it reports on when the upload fails", () => {
		const upload = ACTION.slice(
			ACTION.indexOf("- name: Upload trace artifact"),
		);
		expect(upload).toMatch(/^\s+continue-on-error: true$/mu);
		const exportStep = ACTION.slice(
			ACTION.indexOf("- name: Export OTel trace"),
			ACTION.indexOf("- name: Upload trace artifact"),
		);
		expect(exportStep).not.toMatch(/continue-on-error/u);
	});

	it("includes the disambiguator between job id and run attempt", () => {
		expect(ACTION).toMatch(
			/name: ci-trace-\$\{\{ github\.job \}\}-\$\{\{ inputs\.disambiguator \}\}-\$\{\{ github\.run_attempt \}\}/,
		);
	});

	it("gives each lane bucket and the main workspace tests a distinct artifact name", () => {
		const jobBlock = (text: string, id: string) =>
			text.split(`\n  ${id}:\n`)[1]?.split(/\n {2}[A-Za-z0-9_-]+:\n/u)[0] ?? "";
		expect(jobBlock(WORKFLOW, "lanes")).toMatch(/matrix:\s*\n\s+bucket:/);
		expect(jobBlock(WORKFLOW, "lanes")).toContain(
			"name: ${{ matrix.bucket.name }}",
		);
		expect(jobBlock(WORKFLOW, "lanes-privileged")).toContain(
			"name: ${{ fromJSON(needs.route.outputs.lanes-privileged)[0].name }}",
		);
		expect(jobBlock(LANE_BUCKET, "lane")).toMatch(
			/uses: \$\/\.github\/actions\/ci-trace[\s\S]*disambiguator: \$\{\{ inputs\.name \}\}/,
		);
		expect(jobBlock(WORKFLOW, "main_workspace_tests")).not.toMatch(
			/^ {4}strategy:/mu,
		);
		expect(jobBlock(WORKFLOW, "main_workspace_tests")).toMatch(
			/uses: \$\/\.github\/actions\/ci-trace\n\s+with:\n\s+disambiguator: 0\n/u,
		);
		for (const event of ["pull_request", "merge_group"]) {
			const result = plan({
				lanes: loadLanes(join(root, "scripts/ci/lanes")),
				event,
				changed: null,
				attestedJobs: [],
				scope: () => ({ needed: true, reason: "planned" }),
				targetSeconds: 240,
				maxBuckets: 6,
				cpus: 4,
			});
			expect(
				result.planned.filter((id) => id.startsWith("workspace-tests")),
			).toHaveLength(8);
			const buckets = [
				...result.buckets.map(({ name }) => ["lane", name] as const),
				...result.privileged.map(({ name }) => ["lane", name] as const),
				["main_workspace_tests", "0"] as const,
			];
			const names = new Set(
				buckets.map(([job, disambiguator]) =>
					traceArtifactName(job, disambiguator, "1"),
				),
			);
			expect(names.size).toBe(buckets.length);
		}
	});
});
