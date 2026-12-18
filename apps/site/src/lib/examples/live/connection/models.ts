import {
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	parseJsonTree,
} from "../../../json-inspect.js";
import type { FederatedModels } from "../gateway/index.js";

function id(value: JsonObject[string] | undefined) {
	if (!isJsonString(value) || !/^[a-zA-Z0-9_.-]{1,200}$/u.test(value))
		throw Error("Check the provider identity.");
	return value;
}

export function federatedModels(
	bindings: JsonObject,
	assertion: (audience: string) => Promise<string>,
	send: typeof fetch,
) {
	const result: FederatedModels = {};
	async function exchange(url: string, body: JsonObject) {
		const response = await send(url, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "omit",
			redirect: "error",
			cache: "no-store",
			signal: AbortSignal.timeout(15000),
			body: JSON.stringify(body),
		});
		if (!response.ok) throw Error("The provider declined federation.");
		const data = parseJsonTree(await response.text());
		if (
			!isJsonObject(data) ||
			data.token_type !== "Bearer" ||
			!isJsonNumber(data.expires_in) ||
			data.expires_in <= 0 ||
			!isJsonString(data.access_token) ||
			!/^[!-~]{1,16384}$/u.test(data.access_token)
		)
			throw Error("The provider returned an invalid grant.");
		return data.access_token;
	}
	for (const [tag, config] of Object.entries(bindings)) {
		if (!isJsonObject(config)) throw Error("Missing federation settings.");
		if (tag === "openai") {
			const identity_provider_id = id(config.identity_provider_id);
			const service_account_id = id(config.service_account_id);
			result.openai = async () =>
				exchange("https://auth.openai.com/oauth/token", {
					grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
					subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
					subject_token: await assertion("https://api.openai.com/v1"),
					identity_provider_id,
					service_account_id,
				});
		} else if (tag === "anthropic") {
			const federation_rule_id = id(config.federation_rule_id);
			const organization_id = id(config.organization_id);
			const workspace_id = id(config.workspace_id);
			result.anthropic = async () =>
				exchange("https://api.anthropic.com/v1/oauth/token", {
					grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
					assertion: await assertion("https://api.anthropic.com"),
					federation_rule_id,
					organization_id,
					workspace_id,
				});
		} else throw Error("Use a connected provider for this model.");
	}
	return result;
}
