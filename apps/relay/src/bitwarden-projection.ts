import { verifyVercelOidcToken } from "@vercel/oidc";
import { z } from "zod";
import {
	type BitwardenBinding,
	bitwardenAudience,
	parseBitwardenBinding,
} from "./bitwarden-binding.js";
import { parseRelayRuntimeConfig } from "./preflight.js";
import { RELAY_RUNTIME_CONFIG_KEYS } from "./relay-runtime-config-schema.js";

const headers = { "Cache-Control": "private, no-store", Vary: "Authorization" };
const refuse = (status: number) => new Response(null, { status, headers });
const lifetimeSeconds = 7200;

function singleUse() {
	const used = new Map<string, number>();
	return (id: string, expires: number) => {
		const now = Date.now() / 1000;
		if (expires <= now || used.has(id)) return false;
		if (used.size >= 16384) {
			for (const [key, until] of used) if (until <= now) used.delete(key);
			if (used.size >= 16384) return false;
		}
		used.set(id, expires);
		return true;
	};
}

export function createBitwardenProjection(
	options: Readonly<{
		binding: BitwardenBinding;
		deploymentId: string;
		read: () => Promise<Readonly<Record<string, string>>>;
		verify?: (
			token: string,
			options: NonNullable<Parameters<typeof verifyVercelOidcToken>[1]>,
		) => Promise<
			Pick<
				Awaited<ReturnType<typeof verifyVercelOidcToken>>,
				"payload" | "protectedHeader"
			>
		>;
		signal?: AbortSignal;
	}>,
) {
	const binding = parseBitwardenBinding(JSON.stringify(options.binding));
	const { deploymentId, read, signal } = options;
	if (!binding || !/^dpl_[A-Za-z0-9]{1,100}$/u.test(deploymentId))
		throw new Error("Invalid Bitwarden projection target");
	const issuer = `https://oidc.vercel.com/${binding.vercelTeamSlug}`;
	const audience = bitwardenAudience(binding);
	const subject = [
		"owner",
		binding.vercelTeamSlug,
		"project",
		binding.vercelProjectName,
		"environment",
		binding.environment,
	].join(":");
	const verify = options.verify ?? verifyVercelOidcToken;
	const consume = singleUse();
	let inFlight = 0;
	const authorize = async (token: string) => {
		const { payload: p, protectedHeader } = await verify(token, {
			projectId: binding.vercelProjectId,
			ownerId: binding.vercelTeamId,
			environment: binding.environment,
			algorithms: ["RS256"],
			issuer,
			audience,
			subject,
			requiredClaims: ["iat", "exp", "nbf", "jti"],
			maxTokenAge: lifetimeSeconds,
		});
		if (
			!protectedHeader.kid ||
			p.aud !== audience ||
			p.owner_id !== binding.vercelTeamId ||
			p.project_id !== binding.vercelProjectId ||
			p.environment !== binding.environment ||
			p.deployment_id !== deploymentId ||
			p.owner !== binding.vercelTeamSlug ||
			p.project !== binding.vercelProjectName ||
			p.exp === undefined ||
			p.iat === undefined ||
			p.exp - p.iat > lifetimeSeconds ||
			p.jti === undefined ||
			!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(
				p.jti,
			) ||
			!consume(p.jti, p.exp)
		)
			return;
		return p.exp;
	};
	return async (request: Request): Promise<Response> => {
		if (
			request.method !== "GET" ||
			request.url !== audience ||
			request.body !== null
		)
			return refuse(404);
		const auth = request.headers.get("authorization");
		if (!auth || auth.length > 8192 || !auth.startsWith("Bearer "))
			return refuse(401);
		if (signal?.aborted || request.signal.aborted) return refuse(503);
		if (inFlight >= 16) return refuse(429);
		inFlight++;
		try {
			const expires = await authorize(auth.slice(7)).catch(() => undefined);
			if (!expires) return refuse(403);
			if (signal?.aborted || request.signal.aborted) return refuse(503);
			const source = await read();
			if (
				signal?.aborted ||
				request.signal.aborted ||
				Date.now() >= expires * 1000
			)
				return refuse(503);
			const entries: Record<string, string> = {};
			for (const key of RELAY_RUNTIME_CONFIG_KEYS) {
				if (!Object.hasOwn(source, key)) continue;
				const value = z.string().parse(source[key]);

				entries[key] = value;
			}
			parseRelayRuntimeConfig(entries);
			return Response.json({ entries }, { headers });
		} catch {
			return refuse(503);
		} finally {
			inFlight--;
		}
	};
}
