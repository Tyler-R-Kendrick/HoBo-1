import {
	type CustodyPort,
	type CustodyScope,
	custodyOperations,
} from "@hobo/manifest-bindings/claimable";
import { parseSecretRef } from "@hobo/secrets-locators";
import { NeonProviderError } from "./errors.js";

export type { SecretResolverPort } from "@hobo/manifest-bindings/claimable";
export type SecretPurpose =
	| "connection-string-pooled"
	| "connection-string-direct"
	| "claim-url"
	| "capability-binding"
	| "native-resource-id"
	| "rotation-evidence";

export type SecretCustodyScope = CustodyScope<SecretPurpose>;
export type SecretCustodyPort = CustodyPort<SecretPurpose>;
export const { depositSecret, resolveSecret } = custodyOperations<
	SecretPurpose,
	"SECRET_CUSTODY_UNAVAILABLE"
>(parseSecretRef, NeonProviderError, "SECRET_CUSTODY_UNAVAILABLE");
