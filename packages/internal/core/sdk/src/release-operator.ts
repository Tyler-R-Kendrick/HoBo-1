import { setTimeout as sleep } from "node:timers/promises";
import {
	parseReleaseActionRequest,
	parseReleaseActionResponse,
	RELEASE_ACTION_REASONS,
	type ReleaseActionRequest,
	type ReleaseActionResponse,
	SERVICE_FAILURES,
	type ServiceFailureCode,
} from "@hobo/cd-core/service";
import {
	type JsonObject,
	type JsonValue,
	parseBudgetPolicyDocumentJson,
} from "@hobo/core";
import { isJsonArray, isJsonObject, isJsonString } from "@hobo/core/json-value";
import {
	digest,
	fields,
	operationView,
	planView,
	type ReleaseOperationView,
	type ReleasePage,
	type ReleasePlanView,
	type ReleaseView,
	releasePage,
	releaseView,
	validLabel,
} from "./release-views.js";

export type ReleaseCommand = ReleaseActionRequest & {
	actor?: never;
	tenant?: never;
	principal?: never;
};
export interface ReleaseOperatorOptions {
	readonly app: string;
	readonly deadlineMs: number;
	readonly signal: AbortSignal;
	readonly minimumAssurance?: "identical-bytes" | "provider-revision";
	transport(path: string, init: RequestInit): Promise<Response>;
}
type Metadata = Readonly<{ status: number; retryAfterMs?: number }>;
type Failure = Metadata &
	Readonly<{
		ok: false;
		reason:
			| "INVALID_REQUEST"
			| "INVALID_RESPONSE"
			| "ABORTED"
			| "DEADLINE_EXCEEDED"
			| "TRANSPORT_ERROR"
			| "INSUFFICIENT_EVIDENCE"
			| "THROTTLED"
			| ServiceFailureCode;
		remediation?: string;
	}>;
export type ReleaseReadResult<T> =
	| Failure
	| (Metadata & Readonly<{ ok: true; value: T }>);
type ActionResult = Metadata &
	Readonly<{ request: ReleaseCommand; response: ReleaseActionResponse }>;
export type ReleaseActionResult =
	| Failure
	| (ActionResult &
			Readonly<{
				ok: true;
				decision: "accepted";
				response: ReleaseActionResponse & { operationId: string };
			}>)
	| (ActionResult & Readonly<{ ok: true; decision: "inspected" }>)
	| (ActionResult &
			Readonly<{
				ok: false;
				decision: "denied" | "uncertain";
				reason: ReleaseActionResponse["reason"];
			}>)
	| (Metadata &
			Readonly<{
				ok: false;
				request: ReleaseCommand;
				decision: "uncertain";
				reason: "UNKNOWN_OUTCOME";
				cause: Failure["reason"];
			}>);

const fail = (
	reason: Failure["reason"],
	meta: Metadata = { status: 0 },
): Failure => ({
	ok: false,
	reason,
	status: meta.status,
	...(meta.retryAfterMs === undefined
		? undefined
		: { retryAfterMs: meta.retryAfterMs }),
});
const invalid = () => fail("INVALID_REQUEST");

function metadata(response: Response): Metadata {
	const value = response.headers.get("retry-after")?.trim();
	const delay =
		value &&
		(/^[0-9]+$/u.test(value)
			? Number(value) * 1000
			: Math.max(0, Date.parse(value) - Date.now()));
	return {
		status: response.status,
		...(delay !== undefined && delay !== "" && Number.isSafeInteger(delay)
			? { retryAfterMs: delay }
			: undefined),
	};
}

async function readBody(response: Response, signal: AbortSignal) {
	const stream = response.body?.getReader();
	if (!stream) return;
	const decoder = new TextDecoder("utf8", { fatal: true });
	let text = "";
	let length = 0;
	try {
		while (true) {
			signal.throwIfAborted();
			const part = await stream.read();
			if (part.done)
				return parseBudgetPolicyDocumentJson(text + decoder.decode());
			length += part.value.length;
			if (length > 262144) return;
			text += decoder.decode(part.value, { stream: true });
		}
	} finally {
		await stream.cancel();
	}
}

