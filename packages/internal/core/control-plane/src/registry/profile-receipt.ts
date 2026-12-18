import { createHash } from "node:crypto";
import type { CapabilityProfileRegistry } from "@hobo/manifest-profiles";
import { toSelectionCandidateRecord } from "@hobo/manifest-request";
import type { ResourceDefinition } from "./catalog.js";
import {
	profileProduct,
	ResourceDefinitionError,
} from "./resource-definition.js";

export function semanticsDigestInput(definition: ResourceDefinition) {
	const product = profileProduct(definition);
	if (!product) return undefined;
	const { semantics: facts, candidate } = product;
	return {
		candidate: toSelectionCandidateRecord(candidate),
		productId: facts.productId,
		bootstrapStrategyRef: facts.bootstrapStrategyRef,
		claimStrategyRef: facts.claimStrategyRef,
		compilerRef: facts.compilerRef,
		executorRef: facts.executorRef,
		permissionProfileRef: facts.permissionProfileRef,
		trustEvidenceRef: facts.trustEvidenceRef,
		sourceEvidenceRefs: [...facts.sourceEvidenceRefs].sort(),
	};
}

export function profileCatalogHash(
	definitions: readonly ResourceDefinition[],
	profiles: CapabilityProfileRegistry,
): string {
	const products = new Map<
		string,
		NonNullable<ReturnType<typeof semanticsDigestInput>>
	>();
	for (const definition of definitions) {
		const record = semanticsDigestInput(definition);
		if (!record) continue;
		if (products.has(definition.id))
			throw new ResourceDefinitionError(
				definition.id,
				"multiple profile products have the same definition ID",
			);
		products.set(definition.id, record);
	}
	const ordered = [...products.keys()].sort().map((id) => products.get(id));
	const payload = JSON.stringify({
		profiles: profiles.digest,
		definitions: ordered,
	});
	return `sha256:${createHash("sha256").update(payload).digest("hex")}`;
}
