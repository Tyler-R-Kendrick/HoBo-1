import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse, stringify } from "yaml";

if (process.argv.length !== 3)
	throw Error("Expected the path to a trusted built HoBo checkout");
const root = pathToFileURL(resolve(process.argv[2], "packages/internal") + "/");
const { compileHostedWorkflow } = await import(
	new URL("providers/ci/gh-actions/dist/hosted-workflow.js", root)
);
const { parseBindleRequirements, hashBindleRequirements } = await import(
	new URL("core/bindles/dist/requirements.js", root)
);
const source = readFileSync(".hobo/hosted.yml", "utf8");
const request = JSON.parse(readFileSync(".hobo/hosted-request.json", "utf8"));
const declaration = parse(source).jobs.payload;
assert.equal(declaration["runs-on"], "hobo");
assert.deepEqual(Object.keys(declaration.hobo), ["machine"]);
const machine = declaration.hobo.machine;
assert.equal(
	hashBindleRequirements(parseBindleRequirements(machine.requirements)),
	request.manifest,
);
assert.equal(machine.unknown, "skip");
const workflow = parse(
	compileHostedWorkflow(source, "https://hobo-ci.vercel.app"),
);
const { payload, hobo_payload: route } = workflow.jobs;
const env = route.steps[0].env;
assert.equal(env.HOBO_LABEL, "");
assert.equal(env.HOBO_PROVIDER, "");
assert.equal(env.HOBO_INTEGRATION, "");
assert.equal(env.HOBO_UNKNOWN, "skip");
assert.equal(env.HOBO_VCPUS, String(request.machine.vcpus));
assert.equal(env.HOBO_MEMORY_GB, String(request.machine.memoryGb));
assert.equal(route.if, declaration.if);
assert.deepEqual(payload.needs, ["hobo_payload"]);
assert.equal(payload["runs-on"], "${{ needs.hobo_payload.outputs.runner }}");
route.steps.push({
	name: "Confirm the hosted route before queueing",
	env: {
		EXPECTED_RUNNER: "${{ steps.hobo.outputs.runner }}",
		DISCOVERY: "${{ steps.hobo.outputs.probe }}",
	},
	shell: "bash",
	run: 'set -euo pipefail\ntest "$EXPECTED_RUNNER" = jog\ntest "$DISCOVERY" = false\necho "HoBo selected a known Jog runner"\n',
});
payload.if +=
	" && needs.hobo_payload.outputs.runner == 'jog' && needs.hobo_payload.outputs.probe == 'false'";
payload.name = "${{ matrix.role }}";
payload.strategy = {
	"fail-fast": true,
	matrix: {
		include: [
			{ role: "deadline", runner: "ubuntu-latest" },
			{ role: "native-payload", runner: payload["runs-on"] },
		],
	},
};
payload["runs-on"] = "${{ matrix.runner }}";
payload.env = {
	HOBO_NATIVE_RUNNER: "${{ needs.hobo_payload.outputs.runner }}",
	HOBO_PROBE: "${{ needs.hobo_payload.outputs.probe }}",
};
for (const step of payload.steps) {
	if (step.if?.startsWith("always()"))
		step.if =
			"always() && matrix.role == 'native-payload' && steps.claim.outcome == 'success'";
	else
		step.if =
			"matrix.role == 'native-payload'" + (step.if ? " && " + step.if : "");
}
payload.steps.unshift({
	name: "Bound provider wait and verify the terminal job",
	if: "matrix.role == 'deadline'",
	shell: "bash",
	env: { GH_TOKEN: "${{ github.token }}" },
	run: readFileSync(".hobo/deadline.sh", "utf8"),
});
writeFileSync(
	".github/workflows/discover.yml",
	stringify(workflow, { lineWidth: 0 }),
);
