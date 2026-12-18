import type { CredentialResolver } from "@hobo/cd-core";
import type { ReleaseActionRequest } from "@hobo/cd-core/service";
import { ownerStore, ownerStoreSessionEnvironment } from "@hobo/ci";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import {
	createBoundedFetchTransport,
	guardTransport,
	type TrustedVault,
} from "@hobo-labs/core";
import { z } from "zod";
import { ownerStoreEnvironment } from "./owner-store-env.js";
import { createOwnerStoreSessions } from "./owner-store-session.js";

const sessionEntry = "HOBO_CD_OPERATOR_SESSION";
const session = z.strictObject({
	origin: z.string().max(2048),
	token: z
		.string()
		.max(8192)
		.regex(/^[!-~]+$/u),
});
export type CdReleaseClient = Readonly<{
	cwd: string;
	env: NodeJS.ProcessEnv;
	credentials?: CredentialResolver;
	fetch?: typeof fetch;
}>;
export function createCdOwnerSessions({
	cwd,
	env,
}: Pick<CdReleaseClient, "cwd" | "env">) {
	async function open(family: "ci" | "cd", vault: TrustedVault) {
		const settings = await ownerStoreSessionEnvironment({ cwd }, env);
		return ownerStore(family, vault, {
			cwd,
			env: ownerStoreEnvironment(settings),
			workloadOidc: env,
			noBrowser: true,
		});
	}
	return createOwnerStoreSessions({
		signIn: async ({ vault }) => ({
			kind: "owner",
			owner: await open("cd", vault),
		}),
		relayFolder: async ({ vault }) => (await open("ci", vault)).opened,
	});
}
async function ownerSession(client: CdReleaseClient) {
	const { cwd, env, credentials } = client;
	if (credentials)
		return (await credentials.resolve(`owner://${sessionEntry}`, "cd-operator"))
			.token;
	const sessions = createCdOwnerSessions({ cwd, env });
	try {
		const established = await sessions.establish(cwd, "cd");
		if (established.status !== "established") return;
		return (
			await sessions
				.credentials(cwd, "cd")
				.resolve(`owner://${sessionEntry}`, "cd-operator")
		).token;
	} finally {
		await sessions.close();
	}
}
export async function openCdReleaseSession(client: CdReleaseClient) {
	const material = await ownerSession(client);
	if (!material) return;
	const { origin, token } = session.parse(
		parseBudgetPolicyDocumentJson(material),
	);
	const endpoint = new URL(origin);
	if (
		endpoint.protocol !== "https:" ||
		endpoint.origin !== origin ||
		endpoint.username ||
		endpoint.password
	)
		return;
	const defaultTimeoutMs = 15_000;
	const deliveryTimeoutMs = 60_000;
	const maxResponseBytes = 4 * 1024 * 1024;
	async function send(
		path: string,
		requestTimeout: number,
		body?: string,
		signal?: AbortSignal | null,
	) {
		const guarded = guardTransport(
			createBoundedFetchTransport({
				fetchImpl: async (url, init) => {
					const response = await (client.fetch ?? globalThis.fetch)(url, {
						...init,
						...(signal && {
							signal: init?.signal
								? AbortSignal.any([signal, init.signal])
								: signal,
						}),
					});
					if (response.redirected) {
						await response.body?.cancel();
						throw new Error("Unexpected operator redirect.");
					}
					return response;
				},
			}),
			{
				allowedHosts: [endpoint.hostname],
				allowedPorts: [endpoint.port || "443"],
				allowedPathPrefixes: [
					"/v1/cd/releases",
					"/v1/cd/plans/",
					"/v1/cd/operations/",
					"/v1/cd/actions/",
				],
				maxTimeoutMs: body === undefined ? defaultTimeoutMs : deliveryTimeoutMs,
				maxResponseBytes,
			},
		);
		const response = await guarded({
			method: body === undefined ? "GET" : "POST",
			url: origin + path,
			headers: {
				authorization: `Bearer ${token}`,
				accept: "application/json",
				...(body !== undefined && { "content-type": "application/json" }),
			},
			...(body !== undefined && { body }),
			timeoutMs: requestTimeout,
			maxResponseBytes,
		});
		if (
			!/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(
				response.headers["content-type"] ?? "",
			)
		)
			throw new Error("Invalid release response.");
		return response;
	}
	return {
		read(path: string, timeout?: number) {
			return send(
				path,
				Math.min(timeout ?? defaultTimeoutMs, defaultTimeoutMs),
			);
		},
		preview(request: ReleaseActionRequest) {
			if (request.verb !== "propose")
				throw new Error("Invalid proposal preview.");
			return send(
				"/v1/cd/actions/preview-proposal",
				defaultTimeoutMs,
				JSON.stringify(request),
			);
		},
		async action(request: ReleaseActionRequest) {
			const { releaseOperator } = await import(
				"@hobo-labs/platform-sdk/operators"
			);
			const timeoutMs =
				request.verb === "execute" || request.verb === "recover"
					? deliveryTimeoutMs
					: defaultTimeoutMs;
			return releaseOperator({
				app: request.app,
				deadlineMs: Date.now() + timeoutMs,
				signal: new AbortController().signal,
				async transport(path, init) {
					if (
						path !== `/v1/cd/actions/${request.verb}` ||
						init.method !== "POST" ||
						init.redirect !== "error"
					)
						throw new Error("Invalid release action.");
					const body = z.string().max(65536).parse(init.body);
					const response = await send(path, timeoutMs, body, init.signal);
					return new Response(response.body, {
						status: response.status,
						headers: response.headers,
					});
				},
			}).action(request);
		},
	};
}
