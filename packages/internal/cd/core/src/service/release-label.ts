import {
	containsProviderCredential,
	EMBEDDED_ACCESS_CREDENTIAL,
} from "@hobo/secrets-locators/credential-patterns";
import { isJsonString } from "../freight/json.js";

const textPattern = /^[A-Za-z0-9][A-Za-z0-9_+:./-]{0,255}$/u;
export function safeText<T>(v: T) {
	if (
		!isJsonString(v) ||
		!textPattern.test(v) ||
		v.includes("://") ||
		/^eyJ[A-Za-z0-9_-]+\.eyJ/u.test(v) ||
		containsProviderCredential(v) ||
		EMBEDDED_ACCESS_CREDENTIAL.test(v)
	)
		return;
	return v;
}
