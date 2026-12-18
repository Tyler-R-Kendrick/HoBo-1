import {
	createInfisicalClient,
	createInfisicalSecretsPort,
	type InfisicalAuth,
	parseInfisicalBinding,
} from "@hobo/secrets-infisical";
import { isJsonString, type JsonObject } from "../../../json-inspect.js";
import { service } from "./providers.js";

export type Project = Readonly<{
	appId: number;
	ownerId: number;
	installationId: number;
	repositoryId: number;
}>;
export const appEntry = "HOBO_EXAMPLES_GITHUB_APP";
export function entry(project: Project, id: string) {
	if (!service(id) && id !== "targets" && id !== "enabled")
		throw Error("Unknown connection.");
	return [
		"HOBO_EX",
		project.appId,
		project.installationId,
		project.repositoryId,
		id.toUpperCase(),
	].join("_");
}

export interface OwnerStore {
	names(): Promise<Set<string>>;
	resolve(reference: `owner://${string}`): Promise<string>;
	write(name: string, value: string): Promise<void>;
}

export function infisicalStore(
	input: JsonObject,
	auth: InfisicalAuth,
	send = fetch,
): OwnerStore {
	const client = createInfisicalClient({
		binding: parseInfisicalBinding({
			siteUrl:
				input.region === "eu"
					? "https://eu.infisical.com"
					: "https://app.infisical.com",
			projectId: isJsonString(input.project) ? input.project : undefined,
			environment: isJsonString(input.environment)
				? input.environment
				: undefined,
			secretPath: isJsonString(input.folder) ? input.folder : undefined,
		}),
		auth,
		fetch: send,
	});
	const port = createInfisicalSecretsPort({ client });
	return {
		async names() {
			return new Set((await client.listSecretNames()).map((s) => s.secretKey));
		},
		async resolve(ref) {
			if (!/^owner:\/\/HOBO_EX[A-Z0-9_]+$/u.test(ref))
				throw Error("Invalid owner reference.");
			const value = await port.access(ref.slice("owner://".length));
			if (value.status !== "ok" || !value.material)
				throw Error("Unlock the owner store and try again.");
			return value.material;
		},
		async write(name, value) {
			if (name === appEntry) {
				if (!(await client.createSecret(name, value)))
					throw Error("An App already exists.");
			} else await port.put(name, value);
		},
	};
}
export function personalStore(input: JsonObject, send = fetch) {
	const accessToken = input.accessToken;
	if (!isJsonString(accessToken) || !/^[!-~]{1,16384}$/u.test(accessToken))
		throw Error("Enter a valid access token.");
	return infisicalStore(input, { method: "access-token", accessToken }, send);
}
