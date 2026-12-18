import { isDeepStrictEqual } from "node:util";
import {
	type DeliveryGraphPolicy,
	validateDeliveryGraph,
} from "@hobo-labs/platform-sdk/operators";
import type {
	CdController,
	ManagedRelease,
} from "./_generated/cue/controller/types.js";

function invalid(): never {
	throw new Error("Release assignments do not form a reviewable graph");
}
export function isCanaryRevision(provider: string, revision: string) {
	return provider === "cloudflare"
		? /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(
				revision,
			)
		: provider === "aws-lambda" && /^[a-zA-Z0-9-]{1,128}$/u.test(revision);
}

export const graphPolicy: DeliveryGraphPolicy<ManagedRelease> = {
	canary(r, last) {
		return (
			["aws-lambda", "cloudflare"].includes(r.target.provider) &&
			(last
				? (r.target.provider !== "aws-lambda" ||
						r.costMinor === last.costMinor) &&
					isDeepStrictEqual(r.worker, last.worker) &&
					isDeepStrictEqual(r.lambda, last.lambda)
				: isCanaryRevision(r.target.provider, r.stateVersion))
		);
	},
	scope({ target }) {
		if (
			!["apple", "desktop", "google-play", "kubernetes", "aws-lambda"].includes(
				target.provider,
			)
		)
			return;
		return target.provider === "kubernetes"
			? JSON.stringify([target.provider, target.campId])
			: target.provider;
	},
};
export function orderedReleaseInputs({ tenant, active, steps }: CdController) {
	if (active && steps) return invalid();
	const records = active ? [active] : steps;
	if (!records) return;
	validateDeliveryGraph(tenant, records, graphPolicy);
	return records;
}
