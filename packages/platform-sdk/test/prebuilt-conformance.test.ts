import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import type { HttpTransport } from "@hobo/core";
import type { AlchemyPrimitiveInput } from "@hobo/iac-alchemy/bindle-contract";
import { configureYard } from "@hobo/iac-alchemy/yard";
import { yard } from "@hobo/yards/catalog";
import {
	defineStation,
	registerProviderYard,
} from "@hobo-labs/platform-sdk/orchestration";
import { cloudRun } from "@hobo-labs/platform-sdk/providers/gcp";
import {
	discoverYardDeliveries,
	PrebuiltApplication,
	validateApplication,
	type YardObservation,
	type YardRelease,
	yardArtifact,
} from "@hobo-labs/platform-sdk/providers/prebuilt";
import {
	assertPrebuiltConformance,
	type ConformanceTarget,
	type PrebuiltConformance,
} from "@hobo-labs/platform-sdk/testing/providers";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { inMemoryState } from "alchemy/State";
import * as Effect from "effect/Effect";
import { beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";

beforeAll(() => {
	const dir = mkdtempSync(join(tmpdir(), "prebuilt-conformance-"));
	vi.stubEnv("ALCHEMY_HOME", dir);
	vi.stubEnv("ALCHEMY_DIR", dir);
	return () => {
		vi.unstubAllEnvs();
		rmSync(dir, { recursive: true, force: true });
	};
});
function digest(input: string) {
	return sha256Digest(Buffer.from(input));
}
function offline(): never {
	throw new Error("Unexpected credential or network access");
}
type Counts = { reads: number; writes: number; builds: number };
function release(
	site: YardRelease["yard"],
	camp: string,
	version: string,
	kind: "oci" | "static",
	http: HttpTransport,
	credentials: YardRelease["credentials"],
): YardRelease {
	const productId = site.bindings[0]?.productId;
	if (!productId) throw new Error("Missing fixture binding.");
	const path = kind === "oci" ? "image" : "index.html";
	const entry = Buffer.from(
		kind === "oci"
			? `us-docker.pkg.dev/hosting-test/images/app@${digest(version)}`
			: `<h1>${version}</h1>`,
	);
	const spec = validateApplication({
		schemaVersion: "hobo.application/v1",
		bindle: "app",
		version,
		kind,
		platform: "portable",
		arch: "universal",
		entry: path,
		files: [path],
	});
	const app = { entry, files: new Map([[path, entry]]), spec };
	return {
		yard: site,
		productId,
		tenant: "team",
		station: "station",
		junction: "joined",
		camp,
		environment: camp,
		freight: digest(`freight-${version}`),
		app,
		...yardArtifact(app),
		owner: digest(camp),
		fence: BigInt(version),
		signal: new AbortController().signal,
		credentials,
		http,
	};
}
const credentialRef = "owner://DEPLOY";
function native(counts: Counts, camp: string, deny = false) {
	const projectId = `hosting-${camp}`;
	const scope = `projects/${projectId}/locations/us-central1`;
	const site = registerProviderYard(
		yard(camp, {
			provider: "gcp",
			properties: { projectId },
			bindings: [
				{
					...cloudRun(),
					properties: {
						prebuilt: {
							name: "app",
							location: "us-central1",
							serviceAccount: `hosting@${projectId}.iam.gserviceaccount.com`,
							cpu: "1",
							memory: "512Mi",
							minInstances: 1,
							maxInstances: 2,
							concurrency: 10,
						},
					},
				},
			],
		}),
		{
			providers: offline,
			mappings: {
				web: {
					build() {
						counts.builds++;
						return offline();
					},
				},
			},
		},
	);
	const station = defineStation("station", { yards: [site] });
	const open = () =>
		discoverYardDeliveries(station, [
			{ yard: site, native: { credentialRef } },
		]);
	const live = new Map<string, string>();
	return (version: string): ConformanceTarget => {
		const name = `app-${digest(`freight-${version}`).slice(7, 23)}`;
		const physicalId = `${scope}/services/${name}`;
		const input = release(
			site,
			camp,
			version,
			"oci",
			async (call) => {
				const url = new URL(call.url);
				if (call.method === "POST") {
					expect(url.searchParams.get("serviceId")).toBe(name);
					const body = call.body ?? "";
					expect(body).toContain(input.image);
					counts.writes++;
					live.set(name, body);
					return {
						status: 200,
						headers: {},
						body: JSON.stringify({
							name: `${scope}/operations/op`,
							done: true,
						}),
					};
				}
				expect(call.method).toBe("GET");
				expect(url.pathname).toBe(`/v2/${physicalId}`);
				counts.reads++;
				const body = live.get(name);
				if (!body) return { status: 404, headers: {}, body: "{}" };
				return {
					status: 200,
					headers: {},
					body: JSON.stringify({
						...z.record(z.string(), z.unknown()).parse(JSON.parse(body)),
						name: physicalId,
						generation: "2",
						observedGeneration: "2",
						terminalCondition: { state: "CONDITION_SUCCEEDED" },
					}),
				};
			},
			{
				async resolve(ref, access) {
					expect([ref, access]).toEqual([credentialRef, `cd-realize:${camp}`]);
					if (deny) throw new Error("Owner credential unavailable");
					return { token: "isolated" };
				},
			},
		);
		return { release: input, open, physicalId };
	};
}

type Deployment = Resource<
	"Isolated.Deployment",
	{ pin: string },
	YardObservation
>;
const Deployment = Resource<Deployment>("Isolated.Deployment");
function alchemy(counts: Counts, camp: string, kind: "static" | "oci") {
	const physicalId = `${camp}-app`;
	let live: YardObservation | undefined;
	const primitive = kind === "oci" ? "container" : "web";
	const mapping = {
		resourceTypes: [Deployment.Type],
		operations: [],
		annotations: [kind === "oci" ? "hobo:dependency" : "hobo:prebuilt"],
		bindsEntrypoint: false,
		build: (input: AlchemyPrimitiveInput<unknown, unknown>) =>
			Effect.gen(function* () {
				const pin =
					kind === "static"
						? sha256Digest((yield* PrebuiltApplication).entry)
						: z
								.object({ image: z.string() })
								.parse(input.declaration.annotations[0]?.config).image;
				const primary = yield* Deployment(input.declaration.name, { pin });
				return { primary, resources: [primary], boundDependencies: [] };
			}),
	};
	const site = configureYard(
		yard(camp, {
			provider: "team",
			bindings: [
				{
					profile: "service.application/v1",
					productId: "team.application/v1",
					properties: { primitive, kind, port: 8080 },
				},
			],
		}),
		{
			mappings: { [primitive]: mapping },
			providers: () =>
				Provider.succeed(Deployment, {
					reconcile: ({ news }) =>
						Effect.sync(() => {
							counts.writes++;
							live = {
								physicalId,
								artifactDigest: news.pin.split("@").at(-1) ?? "",
								ready: true,
							};
							return live;
						}),
					read: () =>
						Effect.sync(() => {
							counts.reads++;
							return live;
						}),
					delete: () => Effect.die("Unexpected deletion"),
				}),
		},
	);
	const station = defineStation("station", { yards: [site] });
	const state = inMemoryState();
	const open = () =>
		discoverYardDeliveries(station, [{ yard: site, alchemy: { state } }]);
	return (version: string): ConformanceTarget => ({
		release: release(site, camp, version, kind, offline, { resolve: offline }),
		physicalId,
		open,
	});
}
function fixture(mode: "native" | "oci" | "static", deny = false) {
	const counts = { reads: 0, writes: 0, builds: 0 };
	const camp = (name: string) =>
		mode === "native"
			? native(counts, name, deny)
			: alchemy(counts, name, mode);
	const target = camp("prod");
	const run: PrebuiltConformance = {
		previous: target("1"),
		staging: camp("stage")("2"),
		promoted: target("2"),
		rollback: mode === "native" ? "reuse" : "restore",
		measure: () => counts,
	};
	return { run, counts };
}
it.each(["native", "oci", "static"] as const)(
	"reopens, promotes and restores retained artifacts through %s",
	async (mode) => {
		const { run, counts } = fixture(mode);
		const result = await assertPrebuiltConformance(run);
		expect(result.baseline).toEqual(result.restored);
		expect(result.promoted.artifactDigest).toBe(result.staged.artifactDigest);
		expect(counts.writes).toBe(mode === "native" ? 3 : 4);
		expect(counts.builds).toBe(0);
	},
);
it("requires the enrolled credential with no fallback", async () => {
	const { run, counts } = fixture("native", true);
	await expect(assertPrebuiltConformance(run)).rejects.toThrow(/credential/i);
	expect(counts.writes).toBe(0);
});
it.each([
	"duplicate",
	"build",
	"stale",
	"resource",
	"unready",
	"missing",
	"cached",
] as const)("detects a %s result before promotion", async (fault) => {
	const { run, counts } = fixture("native");
	const { previous } = run;
	const open = () =>
		previous.open().map((d) => ({
			...d,
			prepare(release: YardRelease) {
				const op = d.prepare(release);
				return {
					...op,
					async observe() {
						const snapshot = counts.reads;
						const read = await op.observe();
						if (!read || fault === "missing") return undefined;
						if (fault === "duplicate") counts.writes++;
						if (fault === "build") counts.builds++;
						if (fault === "cached") counts.reads = snapshot;
						if (fault === "resource") return { ...read, physicalId: "foreign" };
						if (fault === "stale")
							return { ...read, artifactDigest: digest("other") };
						if (fault === "unready") return { ...read, ready: false };
						return read;
					},
				};
			},
		}));
	await expect(
		assertPrebuiltConformance({ ...run, previous: { ...previous, open } }),
	).rejects.toThrow(/readback|build/);
	expect(counts.writes).toBe(fault === "duplicate" ? 2 : 1);
});
it("refuses ambiguous registration, changed bytes and changed promotion identity before mutation", async () => {
	const { run, counts } = fixture("native");
	const { previous, promoted } = run;
	const open = () => [...previous.open(), ...previous.open()];
	await expect(
		assertPrebuiltConformance({ ...run, previous: { ...previous, open } }),
	).rejects.toThrow(/registration/);
	await expect(
		assertPrebuiltConformance({
			...run,
			promoted: {
				...promoted,
				release: { ...promoted.release, freight: digest("other") },
			},
		}),
	).rejects.toThrow(/retained/);
	previous.release.app.entry.fill(0);
	await expect(assertPrebuiltConformance(run)).rejects.toThrow();
	expect(counts.writes).toBe(0);
});

it.each(["native", "alchemy"] as const)(
	"promotes from %s to the other Yard adapter and restores the target",
	async (from) => {
		const counts = { reads: 0, writes: 0, builds: 0 };
		const stage =
			from === "native"
				? native(counts, "stage")
				: alchemy(counts, "stage", "oci");
		const prod =
			from === "native"
				? alchemy(counts, "prod", "oci")
				: native(counts, "prod");
		const result = await assertPrebuiltConformance({
			previous: prod("1"),
			staging: stage("2"),
			promoted: prod("2"),
			rollback: from === "native" ? "restore" : "reuse",
			measure: () => counts,
		});
		expect(result.promoted.artifactDigest).toBe(result.staged.artifactDigest);
		expect(result.baseline).toEqual(result.restored);
		expect(counts.builds).toBe(0);
	},
);
