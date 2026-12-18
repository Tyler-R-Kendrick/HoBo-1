import {
	createCapabilityProfileRegistry,
	STANDARD_CAPABILITY_PROFILES,
} from "@hobo/manifest-profiles";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import { profileCatalogHash, toSelectionCandidate } from "../src/index.js";
import type { ResourceDefinition } from "../src/registry/catalog.js";
import { definition, semantics } from "./support/profile-definition.js";

const profiles = createCapabilityProfileRegistry(STANDARD_CAPABILITY_PROFILES);
const native = {
	profileId: "data.postgres/v1",
	versionRange: ">=1",
	realization: "native",
	conformanceRef: "check.native/v1",
	conformance: "pass",
} as const;
const pack = {
	...native,
	profileId: "data.relational/v1",
	realization: "pack",
} as const;
const product = semantics({
	productId: "test.database",
	implementsProfiles: [native, pack],
	sourceEvidenceRefs: ["source:alpha", "source:beta"],
});
const first = definition("db.primary/v1", "db", product);
const second = definition("db.second/v1", "another", {
	...product,
	productId: "another.database",
});
const { semantics: _, ...portOnly } = first;
const providerReferences = [
	"productId",
	"bootstrapStrategyRef",
	"claimStrategyRef",
	"compilerRef",
	"executorRef",
	"permissionProfileRef",
	"trustEvidenceRef",
] as const;
const cases = [
	"registration order",
	"port only",
	"custody proof",
	"claim order",
	"provider",
	"sponsor exposure",
	...providerReferences,
	"source evidence",
	"evidence order",
	"profile graph",
	"duplicate definition",
	"unsupported schema",
] as const;
const law = "the catalog receipt binds the inputs to profile selection";
oracleProperty({
	id: "cloud-profile-receipt",
	owns: ["src/registry/profile-receipt.ts"],
	law: {
		statement:
			"Changing who can fund, hold secrets, supply or execute a matching product, or the priority of its claims, changes its catalog receipt. Catalog registration order and purely port-based products do not affect profile selection.",
		authority:
			"ADR-0151, the SelectionCandidate record in @hobo/manifest-request, and the provider product declaration",
		limits:
			"Two PostgreSQL definitions, a port-only entry, one unsupported schema and a pair of native and pack claims. This law covers the digest, not cryptographic signature verification.",
	},
	histories: cases.map((change) => ({ change })),
	label: (h) => h.change,
	model: ({ change }) =>
		change === "unsupported schema" || change === "duplicate definition"
			? "INVALID_RESOURCE_DEFINITION"
			: change === "registration order" ||
					change === "port only" ||
					change === "evidence order"
				? "same"
				: "different",
	driver({ change }, observe) {
		let graph = profiles;
		const amended = { ...first, semantics: { ...product } };
		const entries: ResourceDefinition[] = [amended, second];
		switch (change) {
			case "registration order":
				entries.reverse();
				break;
			case "port only":
				entries.push(portOnly);
				break;
			case "custody proof":
				amended.semantics.secretCustodyAvailable = false;
				break;
			case "claim order":
				amended.semantics.implementsProfiles = [pack, native];
				break;
			case "provider":
				amended.providerId = "another";
				break;
			case "sponsor exposure":
				amended.semantics.sponsorExposureMinorUnits = 1;
				break;
			case "source evidence":
				amended.semantics.sourceEvidenceRefs = ["source:amended"];
				break;
			case "evidence order":
				amended.semantics.sourceEvidenceRefs = [
					...product.sourceEvidenceRefs,
				].reverse();
				break;
			case "profile graph":
				graph = createCapabilityProfileRegistry([]);
				break;
			case "duplicate definition":
				entries.push({ ...amended, providerId: "different" });
				break;
			case "unsupported schema":
				Object.assign(amended.semantics, {
					schemaVersion: "unsupported.resource-definition",
				});
				break;
			default:
				amended.semantics[change] = "provider.amended/v1";
		}
		try {
			const original = profileCatalogHash([first, second], profiles);
			const digest = profileCatalogHash(entries, graph);
			toSelectionCandidate(amended);
			observe(
				"receipt",
				/^sha256:[a-f0-9]{64}$/.test(digest)
					? digest === original
						? "same"
						: "different"
					: "malformed digest",
			);
		} catch (error) {
			observe(
				"receipt",
				error instanceof Error && "code" in error ? error.code : String(error),
			);
		}
	},
	check: (_h, trace, expected) =>
		differs("receipt", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "ignore the loss of custody",
			law,
			history: { enumerated: 2 },
			corrupt: (trace) => trace.map((e) => ({ ...e, value: "same" })),
		},
	],
});