async function exchange(
	options: ReleaseOperatorOptions,
	path: string,
	body?: string,
): Promise<ReleaseReadResult<JsonValue>> {
	const remaining = options.deadlineMs - Date.now();
	if (options.signal.aborted) return fail("ABORTED");
	if (remaining <= 0) return fail("DEADLINE_EXCEEDED");
	if (!Number.isSafeInteger(remaining) || remaining > 2147483647)
		return invalid();
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), remaining);
	const signal = AbortSignal.any([options.signal, controller.signal]);
	let meta: Metadata = { status: 0 };
	const cleanup = new AbortController();
	const stop = new Promise<Failure>((resolve) => {
		signal.addEventListener(
			"abort",
			() =>
				resolve(
					fail(options.signal.aborted ? "ABORTED" : "DEADLINE_EXCEEDED", meta),
				),
			{ once: true, signal: cleanup.signal },
		);
	});
	const request = async (): Promise<ReleaseReadResult<JsonValue>> => {
		const init: RequestInit =
			body === undefined
				? { method: "GET" }
				: {
						method: "POST",
						headers: { "content-type": "application/json" },
						body,
					};
		const send = () =>
			options.transport(path, { ...init, signal, redirect: "error" });
		let response = await send();
		meta = metadata(response);
		if (body === undefined && meta.status === 429) {
			await response.body?.cancel();
			if (
				meta.retryAfterMs === undefined ||
				meta.retryAfterMs >= options.deadlineMs - Date.now()
			)
				return fail("THROTTLED", meta);
			if (meta.retryAfterMs)
				await sleep(meta.retryAfterMs, undefined, { signal });
			signal.throwIfAborted();
			response = await send();
			meta = metadata(response);
			if (meta.status === 429) {
				await response.body?.cancel();
				return fail("THROTTLED", meta);
			}
		}
		if (
			!/^application\/json(?:;|$)/iu.test(
				response.headers.get("content-type") ?? "",
			) ||
			response.redirected
		) {
			await response.body?.cancel();
			return fail("INVALID_RESPONSE", meta);
		}
		const value = await readBody(response, signal);
		return value === undefined
			? fail("INVALID_RESPONSE", meta)
			: { ok: true, ...meta, value };
	};
	try {
		return await Promise.race([stop, request()]);
	} catch {
		return fail(meta.status ? "INVALID_RESPONSE" : "TRANSPORT_ERROR", meta);
	} finally {
		clearTimeout(timeout);
		cleanup.abort();
	}
}

function serviceCode(name: JsonValue | undefined): name is ServiceFailureCode {
	return isJsonString(name) && Object.hasOwn(SERVICE_FAILURES, name);
}
function refusal(data: JsonObject, meta: Metadata): Failure {
	const reasons = data.reasons;
	if (
		fields(data, ["ok", "reasons"]) &&
		isJsonArray(reasons) &&
		reasons.length === 1 &&
		isJsonObject(reasons[0])
	) {
		const code = reasons[0].code;
		if (serviceCode(code)) {
			const spec = SERVICE_FAILURES[code];
			if (
				spec.status === meta.status &&
				reasons[0].remediation === spec.remediation &&
				isJsonString(reasons[0].message) &&
				isJsonString(reasons[0].subject)
			) {
				return { ...fail(code, meta), remediation: spec.remediation };
			}
		}
	}
	return fail("INVALID_RESPONSE", meta);
}

async function read<T extends ReleasePage | ReleaseView>(
	options: ReleaseOperatorOptions,
	path: string,
	check: (value: JsonObject) => value is JsonObject & T,
): Promise<ReleaseReadResult<T>> {
	const result = await exchange(options, path);
	if (!result.ok) return result;
	const data = result.value;
	if (isJsonObject(data) && data.ok === false) return refusal(data, result);
	if (
		result.status !== 200 ||
		!isJsonObject(data) ||
		data.ok !== true ||
		!fields(data, ["ok", "value"]) ||
		!isJsonObject(data.value) ||
		!check(data.value)
	)
		return fail("INVALID_RESPONSE", result);
	const value = data.value;
	if (
		!("items" in value) &&
		options.minimumAssurance &&
		value.assurance !== "identical-bytes" &&
		value.assurance !== options.minimumAssurance
	)
		return fail("INSUFFICIENT_EVIDENCE", result);
	return { ...result, value };
}

