import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "AwsTopicComponentRouting.tla"), "utf8");
const config = readFileSync(join(root, "AwsTopicComponentRouting.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-aws-topic-component-model-"));

const check = createModelCheck(scratch, "AwsTopicComponentRouting");

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}
try {
	check("AwsTopicComponentRouting", model, config);
	for (const witness of [
		"WitnessOrdersTable",
		"WitnessDeadTable",
		"WitnessOrders",
		"WitnessDead",
		"WitnessUnknown",
		"WitnessOtherUnknown",
		"WitnessEdit",
		"WitnessWithdraw",
		"WitnessInvalidation",
	])
		check(
			`AwsTopicComponentRouting${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	const dispatch = String.raw`/\ phase = "routed" /\ active /\ membersCurrent /\ Allowed /\ routed = captured`;
	for (const guard of ["active", "membersCurrent", "Allowed"])
		check(
			`AwsTopicComponentDispatch${guard}`,
			mutate(dispatch, dispatch.replace(` /\\ ${guard}`, "")),
			config,
			"AuthorizedRoute",
		);
	check(
		"AwsTopicComponentWrongTarget",
		mutate(String.raw`/\ effect' = routed`, String.raw`/\ effect' = "orders"`),
		config,
		"AuthorizedRoute",
	);
	check(
		"AwsTopicComponentWrongTable",
		mutate(
			String.raw`/\ routedTable' = TableOf(captured)`,
			String.raw`/\ routedTable' = "orders-table"`,
		),
		config,
		"PhysicalRoute",
	);
	const disclose = String.raw`/\ phase = "pending" /\ active /\ membersCurrent /\ Allowed`;
	for (const guard of ["active", "membersCurrent", "Allowed"])
		check(
			`AwsTopicComponentDisclose${guard}`,
			mutate(disclose, disclose.replace(` /\\ ${guard}`, "")),
			config,
			"AuthorizedDisclosure",
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
