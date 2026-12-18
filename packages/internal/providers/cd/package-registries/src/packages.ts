import { create } from "@bufbuild/protobuf";
import type {
	CdContext,
	CredentialResolver,
	Outcome,
	SubscriptionDriver,
} from "@hobo/cd-core";
import {
	ArtifactKind,
	ArtifactRefSchema,
	SubscriptionKind,
	type SubscriptionRecord,
} from "@hobo/cd-core";
import { httpsBase } from "@hobo/cd-core/artifacts";
import {
	bodyBytes,
	type Candidate,
	credentialHeaders,
	discovered,
	fetchSource,
	field,
	isList,
	isRecord,
	isText,
	parseJson,
	redactUrl,
	refuse,
	SOURCE_HTTP_MAX_ARTIFACT_BYTES,
	SOURCE_REASON,
	safeHttpsUrl,
	selectCandidates,
	sha256Hex,
	text,
	upstreamInvalid,
} from "@hobo/cd-core/sources/driver";
import type { HttpTransport, JsonValue } from "@hobo/core";
import {
	type NpmContent,
	npmNameMatches,
	npmTarball,
	retainNpm,
} from "./npm.js";

export const PACKAGE_ECOSYSTEMS = Object.freeze([
	"npm",
	"pypi",
	"maven",
	"nuget",
	"cargo",
	"rubygems",
] as const);
export type PackageEcosystem = (typeof PACKAGE_ECOSYSTEMS)[number];

export const PACKAGE_REGISTRY_DEFAULTS: Readonly<
	Record<PackageEcosystem, string>
> = Object.freeze({
	npm: "https://registry.npmjs.org",
	pypi: "https://pypi.org",
	maven: "https://repo1.maven.org/maven2",
	nuget: "https://api.nuget.org/v3-flatcontainer",
	cargo: "https://index.crates.io",
	rubygems: "https://rubygems.org",
});

const PURL_TYPE = {
	npm: "npm",
	pypi: "pypi",
	maven: "maven",
	nuget: "nuget",
	cargo: "cargo",
	rubygems: "gem",
} as const satisfies Readonly<Record<PackageEcosystem, string>>;

const HEX64 = /^[0-9a-f]{64}$/;
const NAME = /^[A-Za-z0-9@._:/-]{1,214}$/;

type Resolved = Readonly<{
	digest: string;
	mediaType: string;
	npmBytes?: Uint8Array;
}>;
type Listing = Readonly<{
	versions: readonly Readonly<{
		version: string;
		resolve: () => Promise<Outcome<Resolved>>;
	}>[];
}>;

type Locator = Readonly<{
	ecosystem: PackageEcosystem;
	base: string;
	name: string;
}>;

function isEcosystem(value: string): value is PackageEcosystem {
	return PACKAGE_ECOSYSTEMS.some((item) => item === value);
}

export function parsePackageLocator(
	subscription: SubscriptionRecord,
): Outcome<Locator> {
	const ecosystem = subscription.ecosystem;
	if (!isEcosystem(ecosystem)) {
		return refuse(
			SOURCE_REASON.invalid,
			`ecosystem ${JSON.stringify(ecosystem)} is not a package registry`,
			`set ecosystem to one of ${PACKAGE_ECOSYSTEMS.join(", ")}`,
			`${subscription.name}.ecosystem`,
		);
	}
	const split = subscription.locator.split("|");
	const configured =
		split.length === 2
			? (split[0] ?? "")
			: PACKAGE_REGISTRY_DEFAULTS[ecosystem];
	const base = ecosystem === "npm" ? httpsBase(configured) : configured;
	const name = split.length === 2 ? (split[1] ?? "") : subscription.locator;
	if (
		split.length > 2 ||
		!base ||
		!safeHttpsUrl(base) ||
		(ecosystem === "npm" && !/^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*$/.test(name)) ||
		!NAME.test(name) ||
		name.includes("..")
	) {
		return refuse(
			SOURCE_REASON.invalid,
			"locator must be <package> or <https base>|<package>",
			"use the package name, or an https registry base URL (no credentials) and the package name joined by |",
			`${subscription.name}.locator`,
		);
	}
	if (ecosystem === "maven" && !/^[^:]+:[^:]+(:[A-Za-z0-9]+)?$/.test(name)) {
		return refuse(
			SOURCE_REASON.invalid,
			`maven locator ${name} is not group:artifact[:extension]`,
			"write the Maven coordinate as group:artifact or group:artifact:extension",
			`${subscription.name}.locator`,
		);
	}
	return {
		ok: true,
		value: { ecosystem, base: base.replace(/\/+$/, ""), name },
	};
}

