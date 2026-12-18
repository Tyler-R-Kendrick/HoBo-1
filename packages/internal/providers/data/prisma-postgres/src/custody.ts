import {
	type CustodyPort,
	type CustodyScope,
	custodyOperations,
} from "@hobo/manifest-bindings/claimable";
import { parseSecretRef } from "@hobo/secrets-locators";
import { PrismaProviderError } from "./errors.js";

export type { SecretResolverPort } from "@hobo/manifest-bindings/claimable";
export type SecretPurpose =
	| "connection-string"
	| "rotation-evidence"
	| "claim-url"
	| "capability-binding"
	| "native-resource-id";

export type SecretCustodyScope = CustodyScope<SecretPurpose>;
export type SecretCustodyPort = CustodyPort<SecretPurpose>;
export const { depositSecret, resolveSecret } = custodyOperations<
	SecretPurpose,
	"SECRET_CUSTODY_UNAVAILABLE"
>(parseSecretRef, PrismaProviderError, "SECRET_CUSTODY_UNAVAILABLE");
