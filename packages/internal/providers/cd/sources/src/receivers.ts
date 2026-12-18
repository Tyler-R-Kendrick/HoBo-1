import { createHmac } from "node:crypto";
import type { RegistrySources } from "@hobo/cd-core";
import {
	field,
	gitKey,
	list,
	ociKey,
	parseJson,
	purlKey,
	safeEqual,
	text,
	type WebhookReceiver,
	type WebhookSecret,
} from "@hobo/cd-core/sources";
import type { JsonValue } from "@hobo/core";

const receiverIds = Object.freeze([
	"github",
	"gitlab",
	"bitbucket",
	"gitea",
	"forgejo",
	"harbor",
	"dockerhub",
	"ghcr",
	"ecr",
	"artifact-registry",
] as const);
type ReceiverId = (typeof receiverIds)[number];
function hmacHex(secret: string, body: Uint8Array): string {
	return createHmac("sha256", secret).update(body).digest("hex");
}

function authenticate(
	receiver: ReceiverId,
	headers: ReadonlyMap<string, string>,
	query: URLSearchParams,
	body: Uint8Array,
	secret: WebhookSecret,
): boolean {
	const hmac = (value: string | undefined, prefix: string) =>
		secret.secret !== undefined &&
		value !== undefined &&
		safeEqual(value, `${prefix}${hmacHex(secret.secret, body)}`);
	const token = (value: string | undefined) =>
		secret.token !== undefined &&
		value !== undefined &&
		safeEqual(value, secret.token);
	switch (receiver) {
		case "github":
		case "ghcr":
			return hmac(headers.get("x-hub-signature-256"), "sha256=");
		case "bitbucket":
			return hmac(headers.get("x-hub-signature"), "sha256=");
		case "gitea":
			return hmac(headers.get("x-gitea-signature"), "");
		case "forgejo":
			return hmac(
				headers.get("x-forgejo-signature") ?? headers.get("x-gitea-signature"),
				"",
			);
		case "gitlab":
			return token(headers.get("x-gitlab-token"));
		case "harbor":
			return token(headers.get("authorization"));
		case "ecr":
			return token(headers.get("authorization")?.replace(/^Bearer\s+/i, ""));
		case "dockerhub":
		case "artifact-registry":
			return token(query.get("token") ?? undefined);
		default:
			return false;
	}
}

function keys(...candidates: ReadonlyArray<string | undefined>): string[] {
	return candidates.filter((item): item is string => item !== undefined);
}

function githubKeys(
	payload: JsonValue,
	event: string,
	registries?: RegistrySources,
): string[] {
	if (event === "package" || event === "registry_package") {
		const pkg = field(
			payload,
			event === "package" ? "package" : "registry_package",
		);
		const type = (text(pkg, "package_type") ?? "").toLowerCase();
		const url = text(field(pkg, "package_version"), "package_url");
		if (type === "container" || type === "docker")
			return keys(url ? ociKey(url, registries) : undefined);
		const name = text(pkg, "name");
		const namespace =
			text(field(pkg, "namespace") ?? field(payload, "repository"), "login") ??
			text(field(payload, "organization"), "login");
		if (type === "npm" && name)
			return keys(
				purlKey(
					`pkg:npm/${namespace ? `%40${namespace}/` : ""}${name}`,
					registries,
				),
			);
		return [];
	}
	const repository = field(payload, "repository");
	return keys(
		...[text(repository, "clone_url"), text(repository, "html_url")].map(
			(url) => (url ? gitKey(url) : undefined),
		),
	);
}

function payloadKeys(
	receiver: ReceiverId,
	payload: JsonValue | undefined,
	headers: ReadonlyMap<string, string>,
	registries?: RegistrySources,
): string[] {
	switch (receiver) {
		case "github":
		case "ghcr":
			return payload === undefined
				? []
				: githubKeys(payload, headers.get("x-github-event") ?? "", registries);
		case "gitlab":
			return keys(
				gitKey(
					text(field(payload, "project"), "git_http_url") ??
						text(field(payload, "repository"), "git_http_url") ??
						"",
				),
			);
		case "bitbucket":
			return keys(
				gitKey(
					text(
						field(field(field(payload, "repository"), "links"), "html"),
						"href",
					) ?? "",
				),
			);
		case "gitea":
		case "forgejo":
			return keys(
				gitKey(text(field(payload, "repository"), "clone_url") ?? ""),
			);
		case "harbor":
			return list(field(payload, "event_data"), "resources").flatMap((item) =>
				keys(ociKey(text(item, "resource_url") ?? "", registries)),
			);
		case "dockerhub": {
			const name = text(field(payload, "repository"), "repo_name");
			return name ? keys(ociKey(`docker.io/${name}`, registries)) : [];
		}
		case "ecr": {
			const detail = field(payload, "detail");
			const repository = text(detail, "repository-name");
			const account = text(payload, "account");
			const region = text(payload, "region");
			return repository && account && region
				? keys(
						ociKey(
							`${account}.dkr.ecr.${region}.amazonaws.com/${repository}`,
							registries,
						),
					)
				: [];
		}
		case "artifact-registry": {
			const encoded = text(field(payload, "message"), "data");
			const message = encoded
				? parseJson(Buffer.from(encoded, "base64").toString("utf8"))
				: undefined;
			return keys(
				...[text(message, "digest"), text(message, "tag")].map((item) =>
					item ? ociKey(item, registries) : undefined,
				),
			);
		}
		default:
			return [];
	}
}

export const webhookReceivers: readonly WebhookReceiver[] = receiverIds.map(
	(id) => ({
		id,
		authenticate: (headers, query, body, secret) =>
			authenticate(id, headers, query, body, secret),
		keys: (payload, headers, registries) =>
			payloadKeys(id, payload, headers, registries),
	}),
);