export function packagePurl(
	ecosystem: PackageEcosystem,
	name: string,
	version: string,
): string {
	const type = PURL_TYPE[ecosystem];
	if (ecosystem === "maven") {
		const [group = "", artifact = ""] = name.split(":");
		return `pkg:maven/${group}/${artifact}@${encodeURIComponent(version)}`;
	}
	const normalized =
		ecosystem === "pypi" ? name.toLowerCase().replace(/[-_.]+/g, "-") : name;
	const parts = normalized.split("/").map((part) => encodeURIComponent(part));
	return `pkg:${type}/${parts.join("/")}@${encodeURIComponent(version)}`;
}

export function cratesIndexPath(name: string): string {
	const lower = name.toLowerCase();
	if (lower.length <= 2) return `${lower.length}/${lower}`;
	if (lower.length === 3) return `3/${lower[0]}/${lower}`;
	return `${lower.slice(0, 2)}/${lower.slice(2, 4)}/${lower}`;
}

type Fetcher = Readonly<{
	json: (url: string) => Promise<Outcome<JsonValue>>;
	textBody: (
		url: string,
		accept404?: boolean,
	) => Promise<Outcome<string | undefined>>;
	hash: (url: string) => Promise<Outcome<Resolved>>;
	npm: (base: string, manifest: JsonValue) => Promise<Outcome<Resolved>>;
}>;

function fetcher(
	http: HttpTransport,
	headers: Readonly<Record<string, string>>,
	ctx: CdContext,
	signal: AbortSignal,
	content: NpmContent | undefined,
): Fetcher {
	return {
		async npm(base, manifest) {
			const bytes = await npmTarball(
				base,
				manifest,
				http,
				headers,
				ctx,
				signal,
				content,
			);
			if (!bytes.ok) return bytes;
			return {
				ok: true,
				value: {
					digest: `sha256:${sha256Hex(bytes.value)}`,
					mediaType: "application/octet-stream",
					npmBytes: bytes.value,
				},
			};
		},
		async json(url) {
			const response = await fetchSource(
				http,
				{ url, headers: { ...headers, accept: "application/json" } },
				ctx.now(),
			);
			if (!response.ok) return response;
			const value = parseJson(response.value.body);
			return value === undefined
				? upstreamInvalid(redactUrl(url), "response is not JSON")
				: { ok: true, value };
		},
		async textBody(url, accept404 = false) {
			const response = await fetchSource(
				http,
				{
					url,
					headers: { ...headers, accept: "text/plain, application/xml" },
					accept: accept404 ? [404] : [],
				},
				ctx.now(),
			);
			if (!response.ok) return response;
			return {
				ok: true,
				value: response.value.status === 404 ? undefined : response.value.body,
			};
		},
		async hash(url) {
			const where = redactUrl(url);
			const response = await fetchSource(
				http,
				{
					url,
					headers: { ...headers, accept: "application/octet-stream" },
					maxResponseBytes: SOURCE_HTTP_MAX_ARTIFACT_BYTES,
				},
				ctx.now(),
			);
			if (!response.ok) return response;
			const bytes = bodyBytes(response.value, where);
			if (!bytes.ok) return bytes;
			return {
				ok: true,
				value: {
					digest: `sha256:${sha256Hex(bytes.value)}`,
					mediaType: "application/octet-stream",
				},
			};
		},
	};
}

function fixed(digest: string, mediaType: string) {
	return async (): Promise<Outcome<Resolved>> => ({
		ok: true,
		value: { digest: `sha256:${digest}`, mediaType },
	});
}

async function listNpm(
	locator: Locator,
	fetch: Fetcher,
): Promise<Outcome<Listing>> {
	const encoded = locator.name.startsWith("@")
		? locator.name.replace("/", "%2f")
		: locator.name;
	const document = await fetch.json(`${locator.base}/${encoded}`);
	if (!document.ok) return document;
	const versions = field(document.value, "versions");
	const name = field(document.value, "name");
	if (name !== undefined && name !== locator.name)
		return upstreamInvalid(
			locator.base,
			"npm packument names a different package",
		);
	if (!isRecord(versions))
		return upstreamInvalid(locator.base, "npm packument has no versions");
	return {
		ok: true,
		value: {
			versions: Object.entries(versions).map(([version, manifest]) => ({
				version,
				resolve: async () =>
					npmNameMatches(locator.name, version, manifest)
						? fetch.npm(locator.base, manifest)
						: upstreamInvalid(
								locator.base,
								"npm package or version does not match the selected coordinate",
							),
			})),
		},
	};
}

