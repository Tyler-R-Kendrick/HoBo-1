import { githubActionsJwtSource, oidcAuth } from "@hobo/secrets-infisical";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	parseJsonTree,
} from "../../../json-inspect.js";
import { runWorkload } from "../worker.js";
import { federatedModels } from "./models.js";
import { service } from "./providers.js";
import { infisicalStore } from "./store.js";
import { authorizedWorkload } from "./workload.js";

function identifier(value: JsonObject[string] | undefined) {
	if (!isJsonNumber(value) || !Number.isSafeInteger(value) || value < 1)
		throw Error("Select a connected repository.");
	return value;
}

export async function runProtectedJob(
	body: JsonObject,
	send = fetch,
	source = githubActionsJwtSource,
) {
	const { scope, store, input, kind, saved = [], oidc = {} } = body;
	if (
		!isJsonObject(scope) ||
		!isJsonObject(input) ||
		!isJsonObject(oidc) ||
		!isJsonArray(saved) ||
		input.keys !== undefined ||
		input.endpoints !== undefined ||
		Object.keys(input).some((id) => service(id)) ||
		body.id
	)
		throw Error("A protected job requires repository and store settings.");
	const project = {
		repositoryId: identifier(scope.repositoryId),
		ownerId: identifier(scope.ownerId),
		appId: identifier(scope.appId),
		installationId: identifier(scope.installationId),
	};
	async function assertion(audience: string) {
		const token = await source({ audience, fetch: send })();
		const claims = parseJsonTree(
			Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
		);
		if (
			!isJsonObject(claims) ||
			claims.iss !== "https://token.actions.githubusercontent.com" ||
			claims.aud !== audience ||
			claims.repository_id !== String(project.repositoryId) ||
			claims.repository_owner_id !== String(project.ownerId) ||
			claims.ref !== "refs/heads/main" ||
			claims.event_name !== "workflow_dispatch" ||
			claims.environment !== "hobo-examples" ||
			!isJsonNumber(claims.exp) ||
			claims.exp * 1000 <= Date.now()
		)
			throw Error("Use a protected GitHub Actions job for this repository.");
		return token;
	}
	const models = federatedModels(oidc, assertion, send);
	if (Object.keys(models).length && kind !== "gateway")
		throw Error("Choose the AI gateway.");
	if (!saved.length) {
		if (kind !== "gateway" || !Object.keys(models).length)
			throw Error("Select a connected provider.");
		return runWorkload(kind, { ...input, keys: {} }, send, models);
	}
	if (
		saved.some((id) => isJsonString(id) && Object.hasOwn(oidc, id)) ||
		!isJsonObject(store) ||
		!isJsonString(store.identity)
	)
		throw Error("Choose a single sign-in per provider.");
	const token = await assertion(
		store.region === "eu"
			? "https://eu.infisical.com"
			: "https://app.infisical.com",
	);
	const port = infisicalStore(
		store,
		oidcAuth({ identityId: store.identity, jwt: async () => token }),
		send,
	);
	const request = await authorizedWorkload(port, project, body);
	return runWorkload(request.kind, request.input, send, models);
}
