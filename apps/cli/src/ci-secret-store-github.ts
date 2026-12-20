import type { CredentialResolver } from "@hobo/cd-core";
import {
	type GithubOidcSubject,
	resolveGithubOidcSubject,
} from "@hobo/secrets-claim-adapters";
import { githubAppInstallationRef } from "@hobo/secrets-locators/github-app";

import { loadRelayYard } from "./ci-relay-yard.js";
import {
	type CiSecretStoreInput,
	SecretStoreBindingRefusal,
} from "./ci-secret-store.js";
import { isJsonString } from "./json.js";

export async function relayRepository(
	cwd: string,
	values: CiSecretStoreInput["values"],
): Promise<string | undefined> {
	const flag = values.repo;
	if (isJsonString(flag) && flag !== "") return flag;
	const yardRepo = (await loadRelayYard(cwd))?.properties.repository;
	return isJsonString(yardRepo) && yardRepo !== "" ? yardRepo : undefined;
}

export const SECRET_STORE_GITHUB_APP_REQUIRED =
	"HOBO_CI_SECRET_STORE_GITHUB_APP_REQUIRED";

async function githubAppToken(
	repository: string,
	credentials: CredentialResolver | undefined,
): Promise<string> {
	const refusal = new SecretStoreBindingRefusal(
		SECRET_STORE_GITHUB_APP_REQUIRED,
		`hobo ci secret-store reads ${repository} on GitHub only through HoBo's GitHub App: connect the owner's store with HoBo MCP's choose_secret_store, create and install the App with hobo ci app create, then re-run.`,
	);
	if (credentials === undefined) throw refusal;
	let ref: string;
	try {
		ref = githubAppInstallationRef(repository);
	} catch {
		throw refusal;
	}
	const material = await credentials
		.resolve(ref, "ci-secret-store")
		.catch(() => undefined);
	const token = material?.token;
	if (!token) throw refusal;
	return token;
}

export async function resolveDeploySubject(input: {
	readonly repository: string;
	readonly credentials: CredentialResolver | undefined;
	readonly fetch?: typeof fetch;
}): Promise<GithubOidcSubject> {
	return resolveGithubOidcSubject({
		repository: input.repository,
		token: await githubAppToken(input.repository, input.credentials),
		...(input.fetch !== undefined ? { fetch: input.fetch } : undefined),
	});
}
