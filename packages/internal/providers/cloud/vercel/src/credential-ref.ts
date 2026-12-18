import { ResolverError } from "@hobo/core";
import { tryParseSecretRef } from "@hobo/secrets-locators";

export function assertCredentialRef(ref: string, message: string): void {
	if (tryParseSecretRef(ref) === undefined)
		throw new ResolverError("RESOLVER_CREDENTIAL_NOT_A_REF", message);
}
