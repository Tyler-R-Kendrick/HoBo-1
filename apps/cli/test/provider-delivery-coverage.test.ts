import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { LAKEBED_TRAFFIC_ROUTING_PROFILE as LAKEBED_PACKAGE } from "@hobo/cloud-lakebed";
import { NETLIFY_TRAFFIC_ROUTING_PROFILE as NETLIFY_PACKAGE } from "@hobo/cloud-netlify";
import { VERCEL_TRAFFIC_ROUTING_PROFILE as VERCEL_PACKAGE } from "@hobo/cloud-vercel";
import {
	parseTrafficRoutingProviderProfile,
	ResolverError,
	type TrafficRoutingProviderProfile,
} from "@hobo/core";
import {
	BUILTIN_TRAFFIC_ROUTING_PROFILES as CONNECTIVITY_BUILTINS,
	LAKEBED_TRAFFIC_ROUTING_PROFILE as CONNECTIVITY_LAKEBED,
	VERCEL_TRAFFIC_ROUTING_PROFILE as CONNECTIVITY_VERCEL,
} from "@hobo/fleet-connectivity";
import { describe, expect, it } from "vitest";
import {
	PROVIDER_DELIVERY_COVERAGE,
	type ProviderDeliveryCoverage,
	providerDeliveryRefusal,
} from "../src/provider-hosting-catalog.js";

const PACKAGES_ROOT = fileURLToPath(
	new URL("../../../packages/internal/providers/", import.meta.url),
);
const PORTABLE_OFFERINGS = 17;
const COVERAGE_CONTRACT = "hobo.provider-hosting-coverage/v1";
const PENDING_SIBLING = "skipped until the provider package adds this export";
const WP13_PACKAGES = new Set([
	"@hobo/data-convex",
	"@hobo/cloud-flux",
	"@hobo/cloud-webernetes",
	"@hobo/cloud-railway",
]);

interface ProviderPackage {
	readonly directory: string;
	readonly name: string;
	readonly entry: string;
	readonly delivery: "resolver" | "refused";
	readonly indexText: string;
}

function packageDirectories(directory: string, depth: number): string[] {
	if (existsSync(join(directory, "package.json"))) return [directory];
	if (depth === 0) return [];
	return readdirSync(directory, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && entry.name !== "node_modules")
		.flatMap((entry) =>
			packageDirectories(join(directory, entry.name), depth - 1),
		);
}

function readPackages(): readonly ProviderPackage[] {
	return packageDirectories(PACKAGES_ROOT, 3)
		.flatMap((directory) => {
			const manifest = JSON.parse(
				readFileSync(join(directory, "package.json"), "utf8"),
			) as { name: string; hobo?: { delivery?: "resolver" | "refused" } };
			const delivery = manifest.hobo?.delivery;
			if (delivery === undefined) return [];
			const entry = join(directory, "src", "index.ts");
			return [
				{
					directory,
					name: manifest.name,
					delivery,
					entry,
					indexText: existsSync(entry) ? readFileSync(entry, "utf8") : "",
				},
			];
		})
		.sort((left, right) => (left.name < right.name ? -1 : 1));
}

const PACKAGES = readPackages();

function packageFor(row: ProviderDeliveryCoverage): ProviderPackage {
	const found = PACKAGES.find((entry) => entry.name === row.packageName);
	if (!found) throw new Error(`no provider package ${row.packageName}`);
	return found;
}

function namedExports(row: ProviderDeliveryCoverage): readonly string[] {
	if (row.realization !== "resolver") return [];
	return [
		row.resolverExport,
		...(row.traffic.kind === "profile" ? [row.traffic.profileExport] : []),
		...(row.coverageExport ? [row.coverageExport] : []),
	];
}

function missingExports(row: ProviderDeliveryCoverage): readonly string[] {
	const text = packageFor(row).indexText;
	return namedExports(row).filter(
		(name) => !new RegExp(`\\b${name}\\b`, "u").test(text),
	);
}

async function load(
	row: ProviderDeliveryCoverage,
): Promise<ReadonlyMap<string, object>> {
	const namespace: object = await import(
		pathToFileURL(packageFor(row).entry).href
	);
	return new Map<string, object>(Object.entries(namespace));
}

function profileIds(profile: TrafficRoutingProviderProfile): string[] {
	return profile.offerings.map((entry) => entry.id);
}

describe("I14: every provider package has a delivery row", () => {
	it("enumerates every provider and runner package and finds exactly one row per package", () => {
		expect(PACKAGES.length).toBeGreaterThan(0);
		const rows = PROVIDER_DELIVERY_COVERAGE.map((row) => row.packageName);
		expect(new Set(rows).size).toBe(rows.length);
		expect([...rows].sort()).toEqual(PACKAGES.map((entry) => entry.name));
	});

	it("keys rows by unique provider ids", () => {
		const ids = PROVIDER_DELIVERY_COVERAGE.map((row) => row.providerId);
		expect(new Set(ids).size).toBe(ids.length);
	});

	it("only sibling work packages' exports may still be missing", () => {
		for (const row of PROVIDER_DELIVERY_COVERAGE) {
			expect(packageFor(row).delivery).toBe(row.realization);
			const missing = missingExports(row);
			if (missing.length > 0)
				expect(WP13_PACKAGES.has(row.packageName), missing.join(", ")).toBe(
					true,
				);
		}
	});
});

