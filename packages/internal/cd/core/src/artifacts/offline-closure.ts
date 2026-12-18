import { CD_EVENTS, CD_STREAMS } from "../events.js";
import type {
	ArtifactStore,
	CdBase,
	Digest,
	FreightId,
	FreightLedger,
} from "../ports.js";
import { parseDigest, sha256Digest } from "./digest.js";

export type OfflinePackageKind = "npm" | "wit" | "wasm" | "oci" | "bundle";

export interface OfflinePackageSubject {
	readonly digest: string;
	readonly kind: OfflinePackageKind;
	readonly dependencies: readonly string[];
}

export interface OfflinePackageClosureRequest {
	readonly freightId: string;
	readonly roots: readonly string[];
	readonly subjects: readonly OfflinePackageSubject[];
}

type ClosureState =
	| "available"
	| "missing-description"
	| "unrecorded"
	| "unavailable"
	| "withdrawn"
	| "expired"
	| "replaced";

export interface OfflinePackageClosureEntry {
	readonly digest: Digest;
	readonly kind?: OfflinePackageKind;
	readonly dependencies: readonly Digest[];
	readonly provenanceDigests: readonly Digest[];
	readonly state: ClosureState;
}

export interface OfflinePackageClosureManifest {
	readonly schema: "hobo.offline-package-closure/v1";
	readonly closureDigest: Digest;
	readonly freightId: Digest;
	readonly roots: readonly Digest[];
	readonly entries: readonly OfflinePackageClosureEntry[];
	readonly ready: boolean;
}

export interface OfflinePackageClosureDeps {
	readonly store: Pick<CdBase["store"], "read">;
	readonly freight: Pick<FreightLedger, "get" | "list" | "isUsable">;
	readonly artifacts: Pick<ArtifactStore, "get">;
}

const REPLACES_FREIGHT_LABEL = "hobo.cd/replaces-freight";
const PACKAGE_KINDS = new Set<OfflinePackageKind>([
	"npm",
	"wit",
	"wasm",
	"oci",
	"bundle",
]);

function requireDigest(value: string): Digest {
	const digest = parseDigest(value);
	if (digest === undefined)
		throw new TypeError("offline package closure requires SHA-256 digests");
	return digest;
}

function isFreightDigest(value: string): value is FreightId & Digest {
	return parseDigest(value) !== undefined;
}

function sortedDigests(values: readonly string[]): Digest[] {
	return [...new Set(values.map(requireDigest))].sort();
}

export async function offlineInvalidation(
	deps: OfflinePackageClosureDeps,
	id: FreightId,
	bindle: string,
): Promise<ClosureState | undefined> {
	let expired = false;
	for await (const event of deps.store.read(CD_STREAMS.freight(id))) {
		if (event.type === CD_EVENTS.FreightYanked) return "withdrawn";
		if (event.type === CD_EVENTS.FreightRetired) expired = true;
	}
	if (expired) return "expired";
	const replacements = await deps.freight.list({
		bindle,
		labels: { [REPLACES_FREIGHT_LABEL]: id },
	});
	if (
		replacements.some(
			(record) =>
				record.freightId !== id &&
				parseDigest(record.freightId) !== undefined &&
				record.manifest?.bindle === bindle &&
				record.manifest.labels[REPLACES_FREIGHT_LABEL] === id,
		)
	)
		return "replaced";
	return (await deps.freight.isUsable(id)) ? undefined : "unavailable";
}

export async function readOfflinePackageClosure(
	deps: OfflinePackageClosureDeps,
	request: OfflinePackageClosureRequest,
): Promise<OfflinePackageClosureManifest> {
	const freightId = request.freightId;
	if (!isFreightDigest(freightId))
		throw new TypeError("offline package closure requires a Freight digest");
	const roots = sortedDigests(request.roots);
	if (roots.length === 0)
		throw new TypeError(
			"offline package closure requires at least one root digest",
		);
	const subjects = new Map<
		Digest,
		{ kind: OfflinePackageKind; dependencies: readonly Digest[] }
	>();
	for (const subject of request.subjects) {
		const digest = requireDigest(subject.digest);
		if (subjects.has(digest) || !PACKAGE_KINDS.has(subject.kind))
			throw new TypeError(
				"offline package closure has an invalid or duplicate subject",
			);
		subjects.set(digest, {
			kind: subject.kind,
			dependencies: sortedDigests(subject.dependencies),
		});
	}

	const freight = await deps.freight.get(freightId);
	const manifest = freight?.manifest;
	const state = manifest
		? await offlineInvalidation(deps, freightId, manifest.bindle)
		: "unrecorded";
	const recorded = new Set(manifest?.artifacts.map((entry) => entry.digest));
	const pointers = manifest?.provenance ?? [];
	const pending = new Set(roots);
	const entries: OfflinePackageClosureEntry[] = [];
	for (const digest of pending) {
		const subject = subjects.get(digest);
		if (subject === undefined) {
			entries.push({
				digest,
				dependencies: [],
				provenanceDigests: [],
				state: "missing-description",
			});
			continue;
		}
		for (const dependency of subject.dependencies) pending.add(dependency);
		const provenanceDigests = [
			...new Set(
				pointers.flatMap((ref) => {
					const statement = parseDigest(ref.statementDigest);
					return ref.verified &&
						statement !== undefined &&
						ref.subjectDigests.includes(digest)
						? [statement]
						: [];
				}),
			),
		].sort();
		let decision: ClosureState = state ?? "unrecorded";
		if (state === undefined && recorded.has(digest)) {
			const bytes = await deps.artifacts.get(digest).catch(() => undefined);
			decision =
				bytes !== undefined && sha256Digest(bytes) === digest
					? "available"
					: "unavailable";
		}
		entries.push({ digest, ...subject, provenanceDigests, state: decision });
	}
	const finalState =
		manifest && state === undefined
			? await offlineInvalidation(deps, freightId, manifest.bindle)
			: undefined;
	const resolved =
		finalState === undefined
			? entries
			: entries.map((entry) =>
					entry.state === "missing-description"
						? entry
						: { ...entry, state: finalState },
				);
	resolved.sort((left, right) => left.digest.localeCompare(right.digest));
	const identity = {
		freightId,
		roots,
		subjects: resolved.map(({ digest, kind, dependencies }) => ({
			digest,
			kind,
			dependencies,
		})),
	};
	return {
		schema: "hobo.offline-package-closure/v1",
		closureDigest: sha256Digest(
			new TextEncoder().encode(JSON.stringify(identity)),
		),
		freightId,
		roots,
		entries: resolved,
		ready: resolved.every((entry) => entry.state === "available"),
	};
}

export function lookupOfflinePackageSubject(
	manifest: OfflinePackageClosureManifest,
	digest: string,
): OfflinePackageClosureEntry | undefined {
	const subject = parseDigest(digest);
	return manifest.entries.find((entry) => entry.digest === subject);
}
