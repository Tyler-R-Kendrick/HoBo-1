import {
	LedgerSpendReader as CoreSpendReader,
	listPriceOfJob as priceFor,
} from "@hobo/ci-core";
import {
	type AnswerRelayJobDeps,
	answerRelayJob as answerJob,
} from "@hobo/ci-core/runner-order";
import { feedProviderHealth as feedHealth } from "@hobo/ci-core/runner-order/provider-health-sqlite";
import { githubRunnerCatalog } from "./runner-order.js";

export * from "./runner-order.js";

export const listPriceOfJob = priceFor.bind(undefined, githubRunnerCatalog);
export const feedProviderHealth = feedHealth.bind(
	undefined,
	githubRunnerCatalog,
);

export class LedgerSpendReader extends CoreSpendReader {
	constructor(
		deps: Omit<ConstructorParameters<typeof CoreSpendReader>[0], "catalog">,
	) {
		super({ ...deps, catalog: githubRunnerCatalog });
	}
}

export function answerRelayJob(
	message: Parameters<typeof answerJob>[0],
	deps: Omit<AnswerRelayJobDeps, "catalog">,
) {
	return answerJob(message, { ...deps, catalog: githubRunnerCatalog });
}
