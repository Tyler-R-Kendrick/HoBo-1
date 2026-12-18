import type { RejectionPlane } from "./types.js";

export interface RejectionMatrixRow {
	code: string;
	plane: RejectionPlane;
	remediation: string;
}

// public-contract: the closed rejection-code catalog agents self-correct against.
export const REJECTION_MATRIX: readonly RejectionMatrixRow[] = [
	{
		code: "billing-denied",
		plane: "billing",
		remediation: "inspect the billing authority and reconcile its refusal",
	},
	{
		code: "quote-search-limit",
		plane: "placement",
		remediation:
			"narrow the policy or request until all candidate plans can be quoted",
	},
	{
		code: "catalog-definition-invalid",
		plane: "placement",
		remediation: "repair the catalog definition and its capability check",
	},
	{
		code: "resolver-composition-failed",
		plane: "placement",
		remediation:
			"repair the Yard resolver configuration and reconcile any generated Yard",
	},
	{
		code: "catalog-definition-conflict",
		plane: "placement",
		remediation:
			"remove duplicate catalog definition identities and republish the catalog",
	},
	{
		code: "catalog-price-invalid",
		plane: "placement",
		remediation:
			"provide a nonnegative decimal marginal price and unit for each eligible definition",
	},
	{
		code: "catalog-price-incomparable",
		plane: "placement",
		remediation: "supply comparable price units or use whole-request pricing",
	},
	{
		code: "reservation-evidence-required",
		plane: "billing",
		remediation:
			"configure a billing plane that confirms creation of a new hold",
	},
	{
		code: "environment-stale",
		plane: "policy",
		remediation: "reload the approved environment and retry the resolution",
	},
	{
		code: "quote-authority-required",
		plane: "billing",
		remediation:
			"configure a trusted pricing authority bound to the selected work",
	},
	{
		code: "quote-authority-stale",
		plane: "billing",
		remediation: "obtain a fresh quote and rerun policy evaluation",
	},
	{
		code: "quote-authority-unavailable",
		plane: "billing",
		remediation:
			"restore the pricing authority and reconcile its quote evidence",
	},
	{
		code: "quote-invalid",
		plane: "billing",
		remediation:
			"provide an intact quote in the current pricing format and currency",
	},
	{
		code: "quote-ineligible",
		plane: "billing",
		remediation:
			"resolve incomplete pricing evidence before requesting authorization",
	},
	{
		code: "quote-evidence-required",
		plane: "billing",
		remediation: "provide a complete quote and trusted attestation",
	},
	{
		code: "quote-provenance-required",
		plane: "billing",
		remediation:
			"configure a trusted authority that authenticates and binds the quote",
	},
	{
		code: "quote-provenance-invalid",
		plane: "billing",
		remediation:
			"reconcile the quote attestation, scope, freshness and content",
	},
	{
		code: "quote-bound-invalid",
		plane: "billing",
		remediation:
			"provide a conservative liability bound covering the quoted amount",
	},
	{
		code: "estimate-untrusted",
		plane: "billing",
		remediation:
			"provide a trusted quote or explicitly trust the caller's estimate",
	},
	{
		code: "spend-estimate-invalid",
		plane: "billing",
		remediation:
			"provide a finite nonnegative amount that can be represented safely",
	},
	{
		code: "invalid-spend-estimate",
		plane: "billing",
		remediation:
			"supply a finite nonnegative estimate and stable request identity",
	},
	{
		code: "reservation-replay-mismatch",
		plane: "billing",
		remediation:
			"use a new request identity for changed work; reconcile the existing reservation",
	},
	{
		code: "reservation-already-finalized",
		plane: "billing",
		remediation:
			"use a new request identity; the prior reservation has already been finalized",
	},
	{
		code: "reservation-replay-requires-reconciliation",
		plane: "billing",
		remediation: "reconcile the prior resolution before issuing any new work",
	},
	{
		code: "billing-policy-invalid",
		plane: "billing",
		remediation:
			"provide finite nonnegative bounds or explicitly select unlimited mode",
	},
	{
		code: "metering-evidence-incomplete",
		plane: "billing",
		remediation:
			"reconcile unknown charges and restore a complete monotonic metering stream before spending",
	},
	{
		code: "hosting-budget-admission-denied",
		plane: "billing",
		remediation:
			"supply fresh scoped bounded quotes, fulfilled policy evidence and an affordable durable shared reservation",
	},
	{
		code: "hosting-budget-evidence-unavailable",
		plane: "billing",
		remediation:
			"restore budget evidence and reconcile any existing generation or reservation before retrying",
	},
	{
		code: "hosting-quote-invalid",
		plane: "billing",
		remediation: "restore complete, stable hosting quote evidence",
	},
	{
		code: "camp-constraints-unverified",
		plane: "placement",
		remediation:
			"implement and verify Camp capability, runtime, label and nested-layout matching before retrying",
	},
	{
		code: "yard-generation-denied",
		plane: "policy",
		remediation:
			"review the generation policy and request; approval, attestation, locked properties or dedicated generation need a verified evidence path",
	},
	{
		code: "yard-generation-quota-unavailable",
		plane: "policy",
		remediation: "configure a shared durable generation quota authority",
	},
	{
		code: "yard-generation-quota-denied",
		plane: "policy",
		remediation:
			"review the generation and tenant Yard limits and reconcile existing quota claims",
	},
	{
		code: "yard-generation-quota-uncertain",
		plane: "policy",
		remediation:
			"reconcile generation readiness and its retained quota and budget reservations",
	},
	{
		code: "yard-runtime-catalog-unavailable",
		plane: "placement",
		remediation:
			"restore current Yard runtime catalog evidence before retrying",
	},
	{
		code: "yard-generation-uncertain",
		plane: "placement",
		remediation:
			"inspect and reconcile the existing generation attempt; retain its budget commitment until positively settled",
	},
	{
		code: "connector-missing",
		plane: "connectors",
		remediation:
			"register and enable a connector of the required kind (hobo add / connector registry) before resolving",
	},
	{
		code: "no-placement-policy",
		plane: "policy",
		remediation:
			"configure a placement policy whose scope kind applies to the request's topology scope",
	},
	{
		code: "explicit-camp-required",
		plane: "policy",
		remediation:
			"name an explicit, approved camp in the request scope — junction governance has locked camp inference off",
	},
	{
		code: "policy-denied",
		plane: "policy",
		remediation:
			"the policy pack or Rego decision denied the action; change the request or amend the policy through governance",
	},
	{
		code: "policy-engine-unavailable",
		plane: "policy",
		remediation:
			"the external policy engine (OPA) could not be reached; the broker fails closed — restore the engine or fall back to the in-proc pack",
	},
	{
		code: "approval-required",
		plane: "policy",
		remediation:
			"obtain the required approval (or satisfy pending obligations) and resubmit",
	},
	{
		code: "obligation-pending",
		plane: "policy",
		remediation: "satisfy the named obligations before apply and resubmit",
	},
	{
		code: "quota-exceeded",
		plane: "billing",
		remediation:
			"the deployment quota is exhausted; wait for the quota window or raise the limit through billing governance",
	},
	{
		code: "spend-cap-exceeded",
		plane: "billing",
		remediation:
			"lower the spend estimate or raise the per-resolution spend cap in the billing policy",
	},
	{
		code: "budget-exceeded",
		plane: "billing",
		remediation:
			"the remaining budget (static or metered) cannot cover the estimate; adjust the budget or reduce scope",
	},
	{
		code: "environment-unapproved",
		plane: "policy",
		remediation:
			"the broker environment is published but not approved; an admin must approve it before resolutions run against it",
	},
	{
		code: "catalog-snapshot-stale",
		plane: "policy",
		remediation:
			"the environment pins a catalog snapshot that no longer matches the live catalog; republish the environment against the current snapshot or refresh the catalog",
	},
	{
		code: "no-eligible-provider",
		plane: "placement",
		remediation:
			"no approved provider satisfies the port/features/region under the effective policy; approve a provider, widen allowed regions, or drop the feature requirement",
	},
	{
		code: "pinned-provider-unavailable",
		plane: "placement",
		remediation:
			"the pinned provider cannot satisfy the requirement; unpin the objective or pin a provider that advertises the capability",
	},
] as const;

const CODES = new Map(REJECTION_MATRIX.map((row) => [row.code, row]));

export function rejectionMatrixRow(
	code: string,
): RejectionMatrixRow | undefined {
	return CODES.get(code);
}

export function isCatalogedRejectionCode(code: string): boolean {
	return CODES.has(code);
}
