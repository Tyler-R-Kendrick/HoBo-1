import type { JsonValue } from "@hobo/core";
import { constantTimeEqual as safeEqual } from "@hobo/core/constant-time";
import type { ReasonRecord } from "../../_generated/cd_pb.js";
import type {
	CredentialResolver,
	FeedRequest,
	RegistrySources,
} from "../../ports.js";
import { field, parseJson, text, utf8 } from "../json.js";
import { refuse, SOURCE_REASON } from "../reasons.js";
import { gitKey, ociKey, purlKey } from "./keys.js";

export interface WebhookReceiver {
	readonly id: string;
	authenticate(
		headers: ReadonlyMap<string, string>,
		query: URLSearchParams,
		body: Uint8Array,
		secret: WebhookSecret,
	): boolean | Promise<boolean>;
	keys(
		payload: JsonValue | undefined,
		headers: ReadonlyMap<string, string>,
		registrySources?: RegistrySources,
	): readonly string[];
}
export const WEBHOOK_SECRET_SCOPE = "cd:source:nudge";
export const WEBHOOK_MAX_BODY_BYTES = 1_048_576;

export function webhookSecretRef(receiver: string): string {
	return `webhook/${receiver}`;
}

export type NudgeRefusalStatus = 400 | 401 | 404 | 405 | 413;

export type Received = Readonly<{
	receiver: string;
	keys: readonly string[];
}>;

export type ReceiveOutcome =
	| Readonly<{ ok: true; value: Received }>
	| Readonly<{
			ok: false;
			status: NudgeRefusalStatus;
			reasons: readonly ReasonRecord[];
	  }>;

function lower(
	headers: Readonly<Record<string, string>>,
): ReadonlyMap<string, string> {
	return new Map(
		Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]),
	);
}

export { safeEqual };

type MutableSecret = { secret?: string; token?: string };
export type WebhookSecret = Readonly<MutableSecret>;

async function secretFor(
	secrets: CredentialResolver,
	receiver: string,
): Promise<WebhookSecret | undefined> {
	try {
		const value = await secrets.resolve(
			webhookSecretRef(receiver),
			WEBHOOK_SECRET_SCOPE,
		);
		const out: MutableSecret = {};
		if (value.secret) out.secret = value.secret;
		if (value.token) out.token = value.token;
		return out.secret || out.token ? out : undefined;
	} catch {
		return undefined;
	}
}

function keys(...candidates: ReadonlyArray<string | undefined>): string[] {
	return candidates.filter((item): item is string => item !== undefined);
}

function cloudEventKeys(
	payload: JsonValue | undefined,
	headers: ReadonlyMap<string, string>,
	registrySources?: RegistrySources,
): string[] {
	const data = headers.has("ce-type") ? payload : field(payload, "data");
	const subject = field(data, "subject");
	const content = field(subject, "content");
	const strings = [
		headers.get("ce-subject") ?? text(payload, "subject"),
		text(subject, "id"),
		text(content, "url"),
		text(field(content, "repository"), "url"),
		text(field(data, "repository"), "url"),
	].filter((item): item is string => item !== undefined);
	return strings.flatMap((value) => {
		if (value.startsWith("pkg:"))
			return keys(
				registrySources?.purlKey
					? registrySources.purlKey(value)
					: purlKey(value, registrySources),
			);
		if (/^https?:\/\//.test(value)) return keys(gitKey(value));
		return keys(ociKey(value, registrySources));
	});
}

export const cloudEventsReceiver: WebhookReceiver = {
	id: "cloudevents",
	authenticate(headers, _query, _body, { token }) {
		const bearer = headers.get("authorization")?.replace(/^Bearer\s+/i, "");
		return (
			token !== undefined && bearer !== undefined && safeEqual(bearer, token)
		);
	},
	keys: cloudEventKeys,
};

export function registerWebhookReceivers(
	receivers: readonly WebhookReceiver[],
): ReadonlyMap<string, WebhookReceiver> {
	const registry = new Map<string, WebhookReceiver>();
	for (const receiver of receivers) {
		if (
			!/^[a-z0-9][a-z0-9._-]*$/u.test(receiver.id) ||
			registry.has(receiver.id)
		)
			throw new Error(`invalid or duplicate webhook receiver: ${receiver.id}`);
		registry.set(receiver.id, receiver);
	}
	return registry;
}
const standardReceivers = registerWebhookReceivers([cloudEventsReceiver]);
export async function receiveWebhook(
	request: FeedRequest,
	secrets: CredentialResolver,
	receivers: ReadonlyMap<string, WebhookReceiver> = standardReceivers,
	registrySources?: RegistrySources,
): Promise<ReceiveOutcome> {
	const [path = "", search] = request.path.split("?", 2);
	const receiver = path.split("/").filter(Boolean).at(-1) ?? "";
	const adapter = receivers.get(receiver);
	const query = new URLSearchParams(search);
	if (!adapter) {
		return {
			ok: false,
			status: 404,
			reasons: refuse(
				SOURCE_REASON.invalid,
				`no webhook receiver at ${request.path.split("?")[0]}`,
				`post to .../nudge/<receiver>, one of ${[...receivers.keys()].join(", ")}`,
				"path",
			).reasons,
		};
	}
	if (request.method.toUpperCase() !== "POST") {
		return {
			ok: false,
			status: 405,
			reasons: refuse(
				SOURCE_REASON.invalid,
				"webhooks are POST",
				"configure the sender to POST",
				receiver,
			).reasons,
		};
	}
	if (request.body.byteLength > WEBHOOK_MAX_BODY_BYTES) {
		return {
			ok: false,
			status: 413,
			reasons: refuse(
				SOURCE_REASON.invalid,
				"webhook body too large",
				"send event notifications, not artifacts",
				receiver,
			).reasons,
		};
	}
	const headers = lower(request.headers);
	const secret = await secretFor(secrets, receiver);
	let authenticated = false;
	if (secret) {
		try {
			authenticated =
				(await adapter.authenticate(headers, query, request.body, secret)) ===
				true;
		} catch {
			authenticated = false;
		}
	}
	if (!authenticated) {
		return {
			ok: false,
			status: 401,
			reasons: refuse(
				SOURCE_REASON.unverifiedTrigger,
				`${receiver} webhook failed authentication; nothing was scheduled`,
				`configure the sender with the secret stored at ${webhookSecretRef(receiver)}`,
				receiver,
			).reasons,
		};
	}
	const payload =
		request.body.byteLength === 0 ? undefined : parseJson(utf8(request.body));
	if (request.body.byteLength > 0 && payload === undefined) {
		return {
			ok: false,
			status: 400,
			reasons: refuse(
				SOURCE_REASON.invalid,
				"webhook body is not JSON",
				"send JSON payloads",
				receiver,
			).reasons,
		};
	}
	const found = adapter.keys(payload, headers, registrySources);
	return { ok: true, value: { receiver, keys: [...new Set(found)].sort() } };
}
