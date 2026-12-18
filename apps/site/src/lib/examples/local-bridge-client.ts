import { isJsonObject, isJsonString, type JsonValue } from "../json-inspect.js";

type BridgeGlobal = typeof globalThis & {
	HOBO_EXAMPLES_BRIDGE_URL?: string;
};

function bridgeGlobal(): BridgeGlobal {
	return globalThis as BridgeGlobal;
}

export const LOCAL_BRIDGE_DEFAULT_URL = "http://127.0.0.1:8787";

export type LocalBridgeHealth = {
	readonly ok: boolean;
	readonly docker: boolean;
	readonly composeProject?: string;
	readonly remediation?: string;
};

type MutableLocalBridgeHealth = {
	ok: boolean;
	docker: boolean;
	composeProject?: string;
	remediation?: string;
};

export function resolveLocalBridgeBase(
	override = bridgeGlobal().HOBO_EXAMPLES_BRIDGE_URL,
): string {
	const picked =
		isJsonString(override) && override.trim().length > 0
			? override.trim()
			: LOCAL_BRIDGE_DEFAULT_URL;
	return picked.replace(/\/$/u, "");
}

export function applyLocalBridgeUrlOverride(
	raw: string | null | undefined,
): string {
	const trimmed = raw?.trim();
	if (!trimmed) return resolveLocalBridgeBase();
	const normalized = trimmed.replace(/\/$/u, "");
	bridgeGlobal().HOBO_EXAMPLES_BRIDGE_URL = normalized;
	return normalized;
}

export async function probeLocalBridge(
	baseUrl = resolveLocalBridgeBase(),
): Promise<LocalBridgeHealth> {
	try {
		const response = await fetch(`${baseUrl}/health`, {
			method: "GET",
			signal: AbortSignal.timeout(2_500),
		});
		if (!response.ok) {
			return {
				ok: false,
				docker: false,
				remediation: `Optional local app-ship bridge HTTP ${response.status} at ${baseUrl}. Environment Stations do not need it.`,
			};
		}
		const body: JsonValue = await response.json();
		if (!isJsonObject(body)) {
			return {
				ok: false,
				docker: false,
				remediation: `Optional local app-ship bridge returned non-object JSON at ${baseUrl}.`,
			};
		}
		const health: MutableLocalBridgeHealth = {
			ok: body.ok === true,
			docker: body.docker === true,
		};
		if (isJsonString(body.composeProject))
			health.composeProject = body.composeProject;
		if (isJsonString(body.remediation)) health.remediation = body.remediation;
		return health;
	} catch {
		return {
			ok: false,
			docker: false,
			remediation: `Optional station bridge unreachable at ${baseUrl}. Station Pool works on the static site alone.`,
		};
	}
}

export type LocalBridgeStationRequest = {
	readonly stationId: string;
	readonly targetId: string;
	readonly yardId: string;
	readonly homeStationId: string;
};

export type LocalBridgeStationResult = {
	readonly stationId: string;
	readonly targetId: string;
	readonly yardId: string;
	readonly endpointUrl: string;
	readonly anonymous: true;
};

export async function provisionStationViaLocalBridge(
	input: LocalBridgeStationRequest,
	baseUrl = resolveLocalBridgeBase(),
): Promise<LocalBridgeStationResult> {
	const response = await fetch(`${baseUrl}/station`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(input),
		signal: AbortSignal.timeout(300_000),
	});
	const parsed: JsonValue = await response.json().catch(() => ({}));
	const body = isJsonObject(parsed) ? parsed : {};
	if (!response.ok) {
		const error = isJsonString(body.error) ? body.error : undefined;
		const remediation = isJsonString(body.remediation)
			? body.remediation
			: undefined;
		const detail = remediation
			? `${error ?? "station provision failed"} — ${remediation}`
			: (error ?? `Local bridge station provision failed (${response.status})`);
		throw new Error(detail);
	}
	if (
		body.stationId !== input.stationId ||
		body.targetId !== input.targetId ||
		body.yardId !== input.yardId ||
		!isJsonString(body.endpointUrl)
	) {
		throw new Error(
			"Local bridge response missing or mismatched station details",
		);
	}
	return {
		stationId: body.stationId,
		targetId: body.targetId,
		yardId: body.yardId,
		endpointUrl: body.endpointUrl,
		anonymous: true,
	};
}
