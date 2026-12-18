import { randomUUID } from "node:crypto";
import { getVercelOidcToken } from "@vercel/oidc";
import { z } from "zod";
import {
	type BitwardenBinding,
	bitwardenAudience,
} from "./bitwarden-binding.js";
import { RELAY_RUNTIME_CONFIG_KEYS } from "./relay-runtime-config-schema.js";
import { readBoundedJsonResponse } from "./ship/bounded-json-response.js";

const document = z.strictObject({
	entries: z.record(
		z.string().refine((key) => RELAY_RUNTIME_CONFIG_KEYS.includes(key)),
		z.string().max(131072),
	),
});
export class ProjectionError extends Error {
	constructor(readonly denied: boolean) {
		super(
			denied
				? "Bitwarden relay projection denied"
				: "Bitwarden relay projection unavailable",
		);
	}
}

export type WorkloadJwt = (options: {
	audience: string;
	skipCache: true;
	jti: string;
}) => Promise<string>;

export function bitwardenSource(
	binding: BitwardenBinding,
	options: { workloadJwt?: WorkloadJwt; fetch?: typeof fetch },
) {
	const audience = bitwardenAudience(binding);
	return Object.freeze({
		kind: "bitwarden-oidc" as const,
		async read() {
			const mint = options.workloadJwt ?? getVercelOidcToken;
			const jwt = await mint({
				audience,
				skipCache: true,
				jti: randomUUID(),
			}).catch(() => {
				throw new ProjectionError(true);
			});
			if (!jwt) throw new ProjectionError(true);
			try {
				const response = await (options.fetch ?? fetch)(audience, {
					method: "GET",
					headers: {
						Authorization: `Bearer ${jwt}`,
						Accept: "application/json",
					},
					cache: "no-store",
					redirect: "error",
					credentials: "omit",
					signal: AbortSignal.timeout(10000),
				});
				if (
					response.status !== 200 ||
					response.redirected ||
					response.headers.get("content-type")?.split(";")[0] !==
						"application/json"
				) {
					await response.body?.cancel().catch(() => {});
					throw new ProjectionError(
						response.status === 403 || response.status === 401,
					);
				}
				return document.parse(await readBoundedJsonResponse(response)).entries;
			} catch (error) {
				throw error instanceof ProjectionError
					? error
					: new ProjectionError(false);
			}
		},
	});
}