async function listPypi(
	locator: Locator,
	fetch: Fetcher,
): Promise<Outcome<Listing>> {
	const document = await fetch.json(
		`${locator.base}/pypi/${encodeURIComponent(locator.name)}/json`,
	);
	if (!document.ok) return document;
	const releases = field(document.value, "releases");
	if (!isRecord(releases))
		return upstreamInvalid(locator.base, "PyPI document has no releases");
	return {
		ok: true,
		value: {
			versions: Object.entries(releases).flatMap(([version, files]) => {
				if (!isList(files) || files.length === 0) return [];
				if (files.some((file) => field(file, "yanked") === true)) return [];
				const ordered = [...files].sort((a, b) => {
					const sdist =
						Number(text(b, "packagetype") === "sdist") -
						Number(text(a, "packagetype") === "sdist");
					return (
						sdist ||
						(text(a, "filename") ?? "").localeCompare(text(b, "filename") ?? "")
					);
				});
				const sha = text(field(ordered[0], "digests"), "sha256");
				if (!sha || !HEX64.test(sha)) return [];
				return [{ version, resolve: fixed(sha, "application/octet-stream") }];
			}),
		},
	};
}

async function listCargo(
	locator: Locator,
	fetch: Fetcher,
): Promise<Outcome<Listing>> {
	const body = await fetch.textBody(
		`${locator.base}/${cratesIndexPath(locator.name)}`,
	);
	if (!body.ok) return body;
	const lines = (body.value ?? "")
		.split("\n")
		.filter((line) => line.trim() !== "");
	return {
		ok: true,
		value: {
			versions: lines.flatMap((line) => {
				const entry = parseJson(line);
				const version = text(entry, "vers");
				const cksum = text(entry, "cksum");
				if (
					!version ||
					!cksum ||
					!HEX64.test(cksum) ||
					field(entry, "yanked") === true
				)
					return [];
				return [{ version, resolve: fixed(cksum, "application/x-tar") }];
			}),
		},
	};
}

async function listRubygems(
	locator: Locator,
	fetch: Fetcher,
): Promise<Outcome<Listing>> {
	const document = await fetch.json(
		`${locator.base}/api/v1/versions/${encodeURIComponent(locator.name)}.json`,
	);
	if (!document.ok) return document;
	if (!isList(document.value))
		return upstreamInvalid(locator.base, "RubyGems versions is not a list");
	return {
		ok: true,
		value: {
			versions: document.value.flatMap((entry) => {
				const version = text(entry, "number");
				const sha = text(entry, "sha");
				const platform = text(entry, "platform") ?? "ruby";
				if (!version || !sha || !HEX64.test(sha) || platform !== "ruby")
					return [];
				return [{ version, resolve: fixed(sha, "application/octet-stream") }];
			}),
		},
	};
}

async function listNuget(
	locator: Locator,
	fetch: Fetcher,
): Promise<Outcome<Listing>> {
	const id = locator.name.toLowerCase();
	const document = await fetch.json(
		`${locator.base}/${encodeURIComponent(id)}/index.json`,
	);
	if (!document.ok) return document;
	const versions = field(document.value, "versions");
	if (!isList(versions))
		return upstreamInvalid(
			locator.base,
			"NuGet flat container has no versions",
		);
	return {
		ok: true,
		value: {
			versions: versions.filter(isText).map((raw) => {
				const version = raw.toLowerCase();
				const url = `${locator.base}/${encodeURIComponent(id)}/${encodeURIComponent(version)}/${encodeURIComponent(`${id}.${version}.nupkg`)}`;
				return { version: raw, resolve: () => fetch.hash(url) };
			}),
		},
	};
}

