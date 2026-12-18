import type { ReconcileDiagnostics } from "@hobo/cd-core";
import { validateReasonStructuredDetail } from "./release-freight-detail.js";

export * from "./release-freight-detail.js";
export * from "./release-oci-detail.js";

export const releaseDiagnostics: ReconcileDiagnostics = {
	validateDetail: validateReasonStructuredDetail,
	remediations: new Map([
		...[
			"HOBO_CLI_USAGE",
			"HOBO_CI_DEPLOY_FAILED",
			"HOBO_CI_DEPLOY_NO_ANSWER",
			"HOBO_CI_DEPLOY_NOT_READY",
			"HOBO_CI_DEPLOY_SETTING_REFUSED",
			"HOBO_CI_DEPLOY_SOURCE_UNPINNED",
			"HOBO_CI_DEPLOY_VERCEL_REFUSED",
			"HOBO_CI_DEPLOY_VERIFICATION_FAILED",
			"relay-not-deployed",
			"relay-readiness-unobserved",
		].map(
			(code) =>
				[code, "Check the relay deployment and its configuration."] as const,
		),
		[
			"npm-oidc-scoped-unsupported",
			"Bind token authentication for scoped packages.",
		],
		[
			"npm-provenance-bundle-missing",
			"Record the package's Sigstore bundle in the Freight.",
		],
	]),
};
