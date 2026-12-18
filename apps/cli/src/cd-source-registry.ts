import { isIP } from "node:net";
import type { CredentialResolver } from "@hobo/cd-core";
import { httpsBase } from "@hobo/cd-core/artifacts";
import {
	createRegistryTransport,
	PrivateSourceOrigins,
	parseOciLocator,
	type RegistrySourceTransport,
	SOURCE_CREDENTIAL_SCOPE,
} from "@hobo/cd-core/sources";
import { githubAppInstallationRef } from "@hobo/secrets-locators/github-app";
import type {
	CdGitInput,
	CdHttpsInput,
	CdNpmInput,
	CdOciInput,
} from "./_generated/cue/hobo/types.js";

function invalid(): never {
	throw new Error("Invalid release registry enrollment.");
}
function github(host: string) {
	return ["github.com", "githubusercontent.com", "ghcr.io"].some(
		(domain) => host === domain || host.endsWith(`.${domain}`),
	);
}
function address(value: string, usesOwnerCredential: boolean) {
	const url = URL.parse(value);
	if (
		!url ||
		httpsBase(value) !== value ||
		isIP(url.hostname) ||
		!url.hostname.includes(".") ||
		url.hostname
			.split(".")
			.some(
				(label) => !label || label.startsWith("-") || label.endsWith("-"),
			) ||
		url.port === "0" ||
		(usesOwnerCredential && github(url.hostname))
	)
		return invalid();
	return url;
}

function route(input: CdNpmInput | CdOciInput | CdGitInput) {
	const owner = !!input.access;
	if (input.kind === "git") {
		const endpoint = address(input.repository, owner);
		const installation = input.githubApp;
		if (installation && endpoint.origin !== "https://github.com")
			return invalid();
		const app = installation
			? {
					credentialRef: githubAppInstallationRef(
						endpoint.pathname.slice(1, -4),
					),
					scope: `cd-release-asset:${installation.installationId}:${installation.repositoryId}`,
					username: "x-access-token",
				}
			: undefined;
		return {
			app,
			locator: input.repository,
			origin: endpoint.origin,
			authorize(url: URL, method: string) {
				return method === "GET"
					? url.href === `${input.repository}/info/refs?service=git-upload-pack`
					: url.href === `${input.repository}/git-upload-pack`;
			},
		};
	}
	if (input.kind === "npm") {
		const base = input.registry ?? "https://registry.npmjs.org";
		const endpoint = address(base, owner);
		const metadata = `${base}/${input.name.replace("/", "%2f")}`;
		const archives = `${base}/${input.name}/-/`;
		return {
			locator: `${base}|${input.name}`,
			origin: endpoint.origin,
			authorize(url: URL, method: string) {
				return (
					method === "GET" &&
					(url.href === metadata ||
						(url.href.startsWith(archives) &&
							/^[A-Za-z0-9._~+-]+$/.test(url.href.slice(archives.length))))
				);
			},
		};
	}
	const registry = input.registry ?? "https://ghcr.io";
	const endpoint = address(registry, owner);
	const locator = `${endpoint.host}/${input.repository}`;
	if (!parseOciLocator(locator).ok) return invalid();
	const repository = `/v2/${input.repository}/`;
	const realm = address(input.tokenRealm ?? `${registry}/token`, owner).href;
	return {
		locator,
		origin: endpoint.origin,
		allowsTokenRealm: (host: string, requested: string) =>
			host === endpoint.host && requested === realm,
		authorize(url: URL, method: string) {
			if (method !== "GET") return false;
			if (url.search)
				return (
					url.origin + url.pathname === realm &&
					url.searchParams.get("scope") ===
						`repository:${input.repository}:pull`
				);
			return (
				url.origin === endpoint.origin &&
				url.pathname.startsWith(repository) &&
				/^(manifests|blobs|referrers)\/sha256[:-][a-f0-9]{64}$/u.test(
					url.pathname.slice(repository.length),
				)
			);
		},
	};
}

export function sourceOrigins(
	input: CdHttpsInput | CdGitInput | CdOciInput | CdNpmInput,
) {
	if (!input.privateOrigins) return undefined;
	const origins = new Set<string>();
	if ("url" in input) origins.add(new URL(input.url).origin);
	if (input.kind === "git") origins.add(new URL(input.repository).origin);
	if ((input.kind === "oci" || input.kind === "npm") && input.registry)
		origins.add(new URL(input.registry).origin);
	if (input.kind === "oci" && input.tokenRealm)
		origins.add(new URL(input.tokenRealm).origin);
	const enrolled = new PrivateSourceOrigins(input.privateOrigins);
	for (const { origin } of input.privateOrigins) {
		const { hostname } = new URL(origin);
		if (
			!origins.has(origin) ||
			github(hostname) ||
			hostname === "registry.npmjs.org"
		)
			return invalid();
	}
	return enrolled;
}

export function registryBinding(input: CdNpmInput | CdOciInput | CdGitInput) {
	const binding = route(input);
	const privateOrigins = sourceOrigins(input);
	const credentialRef =
		binding.app?.credentialRef ?? input.access?.credentialRef ?? "";
	const username = binding.app?.username ?? input.access?.username;
	const scope = binding.app?.scope ?? `source:${input.kind}:${binding.locator}`;
	return {
		locator: binding.locator,
		privateOrigins,
		origin: binding.origin,
		credentialRef,
		access(
			valid: () => Promise<boolean>,
			credentials?: CredentialResolver,
			signal?: AbortSignal,
			transport?: RegistrySourceTransport,
		) {
			const resolver: CredentialResolver = {
				async resolve(ref, requested) {
					if (
						!credentialRef ||
						ref !== credentialRef ||
						requested !== SOURCE_CREDENTIAL_SCOPE ||
						!credentials ||
						!(await valid())
					)
						return invalid();
					const { token } = await credentials.resolve(ref, scope);
					if (!token || /[\r\n]/u.test(token) || !(await valid()))
						return invalid();
					return username ? { username, password: token } : { token };
				},
			};
			return {
				...createRegistryTransport({
					...(privateOrigins && { privateOrigins }),
					encoding: input.kind === "npm" ? "utf-8" : "latin1",
					authorize: async (url, method) =>
						binding.authorize(url, method) && (await valid()),
					...(signal && { signal }),
					...(transport && { transport }),
				}),
				credentials: resolver,
				...(binding.allowsTokenRealm && {
					allowsTokenRealm: binding.allowsTokenRealm,
				}),
			};
		},
	};
}
