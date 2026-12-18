import { assessBindingFinancialInventory } from "../src/index.js";

const result = assessBindingFinancialInventory(["worker"], [], [], () => true);
if (result.status === "coverage-complete") {
	const subjects: readonly { readonly resourceId: string }[] = result.subjects;
	const coverage: readonly { readonly ownerId: string }[] = result.coverage;
	void subjects;
	void coverage;
}

// @ts-expect-error
assessBindingFinancialInventory(["worker"], [], [], async () => true);

import type { AlchemyCompositeGuard } from "../src/index.js";

type Authority = NonNullable<AlchemyCompositeGuard["bindingFinancialCoverage"]>;
const asyncDeclare: Authority = {
	// @ts-expect-error
	declare: async (binding) => ({ ...binding, coverage: "included" }),
	verify: () => true,
};
const asyncVerify: Authority = {
	declare: (binding) => ({ ...binding, coverage: "included" }),
	// @ts-expect-error
	verify: async () => true,
};
void asyncDeclare;
void asyncVerify;
