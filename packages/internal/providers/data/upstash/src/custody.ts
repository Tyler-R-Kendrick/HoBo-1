import {
	type CustodyPort,
	type CustodyScope,
	custodyOperations,
} from "@hobo/manifest-bindings/claimable";
import { parseSecretRef } from "@hobo/secrets-locators";
import { UpstashProviderError } from "./errors.js";

export type { SecretResolverPort } from "@hobo/manifest-bindings/claimable";
export type SecretPurpose =
	| "redis-rest-token"
	| "redis-rest-url"
	| "redis-protocol-url"
	| "claim-url"
	| "capability-binding"
	| "native-resource-id"
	| "rotation-evidence";

export type SecretCustodyScope = CustodyScope<SecretPurpose>;
export type SecretCustodyPort = CustodyPort<SecretPurpose>;
export const { depositSecret, resolveSecret } = custodyOperations<
	SecretPurpose,
	"SECRET_REFERENCE_INVALID"
>(parseSecretRef, UpstashProviderError, "SECRET_REFERENCE_INVALID");
