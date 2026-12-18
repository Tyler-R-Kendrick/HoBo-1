import type {
	DeclaredBindingCoverage,
	ObservedFinancialBinding,
} from "@hobo/iac-alchemy";

export function includedBindingCoverage(
	owners: ReadonlyArray<readonly [string, readonly string[]]>,
) {
	return Object.freeze({
		declare: (binding: ObservedFinancialBinding): DeclaredBindingCoverage => ({
			...binding,
			coverage: "included",
		}),
		verify: (binding: DeclaredBindingCoverage) =>
			binding.coverage === "included" &&
			owners.some(
				([owner, names]) =>
					owner === binding.ownerId && names.includes(binding.bindingId),
			),
	});
}

export const kvBindingNames = Object.freeze([
	"HOBO_KV_ALLOW",
	"HOBO_KV_MODE",
	"HOBO_KV_NAMESPACE",
]);
export const r2BindingNames = Object.freeze([
	"HOBO_R2_ALLOW",
	"HOBO_R2_BUCKET",
]);
