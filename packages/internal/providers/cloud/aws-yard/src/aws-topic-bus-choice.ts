import {
	captureTopicBusGroups,
	captureTopicBusNames,
} from "@hobo/iac-alchemy/mapper-support";
import type { BindleForAlchemy } from "@hobo/iac-alchemy-contracts/bindle-contract";
import { withAlchemyTargetSelection } from "@hobo/iac-alchemy-contracts/target-selection";
import { awsDynamoDurableTopic } from "./aws-topic-mapper.js";

export function awsDynamoDurableTopicBus(resourceNames: readonly string[]) {
	const names = captureTopicBusNames(resourceNames);
	return Object.freeze({
		provider: "aws",
		option: "dynamodb-durable-topic-bus",
		config: Object.freeze({ ...awsDynamoDurableTopic().config, topics: names }),
	});
}
export function withAwsDynamoDurableTopicBus<Entrypoint, Requirements>(
	bindle: BindleForAlchemy<Entrypoint, Requirements>,
	resourceNames: readonly string[],
): BindleForAlchemy<Entrypoint, Requirements> {
	const names = captureTopicBusNames(resourceNames);
	const choices: Record<string, true> = Object.create(null);
	for (const name of names) choices[name] = true;
	return withAlchemyTargetSelection(
		bindle,
		Object.freeze(choices),
		"topic",
		"Topic bus",
		awsDynamoDurableTopicBus(names),
	);
}

export function withAwsDynamoDurableTopicBuses<Entrypoint, Requirements>(
	bindle: BindleForAlchemy<Entrypoint, Requirements>,
	resourceGroups: readonly (readonly string[])[],
): BindleForAlchemy<Entrypoint, Requirements> {
	let selected = bindle;
	for (const names of captureTopicBusGroups(resourceGroups))
		selected = withAwsDynamoDurableTopicBus(selected, names);
	return selected;
}
