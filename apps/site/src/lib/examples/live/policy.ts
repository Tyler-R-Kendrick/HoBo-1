import { evaluatePolicyPack } from "@hobo/contracts";
import { policyPack, rule } from "@hobo/sdk";
import { type Provider, staticSite, type Workload } from "./types.js";

const policy = policyPack("examples", { mandatory: true }, [
	rule("require-provider-consent", {
		phase: "apply",
		when: { consent: false },
		effect: "deny",
	}),
	rule("static-only", {
		phase: "apply",
		when: { provider: "netlify", staticSite: false },
		effect: "deny",
	}),
]);

export function authorize(
	workload: Workload,
	provider: Provider,
	consent: boolean,
) {
	const result = evaluatePolicyPack({
		pack: policy,
		request: {
			subject: { kind: "user", id: "visitor" },
			resource: { kind: "resource", id: workload },
			action: "resource.deploy",
			phase: "apply",
			context: {
				provider,
				workload,
				staticSite: staticSite(workload),
				consent,
			},
		},
	});
	if (result.decision.effect !== "allow")
		throw new Error("Deployment requires consent and a compatible host.");
}