async function listMaven(
	locator: Locator,
	fetch: Fetcher,
): Promise<Outcome<Listing>> {
	const [group = "", artifact = "", extension = "jar"] =
		locator.name.split(":");
	const root = `${locator.base}/${group.split(".").map(encodeURIComponent).join("/")}/${encodeURIComponent(artifact)}`;
	const xml = await fetch.textBody(`${root}/maven-metadata.xml`);
	if (!xml.ok) return xml;
	const versions = [
		...(xml.value ?? "").matchAll(/<version>\s*([^<\s]{1,128})\s*<\/version>/g),
	].flatMap((match) => (match[1] ? [match[1]] : []));
	return {
		ok: true,
		value: {
			versions: versions.map((version) => {
				const file = `${root}/${encodeURIComponent(version)}/${encodeURIComponent(`${artifact}-${version}.${extension}`)}`;
				return {
					version,
					resolve: async (): Promise<Outcome<Resolved>> => {
						const sidecar = await fetch.textBody(`${file}.sha256`, true);
						if (!sidecar.ok) return sidecar;
						const value = sidecar.value?.trim().split(/\s+/)[0]?.toLowerCase();
						if (value && HEX64.test(value))
							return {
								ok: true,
								value: {
									digest: `sha256:${value}`,
									mediaType: "application/java-archive",
								},
							};
						return fetch.hash(file);
					},
				};
			}),
		},
	};
}

type Lister = (locator: Locator, fetch: Fetcher) => Promise<Outcome<Listing>>;

const LISTERS = {
	npm: listNpm,
	pypi: listPypi,
	maven: listMaven,
	nuget: listNuget,
	cargo: listCargo,
	rubygems: listRubygems,
} as const satisfies Readonly<Record<PackageEcosystem, Lister>>;

export function createPackageRegistryDriver(
	d: Readonly<{
		http: HttpTransport;
		credentials?: CredentialResolver;
		npmContent?: NpmContent;
	}>,
): SubscriptionDriver {
	return {
		kind: SubscriptionKind.PACKAGE_REGISTRY,
		async discover(input, ctx) {
			const { subscription } = input;
			const locator = parsePackageLocator(subscription);
			if (!locator.ok) return locator;
			const { ecosystem, name, base } = locator.value;
			const content = ecosystem === "npm" ? d.npmContent : undefined;
			if (content && (!content.tenant || content.tenant !== ctx.tenant))
				return refuse(
					SOURCE_REASON.unauthorized,
					"npm content store tenant mismatch",
					"use the authenticated tenant's content store",
				);
			const signal = ctx.signal
				? AbortSignal.any([ctx.signal, input.signal])
				: input.signal;
			if (signal.aborted)
				return refuse(
					SOURCE_REASON.unreachable,
					"package retrieval cancelled",
					"retry the pinned version",
				);
			const headers = await credentialHeaders(
				d.credentials,
				subscription.credentialRef,
			);
			if (!headers.ok) return headers;
			const transport: HttpTransport = async (request) => {
				try {
					return await d.http(request);
				} catch {
					throw new Error("registry request failed");
				}
			};
			const fetch = fetcher(transport, headers.value, ctx, signal, content);
			const listing = await LISTERS[locator.value.ecosystem](
				locator.value,
				fetch,
			);
			if (!listing.ok) return listing;
			const resolvers = new Map<string, () => Promise<Outcome<Resolved>>>();
			const placeholders: Candidate[] = listing.value.versions.map((item) => {
				resolvers.set(item.version, item.resolve);
				return {
					version: item.version,
					rank: item.version,
					artifact: create(ArtifactRefSchema, {}),
				};
			});
			const picked = selectCandidates(subscription, placeholders, input.cursor);
			const artifacts = [];
			for (const candidate of picked.selected) {
				const resolve = resolvers.get(candidate.version);
				if (!resolve) continue;
				const resolved = await resolve();
				if (!resolved.ok) return resolved;
				const purl = packagePurl(ecosystem, name, candidate.version);
				const coordinate =
					ecosystem === "npm" && base !== PACKAGE_REGISTRY_DEFAULTS.npm
						? `${purl}?repository_url=${encodeURIComponent(base)}`
						: purl;
				const artifact = create(ArtifactRefSchema, {
					name: subscription.artifactName || locator.value.name,
					kind: subscription.artifactKind || ArtifactKind.PACKAGE,
					digest: resolved.value.digest,
					coordinate,
					mediaType: resolved.value.mediaType,
					ecosystem: locator.value.ecosystem,
				});
				if (content && resolved.value.npmBytes) {
					const retained = await retainNpm(
						content,
						resolved.value.npmBytes,
						artifact,
						ctx,
						signal,
					);
					if (!retained.ok) return retained;
				}
				artifacts.push(discovered(input, { ...candidate, artifact }, ctx));
			}
			return { ok: true, value: { artifacts, cursor: picked.cursor } };
		},
	};
}
