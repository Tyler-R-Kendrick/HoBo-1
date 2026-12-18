import {
	ACCESS_EVENTS,
	type AccessEvent,
	createAccessEvent,
} from "./events.js";
import type { IsolationClass } from "./types.js";
import { parseIsolationClass } from "./types.js";

export type OverlayJoinRequest = Readonly<{
	callerClass: IsolationClass | null;
	targetClass: IsolationClass;
	crossEnvGrantId?: string;
	hasElevatedCapability?: boolean;
}>;

export type OverlayJoinDecision = Readonly<{
	allowed: boolean;
	code: string;
	reason: string;
}>;

export function evaluateOverlayJoin(
	request: OverlayJoinRequest,
): OverlayJoinDecision {
	const caller = request.callerClass;
	if (caller === null) {
		return {
			allowed: false,
			code: "env-missing",
			reason: "caller isolation class missing — fail closed",
		};
	}
	if (caller === request.targetClass) {
		if (caller === "local-dev") {
			return {
				allowed: false,
				code: "local-dev-no-remote-overlay",
				reason:
					"local-dev is air-gapped; no remote overlay join (use portless / loopback)",
			};
		}
		return {
			allowed: true,
			code: "same-env",
			reason: "same isolation class overlay join",
		};
	}
	if (request.crossEnvGrantId || request.hasElevatedCapability) {
		return {
			allowed: true,
			code: "explicit-grant",
			reason: "explicit time-bound grant or elevated capability",
		};
	}
	return {
		allowed: false,
		code: "cross-env-overlay-denied",
		reason: `overlay join from ${caller} to ${request.targetClass} denied without grant`,
	};
}

export function recordOverlayJoinDenied(input: {
	readonly tenant: string;
	readonly actor: string;
	readonly decision: OverlayJoinDecision;
	readonly events?: AccessEvent[];
}): AccessEvent {
	const evt = createAccessEvent({
		type: ACCESS_EVENTS.OverlayJoinDenied,
		tenant: input.tenant,
		actor: input.actor,
		data: {
			code: input.decision.code,
			reason: input.decision.reason,
		},
	});
	input.events?.push(evt);
	return evt;
}

export function assertLocalNamedEndpointBackend(input: {
	readonly mode: "local" | "overlay";
	readonly backendUrl: string;
	readonly resourceEnv?: string;
}): { ok: true } | { ok: false; code: string; reason: string } {
	if (input.mode !== "local") {
		return { ok: true };
	}
	const env = parseIsolationClass(input.resourceEnv ?? "local-dev");
	if (env !== "local-dev") {
		return {
			ok: false,
			code: "local-airgap-env",
			reason:
				env === null
					? `local mode cannot bind resource with unrecognised env ${input.resourceEnv}`
					: `local mode cannot bind resource with env ${env}`,
		};
	}
	let hostname: string;
	try {
		const endpoint = new URL(input.backendUrl);
		hostname = endpoint.hostname.toLowerCase();
		if (
			!["http:", "https:"].includes(endpoint.protocol) ||
			endpoint.username ||
			endpoint.password
		) {
			return {
				ok: false,
				code: "local-airgap-non-loopback",
				reason: "local endpoints require a loopback HTTP URL",
			};
		}
	} catch {
		return {
			ok: false,
			code: "local-airgap-non-loopback",
			reason: "invalid local endpoint URL",
		};
	}
	if (
		hostname !== "localhost" &&
		hostname !== "127.0.0.1" &&
		hostname !== "[::1]" &&
		hostname !== "0.0.0.0" &&
		!hostname.endsWith(".hobo.localhost")
	) {
		return {
			ok: false,
			code: "local-airgap-non-loopback",
			reason: `local mode backend host ${hostname} is not loopback`,
		};
	}
	return { ok: true };
}

export function hoboDevOverlayJoinAllowed(): false {
	return false;
}