describe("I14: realization path plus traffic profile", () => {
	for (const row of PROVIDER_DELIVERY_COVERAGE) {
		if (row.realization !== "resolver") continue;
		const pending = missingExports(row).length > 0;
		it.skipIf(pending)(
			`${row.packageName} exports ${namedExports(row).join(", ")}${pending ? ` (${PENDING_SIBLING})` : ""}`,
			async () => {
				const module = await load(row);
				expect(module.get(row.resolverExport)).toBeInstanceOf(Function);
				expect(providerDeliveryRefusal(row.packageName)).toBeUndefined();
				expect(providerDeliveryRefusal(row.providerId)).toBeUndefined();
				if (row.traffic.kind === "refused") {
					expect(row.traffic.reason.trim()).not.toBe("");
					expect(row.traffic.remediation.trim()).not.toBe("");
					return;
				}
				const profile = module.get(
					row.traffic.profileExport,
				) as TrafficRoutingProviderProfile;
				expect(
					parseTrafficRoutingProviderProfile(
						JSON.parse(JSON.stringify(profile)),
					),
				).toEqual(JSON.parse(JSON.stringify(profile)));
				if (!row.coverageExport) return;
				const coverage = module.get(row.coverageExport) as {
					contract: string;
					providerId: string;
					resolvedProductIds: readonly string[];
					unresolved: readonly { reason: string; remediation: string }[];
					traffic: {
						offerings: readonly string[];
						absent: readonly { reason: string }[];
					};
				};
				expect(coverage.contract).toBe(COVERAGE_CONTRACT);
				expect(coverage.providerId).toBe(row.providerId);
				expect(coverage.resolvedProductIds.length).toBeGreaterThan(0);
				if (row.resolvedProductIds)
					expect([...coverage.resolvedProductIds]).toEqual([
						...row.resolvedProductIds,
					]);
				expect([...coverage.traffic.offerings]).toEqual(profileIds(profile));
				expect(
					coverage.traffic.offerings.length + coverage.traffic.absent.length,
				).toBe(PORTABLE_OFFERINGS);
				for (const entry of [
					...coverage.unresolved,
					...coverage.traffic.absent,
				])
					expect(entry.reason.trim()).not.toBe("");
				for (const entry of coverage.unresolved)
					expect(entry.remediation.trim()).not.toBe("");
			},
		);
	}
});

describe("I14: typed refusal for everything that is not a delivery target", () => {
	it("refuses local delivery until its definitions have an executor", () => {
		for (const key of ["local", "@hobo/cloud-local"]) {
			const refusal = providerDeliveryRefusal(key);
			expect(refusal?.code).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
			expect(refusal?.message).toContain("definitions for selection");
			expect(refusal?.message).toContain("local apply/down executor");
		}
	});

	for (const row of PROVIDER_DELIVERY_COVERAGE) {
		if (row.realization !== "refused") continue;
		it(`${row.packageName} refuses with RESOLVER_PRODUCT_UNSUPPORTED and a remediation`, () => {
			for (const key of [row.packageName, row.providerId]) {
				const refusal = providerDeliveryRefusal(key);
				expect(refusal).toBeInstanceOf(ResolverError);
				expect(refusal?.code).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
				expect(refusal?.message).toContain("Remediation:");
			}
		});
	}

	it("an uncatalogued provider is refused, naming the out-of-tree component escape (D6)", () => {
		const refusal = providerDeliveryRefusal("@hobo/provider-nowhere");
		expect(refusal?.code).toBe("RESOLVER_PRODUCT_UNSUPPORTED");
		expect(refusal?.message).toContain("hobo:resolver");
	});
});

describe("traffic profiles: connectivity built-ins mirror the provider packages", () => {
	it("Vercel's audited profile is the same record in both places", () => {
		expect(JSON.parse(JSON.stringify(CONNECTIVITY_VERCEL))).toEqual(
			JSON.parse(JSON.stringify(VERCEL_PACKAGE)),
		);
	});
	it("Lakebed's profile is the same record in both places", () => {
		expect(JSON.parse(JSON.stringify(CONNECTIVITY_LAKEBED))).toEqual(
			JSON.parse(JSON.stringify(LAKEBED_PACKAGE)),
		);
	});
	it("Netlify's missing profile is now a built-in, equal to the package's", () => {
		const builtin = CONNECTIVITY_BUILTINS.find(
			(profile) => profile === NETLIFY_PACKAGE,
		);
		expect(JSON.parse(JSON.stringify(builtin))).toEqual(
			JSON.parse(JSON.stringify(NETLIFY_PACKAGE)),
		);
	});
});