function prepare(input: ReleaseCommand) {
	try {
		return parseReleaseActionRequest(input);
	} catch {
		return;
	}
}
async function action(
	options: ReleaseOperatorOptions,
	input: ReleaseCommand,
): Promise<ReleaseActionResult> {
	const request = prepare(input);
	if (!request || request.app !== options.app) return invalid();
	if (options.signal.aborted) return fail("ABORTED");
	if (options.deadlineMs <= Date.now()) return fail("DEADLINE_EXCEEDED");
	const inspection = request.verb === "inspect-source";
	const result = await exchange(
		options,
		`/v1/cd/actions/${request.verb}`,
		JSON.stringify(request),
	);
	const response = result.ok
		? parseReleaseActionResponse(result.value)
		: undefined;
	if (
		!response ||
		RELEASE_ACTION_REASONS[response.reason][0] !== result.status ||
		(response.app &&
			(response.app !== request.app ||
				response.subjectId !== request.subjectId)) ||
		(response.decision === "inspected" && !inspection) ||
		(inspection &&
			(response.decision === "accepted" || response.decision === "uncertain"))
	) {
		const failure = result.ok ? fail("INVALID_RESPONSE", result) : result;
		if (inspection || failure.reason === "INVALID_REQUEST") return failure;
		return {
			...failure,
			request,
			decision: "uncertain",
			reason: "UNKNOWN_OUTCOME",
			cause: failure.reason,
		};
	}
	const common = {
		status: result.status,
		...(result.retryAfterMs === undefined
			? undefined
			: { retryAfterMs: result.retryAfterMs }),
		request,
		response,
	};
	const decision = response.decision;
	if (decision === "inspected") return { ...common, ok: true, decision };
	if (decision === "accepted" && response.operationId)
		return {
			...common,
			ok: true,
			decision,
			response: { ...response, operationId: response.operationId },
		};
	if (decision === "accepted") return fail("INVALID_RESPONSE", result);
	return { ...common, ok: false, decision, reason: response.reason };
}

export function releaseOperator(config: ReleaseOperatorOptions) {
	const options = Object.freeze({
		...config,
		transport: config.transport.bind(config),
	});
	const { app, minimumAssurance } = options;
	if (
		!validLabel(app) ||
		(minimumAssurance !== undefined &&
			minimumAssurance !== "provider-revision" &&
			minimumAssurance !== "identical-bytes")
	)
		throw new TypeError("Invalid release scope");
	return Object.freeze({
		async list({
			limit = 50,
			cursor,
		}: {
			limit?: number;
			cursor?: string;
		} = {}): Promise<ReleaseReadResult<ReleasePage>> {
			if (
				!Number.isInteger(limit) ||
				limit < 1 ||
				limit > 200 ||
				(cursor !== undefined &&
					(!isJsonString(cursor) || !cursor || cursor.length > 512))
			)
				return invalid();
			const query = new URLSearchParams({ app, limit: String(limit) });
			if (cursor) query.set("cursor", cursor);
			return read<ReleasePage>(
				options,
				`/v1/cd/releases?${query}`,
				(value): value is JsonObject & ReleasePage =>
					releasePage(value, app, limit),
			);
		},
		async release(id: string): Promise<ReleaseReadResult<ReleaseView>> {
			if (!digest(id)) return invalid();
			return read<ReleaseView>(
				options,
				`/v1/cd/releases/${id}`,
				(value): value is JsonObject & ReleaseView =>
					releaseView(value, app, id),
			);
		},
		async plan(id: string): Promise<ReleaseReadResult<ReleasePlanView>> {
			if (!digest(id)) return invalid();
			return read<ReleasePlanView>(
				options,
				`/v1/cd/plans/${id}`,
				(value): value is JsonObject & ReleasePlanView =>
					planView(value, app, id),
			);
		},
		async operation(
			id: string,
		): Promise<ReleaseReadResult<ReleaseOperationView>> {
			if (!digest(id)) return invalid();
			return read<ReleaseOperationView>(
				options,
				`/v1/cd/operations/${id}`,
				(value): value is JsonObject & ReleaseOperationView =>
					operationView(value, app, id),
			);
		},
		action: (request: ReleaseCommand) => action(options, request),
	});
}
