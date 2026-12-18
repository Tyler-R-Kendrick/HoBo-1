// Package URLs (purl spec) at the ingest boundary: attestation subjects and
// CDEvent artifact ids are purls. Parsing is total: anything that is not a
// purl returns undefined, never a partial value.

import { create } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	type ArtifactRef,
	ArtifactRefSchema,
	type FreightSourceRecord,
	SubscriptionKind,
} from "../_generated/cd_pb.js";
import type { RegistrySources } from "../ports.js";

export type Purl = Readonly<{
	type: string;
	namespace: string;
	name: string;
	version: string;
	qualifiers: Readonly<Record<string, string>>;
}>;

function decodeComponent(value: string): string | undefined {
	try {
		return decodeURIComponent(value);
	} catch {
		return undefined;
	}
}

export function parsePurl(value: string): Purl | undefined {
	if (!value.startsWith("pkg:") || /\s/.test(value)) return undefined;
	let rest = value.slice("pkg:".length).replace(/^\/+/, "");
	const hash = rest.indexOf("#");
	if (hash >= 0) rest = rest.slice(0, hash);
	const qualifiers: Record<string, string> = {};
	const question = rest.indexOf("?");
	if (question >= 0) {
		for (const pair of rest.slice(question + 1).split("&")) {
			const at = pair.indexOf("=");
			if (at <= 0) return undefined;
			const decoded = decodeComponent(pair.slice(at + 1));
			if (decoded === undefined) return undefined;
			qualifiers[pair.slice(0, at).toLowerCase()] = decoded;
		}
		rest = rest.slice(0, question);
	}
	let version = "";
	const lastSlash = rest.lastIndexOf("/");
	const lastAt = rest.lastIndexOf("@");
	if (lastAt > lastSlash) {
		const decoded = decodeComponent(rest.slice(lastAt + 1));
		if (decoded === undefined) return undefined;
		version = decoded;
		rest = rest.slice(0, lastAt);
	}
	const segments = rest.split("/").filter((segment) => segment !== "");
	const type = segments.shift()?.toLowerCase() ?? "";
	const rawName = segments.pop();
	if (!/^[a-z][a-z0-9.+-]*$/.test(type) || rawName === undefined)
		return undefined;
	const name = decodeComponent(rawName);
	const namespace = segments.map(decodeComponent);
	if (
		name === undefined ||
		name === "" ||
		namespace.some((segment) => segment === undefined)
	)
		return undefined;
	return Object.freeze({
		type,
		namespace: namespace.join("/"),
		name,
		version,
		qualifiers: Object.freeze(qualifiers),
	});
}

function purlFormat(type: string, registrySources?: RegistrySources) {
	if (type === "oci") return { kind: ArtifactKind.OCI_IMAGE, ecosystem: "oci" };
	return registrySources?.classifyPurl(type);
}

/** One attestation subject as an artifact. The subject name is the coordinate. */
export function artifactFromSubject(
	name: string,
	sha256Hex: string,
	registrySources?: RegistrySources,
): ArtifactRef {
	const purl = parsePurl(name);
	const wasm = (purl?.name ?? name).endsWith(".wasm");
	const format = purl && purlFormat(purl.type, registrySources);
	return create(ArtifactRefSchema, {
		name,
		kind:
			format?.kind ??
			(wasm ? ArtifactKind.WASM_COMPONENT : ArtifactKind.PACKAGE),
		digest: `sha256:${sha256Hex}`,
		coordinate: name,
		ecosystem: format?.ecosystem ?? "",
	});
}

function stripLocator(locator: string): string {
	let stripped = locator
		.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "")
		.replace(/@.*$/, "")
		.replace(/\/+$/, "");
	const slash = stripped.lastIndexOf("/");
	const colon = stripped.lastIndexOf(":");
	if (slash >= 0 && colon > slash) stripped = stripped.slice(0, colon);
	return stripped.replace(/\.git$/, "").toLowerCase();
}

export function sourcesForPurl(
	purl: Purl,
	sources: readonly FreightSourceRecord[],
	registrySources?: RegistrySources,
): readonly string[] {
	const fullName = (
		purl.namespace ? `${purl.namespace}/${purl.name}` : purl.name
	).toLowerCase();
	const repositoryUrl = stripLocator(purl.qualifiers.repository_url ?? "");
	const names = new Set<string>();
	const format = purlFormat(purl.type, registrySources);
	for (const source of sources) {
		for (const subscription of source.subscriptions) {
			const locator = stripLocator(subscription.locator);
			const matched =
				(subscription.kind === SubscriptionKind.OCI_REPOSITORY &&
					format?.kind === ArtifactKind.OCI_IMAGE &&
					(repositoryUrl !== ""
						? locator === repositoryUrl
						: locator === fullName || locator.endsWith(`/${fullName}`))) ||
				(subscription.kind === SubscriptionKind.PACKAGE_REGISTRY &&
					format?.kind === ArtifactKind.PACKAGE &&
					subscription.ecosystem === format.ecosystem &&
					subscription.locator.toLowerCase() === fullName) ||
				(subscription.kind === SubscriptionKind.GIT_REPOSITORY &&
					format?.kind === ArtifactKind.SOURCE_TREE &&
					locator.endsWith(`/${fullName}`));
			if (matched) names.add(source.name);
		}
	}
	return [...names].sort();
}
