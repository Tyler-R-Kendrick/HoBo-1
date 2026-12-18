import type { CredentialResolver } from "@hobo/cd-core";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import { isJsonObject, isJsonString } from "@hobo/core/json";

export async function resolveAwsCredential(
	credentials: CredentialResolver,
	ref: string,
	scope: string,
): ReturnType<CredentialResolver["resolve"]> {
	const material = (await credentials.resolve(ref, scope)).token;
	try {
		if (material && Buffer.byteLength(material) <= 16384) {
			const data = parseBudgetPolicyDocumentJson(material);
			if (
				isJsonObject(data) &&
				isJsonString(data.accessKeyId) &&
				data.accessKeyId &&
				isJsonString(data.secretAccessKey) &&
				data.secretAccessKey
			) {
				const access = {
					accessKeyId: data.accessKeyId,
					secretAccessKey: data.secretAccessKey,
				};
				if (data.sessionToken === undefined) return access;
				if (isJsonString(data.sessionToken) && data.sessionToken)
					return { ...access, sessionToken: data.sessionToken };
			}
		}
	} catch {
		throw new Error("Invalid owner credential");
	}
	throw new Error("Invalid owner credential");
}
