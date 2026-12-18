import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "TopicBusPartitions.tla"), "utf8");
const config = readFileSync(join(root, "TopicBusPartitions.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-topic-bus-partitions-model-"));

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}

const check = createModelCheck(scratch, "TopicBusPartitions");

try {
	check("TopicBusPartitions", model, config);
	check(
		"TopicBusPartitionsDeadLetterMutation",
		mutate(String.raw`/\ Group(t) = Group(d)`, String.raw`/\ TRUE`),
		config,
		"NoCrossDeadLetter",
	);
	check(
		"TopicBusPartitionsMutation",
		mutate(
			"routes' = [routes EXCEPT ![t] = Group(t)]",
			"routes' = [routes EXCEPT ![t] = 1]",
		),
		config,
		"NoCrossBus",
	);
	check(
		"TopicBusPartitionsOwnerMutation",
		mutate("(t = Owner(t) \\/ routes[Owner(t)] # 0)", "TRUE"),
		config,
		"OwnerFirst",
	);
	check(
		"TopicBusPartitionsWitness",
		model,
		`${config}\nINVARIANT NeverComplete\n`,
		"NeverComplete",
	);
	check(
		"TopicBusPartitionsSubscriptionWitness",
		model,
		`${config}\nINVARIANT NeverSubscribed\n`,
		"NeverSubscribed",
	);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
