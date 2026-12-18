import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

const script = join(
	import.meta.dirname,
	"../../.github/actions/route-runner/boat-refusing.sh",
);

type Job = {
	labels: string[];
	runner_name: string;
	started_at: string;
	completed_at: string | null;
	conclusion: string | null;
};

function probe(jobs: Job[]) {
	const dir = mkdtempSync(join(tmpdir(), "boat-refusing-"));
	try {
		writeFileSync(join(dir, "jobs.json"), JSON.stringify({ jobs }));
		writeFileSync(
			join(dir, "gh"),
			`#!/usr/bin/env bash\necho "$2" >> "${dir}/calls"\ncase "$2" in *'/jobs?'*) cat "${dir}/jobs.json";; *) echo 1;; esac\n`,
		);
		chmodSync(join(dir, "gh"), 0o755);
		writeFileSync(join(dir, "sjq"), "#!/usr/bin/env bash\nexit 127\n");
		chmodSync(join(dir, "sjq"), 0o755);
		const output = join(dir, "output");
		writeFileSync(output, "");
		const result = spawnSync("bash", [script], {
			encoding: "utf8",
			env: {
				...process.env,
				PATH: `${dir}:${process.env.PATH}`,
				GITHUB_REPOSITORY: "o/r",
				GITHUB_OUTPUT: output,
			},
		});
		assert.equal(result.status, 0, result.stderr);
		return {
			refusing: readFileSync(output, "utf8").trim(),
			stdout: result.stdout,
			calls: readFileSync(join(dir, "calls"), "utf8").trim().split("\n"),
		};
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const ago = (seconds: number) =>
	new Date(Date.now() - seconds * 1000).toISOString().replace(/\.\d+Z$/, "Z");
const refused = (at: number): Job => ({
	labels: ["boat"],
	runner_name: "ref-1",
	started_at: ago(at),
	completed_at: ago(at - 20),
	conclusion: "failure",
});
const sustained = (at: number): Job => ({
	labels: ["boat"],
	runner_name: "ref-2",
	started_at: ago(at),
	completed_at: ago(at - 600),
	conclusion: "success",
});

describe("the merge-group Boat refusal probe", () => {
	it("keeps merge-group jobs off Boat after two jobs failed at start since the last sustained one", () => {
		const { refusing, stdout } = probe([
			refused(300),
			refused(900),
			sustained(2000),
		]);
		assert.equal(refusing, "refusing=true");
		assert.match(stdout, /2 boat job\(s\) failed within 60s/);
	});

	it("reads only merge-group runs, where the explicit Boat route runs", () => {
		const [runs] = probe([]).calls;
		assert.match(
			runs ?? "",
			/^repos\/o\/r\/actions\/runs\?event=merge_group&created=%3E%3D/u,
		);
	});

	it("routes to Boat when a job sustained after the refusals", () => {
		assert.equal(
			probe([sustained(200), refused(900), refused(1200)]).refusing,
			"refusing=false",
		);
	});

	it("routes to Boat after a single refusal", () => {
		assert.equal(
			probe([refused(300), sustained(2000)]).refusing,
			"refusing=false",
		);
	});

	it("ignores jobs on other labels", () => {
		const other = { ...refused(300), labels: ["ubuntu-24.04"] };
		assert.equal(
			probe([other, { ...other, started_at: ago(400) }]).refusing,
			"refusing=false",
		);
	});
});
