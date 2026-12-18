import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(
	join(root, "AwsTopicSubscriptionBinding.tla"),
	"utf8",
);
const config = readFileSync(
	join(root, "AwsTopicSubscriptionBinding.cfg"),
	"utf8",
);
const scratch = mkdtempSync(
	join(tmpdir(), "hobo-aws-topic-subscription-model-"),
);

const check = createModelCheck(scratch, "AwsTopicSubscriptionBinding");

try {
	check("AwsTopicSubscriptionBinding", model, config);
	for (const witness of [
		"WitnessCommitted",
		"WitnessUnknown",
		"WitnessCapturedEdit",
		"WitnessCapturedDestinationEdit",
		"WitnessEnsure",
		"WitnessConsume",
		"WitnessAck",
		"WitnessNack",
	])
		check(
			`AwsTopicSubscription${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	const dispatch = String.raw`/\ state = "captured" /\ allowed /\ authorized /\ active /\ capturedGroup = "granted" /\ DestinationGrant`;
	if (model.split(dispatch).length !== 2)
		throw new Error("dispatch mutation target changed");
	for (const [index, guard] of [
		"allowed",
		"authorized",
		"active",
		'capturedGroup = "granted"',
		"DestinationGrant",
	].entries()) {
		const changed = model.replace(
			dispatch,
			dispatch.replace(` /\\ ${guard}`, ""),
		);
		check(
			`AwsTopicSubscriptionDispatch${index}`,
			changed,
			config,
			"AuthorizedDispatch",
		);
	}
	check(
		"AwsTopicSubscriptionSnapshotMutation",
		model.replace(
			dispatch,
			dispatch.replace('capturedGroup = "granted"', 'inputGroup = "granted"'),
		),
		config,
		"AuthorizedDispatch",
	);
	check(
		"AwsTopicSubscriptionDestinationSnapshotMutation",
		model.replace(
			'DestinationGrant == method # "ensure" \\/ capturedDestination = "granted"',
			'DestinationGrant == method # "ensure" \\/ inputDestination = "granted"',
		),
		config,
		"AuthorizedDispatch",
	);
	const accept = String.raw`/\ state = "pending" /\ allowed /\ authorized /\ active /\ capturedGroup = "granted" /\ DestinationGrant`;
	if (model.split(accept).length !== 2)
		throw new Error("accept mutation target changed");
	for (const [index, guard] of ["authorized", "active"].entries()) {
		const changed = model.replace(accept, accept.replace(` /\\ ${guard}`, ""));
		check(
			`AwsTopicSubscriptionAccept${index}`,
			changed,
			config,
			"NoDisclosureAfterRevocation",
		);
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
