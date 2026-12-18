import {
	contentHashOf,
	createYardRuntimeCatalog,
	DEFAULT_YARD_GENERATION_POLICY,
	parseYardLayout,
	planYardGeneration,
	type RequestedYardLayout,
	type YardResidencyTag,
} from "../src/index.js";
import type { YardGenerationPlan } from "../src/yard-placement/index.js";

export function uncheckedResidencyCannotReachGeneration(
	plan: YardGenerationPlan,
) {
	const unchecked = parseYardLayout({ residency: ["atlantis"] });
	planYardGeneration({
		ownerTenantId: "tenant",
		// @ts-expect-error
		requestedLayout: unchecked,
		runtimeCatalog: createYardRuntimeCatalog().snapshot(),
		policy: DEFAULT_YARD_GENERATION_POLICY,
		allowGenerationRequested: true,
		attemptId: "attempt",
	});
	const retry: YardGenerationPlan = {
		...plan,
		// @ts-expect-error
		requestedLayout: unchecked,
	};
	// @ts-expect-error
	const layout: RequestedYardLayout = { ...unchecked };
	// @ts-expect-error
	const tag: YardResidencyTag = "atlantis";
	return [retry, layout, tag, contentHashOf(layout)];
}
