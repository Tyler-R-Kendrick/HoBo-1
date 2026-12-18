import type { CdFactories } from "../ports.js";
import { createFreightSources as create } from "./sources.js";

export const createFreightSources: typeof create &
	CdFactories["createFreightSources"] = create;

export {
	type Assembled,
	assemble,
	definitionDigest,
	SOURCE_LABEL,
} from "./assembly.js";
export { backoffDelayMs, jitterFraction } from "./backoff.js";
export * from "./drivers/index.js";
export { SOURCE_CREDENTIAL_SCOPE } from "./http.js";
export { field, list, parseJson, text } from "./json.js";
export {
	MAX_DISCOVERY_LIMIT,
	MAX_SUBSCRIPTIONS,
	PROVENANCE_KINDS,
	parseFreightSource,
} from "./parse.js";
export { SOURCE_REASON, type SourceReasonCode } from "./reasons.js";
export {
	resolveSourceArtifact,
	type SourceResolutionBindings,
	type SourceResolutionInput,
	type SourceResolutionPort,
	type SourceResolutionResult,
} from "./resolution.js";
export { compareVersions, parseSemver, parseSemverRange } from "./selection.js";
export {
	type DiscoveryOutcome,
	discoveryOutcome,
	type FreightSourcesDeps,
	SOURCE_METRIC,
} from "./sources.js";
export type { AttestationMaterial, AttestingDriver } from "./types.js";
export { isAttestingDriver } from "./types.js";
export {
	gitKey,
	ociKey,
	purlKey,
	subscriptionKeys,
	urlKey,
} from "./webhooks/keys.js";
export {
	cloudEventsReceiver,
	receiveWebhook,
	registerWebhookReceivers,
	safeEqual,
	WEBHOOK_MAX_BODY_BYTES,
	WEBHOOK_SECRET_SCOPE,
	type WebhookReceiver,
	type WebhookSecret,
	webhookSecretRef,
} from "./webhooks/receivers.js";
