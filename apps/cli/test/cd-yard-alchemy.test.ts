import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import type { AlchemyPrimitiveInput } from "@hobo/iac-alchemy/bindle-contract";
import { configureYard } from "@hobo/iac-alchemy/yard";
import { yard as catalog } from "@hobo/yards/catalog";
import { Build } from "alchemy/Command";
import * as Provider from "alchemy/Provider";
import { Resource } from "alchemy/Resource";
import { inMemoryState } from "alchemy/State";
import * as Effect from "effect/Effect";
import { beforeAll, expect, it, vi } from "vitest";
import { z } from "zod";
import { APPLICATION_PORT } from "../src/cd-application.js";
import {
	type AlchemyYardProduct,
	alchemyYardDeliveries,
	PrebuiltApplication,
} from "../src/cd-yard.js";
import type { YardObservation, YardRelease } from "../src/cd-yard-contract.js";

beforeAll(() => {
	const directory = mkdtempSync(join(tmpdir(), "cd-alchemy-"));
	vi.stubEnv("ALCHEMY_HOME", directory);
	vi.stubEnv("ALCHEMY_DIR", directory);
	return () => {
		vi.unstubAllEnvs();
		rmSync(directory, { recursive: true, force: true });
	};
});
const imageDigest = `sha256:${"a".repeat(64)}`;
const image = `registry.example/app@${imageDigest}`;
const physicalId = "app-37";
const entry = Buffer.from("<h1>hello</h1>");
const productId = "team.application/v1";
const container = z.object({
	runtime: z.literal("oci"),
	kind: z.literal("container"),
	image: z.string(),
	endpoints: z.object({ http: z.object({ port: z.literal(8080) }) }),
});
type Deployment = Resource<
	"Team.Deployment",
	{ source: string },
	YardObservation
>;
const Deployment = Resource<Deployment>("Team.Deployment");

function fixture(
	kind: "oci" | "static",
	mode: "prebuilt" | "source" | "build" | "unreadable" = "prebuilt",
) {
	const primitive = kind === "oci" ? "container" : "web";
	const effects: string[] = [];
	let live: YardObservation | undefined;
	const mapper = {
		resourceTypes:
			mode === "build" ? [Build.Type, Deployment.Type] : [Deployment.Type],
		operations: [],
		annotations: [kind === "oci" ? "hobo:dependency" : "hobo:prebuilt"],
		bindsEntrypoint: mode === "source",
		build: (input: AlchemyPrimitiveInput<unknown, unknown>) =>
			Effect.gen(function* () {
				const source =
					kind === "oci"
						? container.parse(input.declaration.annotations[0]?.config).image
						: sha256Digest((yield* PrebuiltApplication).entry);
				const primary = yield* Deployment(input.declaration.name, { source });
				return { primary, resources: [primary], boundDependencies: [] };
			}),
	};
	const lifecycle: Provider.ProviderServiceInput<Deployment> = {
		reconcile: ({ news }) =>
			Effect.sync(() => {
				effects.push(news.source);
				live = {
					physicalId,
					artifactDigest: news.source.split("@").at(-1) ?? "",
					ready: true,
				};
				return live;
			}),
		delete: () => Effect.die("Unexpected deletion"),
	};
	if (mode !== "unreadable") {
		lifecycle.read = () =>
			Effect.sync(() => {
				effects.push("read");
				return live;
			});
	}
	const yard = configureYard(
		catalog("testing", {
			provider: "team",
			bindings: [
				{
					profile: "service.application/v1",
					productId,
					properties: { primitive, kind, port: 8080 },
				},
			],
		}),
		{
			mappings: { [primitive]: mapper },
			providers: () => Provider.succeed(Deployment, lifecycle),
		},
	);
	const state = inMemoryState();
	const name = kind === "oci" ? "image" : "index.html";
	const bytes = kind === "oci" ? Buffer.from(image) : entry;
	const release: YardRelease = {
		yard,
		productId,
		tenant: "one",
		station: "station",
		junction: "junction",
		camp: "development",
		environment: "demo",
		freight: sha256Digest(Buffer.from("freight-1")),
		artifactDigest: kind === "oci" ? imageDigest : sha256Digest(entry),
		image,
		app: {
			spec: {
				schemaVersion: APPLICATION_PORT,
				bindle: "demo",
				version: "1.0.0",
				kind,
				platform: "portable",
				arch: "universal",
				entry: name,
				files: [name],
			},
			files: new Map([[name, bytes]]),
			entry: bytes,
		},
		owner: `sha256:${"1".repeat(64)}`,
		fence: 1n,
		signal: new AbortController().signal,
		credentials: {
			resolve: async () => {
				throw new Error("Unexpected credentials");
			},
		},
		http: async () => {
			throw new Error("Unexpected request");
		},
	};
	const deliveries = (products: AlchemyYardProduct[] = []) =>
		alchemyYardDeliveries({ yard, state, products });
	const prepare = (candidate = release) => {
		const [delivery] = deliveries();
		if (!delivery) throw new Error("Missing delivery.");
		return delivery.prepare(candidate);
	};
	return {
		effects,
		release,
		deliveries,
		prepare,
		setLive: (value?: YardObservation) => {
			live = value;
		},
	};
}

it("deploys the bound OCI image through the Yard layer and re-reads it independently after reopening", async () => {
	const yard = fixture("oci");
	const operation = yard.prepare();
	expect(await operation.observe()).toBeUndefined();
	expect(await operation.apply()).toBe(physicalId);
	const live = { physicalId, artifactDigest: imageDigest, ready: true };
	expect(await yard.prepare().observe()).toEqual(live);
	expect(yard.effects).toContain(image);
	const stale = { ...live, artifactDigest: sha256Digest(entry), ready: false };
	yard.setLive(stale);
	expect(await operation.observe()).toEqual(stale);
	yard.setLive({ ...live, physicalId: "someone-else" });
	await expect(operation.observe()).rejects.toThrow("identity");
	yard.setLive({ ...live, artifactDigest: "invalid" });
	await expect(operation.observe()).rejects.toThrow("identity");
	yard.setLive();
	await expect(operation.observe()).rejects.toThrow("Incomplete");
	expect(yard.effects.filter((call) => call !== "read")).toEqual([image]);
});

it("gives an opted-in mapping the verified application bytes with no source entrypoint", async () => {
	const yard = fixture("static");
	await yard.prepare().apply();
	const next = Buffer.from("<h1>next</h1>");
	const promotion = yard.prepare({
		...yard.release,
		app: {
			...yard.release.app,
			entry: next,
			files: new Map([["index.html", next]]),
		},
		artifactDigest: sha256Digest(next),
		freight: sha256Digest(Buffer.from("freight-2")),
		fence: 2n,
	});
	expect(await promotion.observe()).toEqual({
		physicalId,
		artifactDigest: sha256Digest(entry),
		ready: true,
	});
	expect(await promotion.apply()).toBe(physicalId);
	expect(await promotion.observe()).toEqual({
		physicalId,
		artifactDigest: sha256Digest(next),
		ready: true,
	});
	expect(yard.effects.filter((call) => call !== "read")).toEqual([
		sha256Digest(entry),
		sha256Digest(next),
	]);
});

it("allows supplemental provider reads without exposing a mutable transport or desired digest", async () => {
	const yard = fixture("oci");
	await yard.prepare().apply();
	const [delivery] = yard.deliveries([
		{
			primitive: "container",
			productId,
			kind: "oci",
			port: 8080,
			readback: async (resources, fqn, access) => {
				expect(resources.find((row) => row.fqn === fqn)?.actual).toMatchObject({
					physicalId,
				});
				expect(access).not.toHaveProperty("artifactDigest");
				await expect(
					access.http({
						method: "POST",
						url: "https://registry.example/publish",
						headers: {},
						timeoutMs: 2000,
						maxResponseBytes: 1024,
					}),
				).rejects.toThrow("read-only");
				return {
					physicalId,
					artifactDigest: sha256Digest(entry),
					ready: false,
				};
			},
		},
	]);
	expect(await delivery?.prepare(yard.release).observe()).toEqual({
		physicalId,
		artifactDigest: sha256Digest(entry),
		ready: false,
	});
});

it("refuses source mappers, unpinned or substituted images and unreadable plans before mutation", async () => {
	expect(fixture("static", "source").deliveries()).toEqual([]);
	expect(fixture("static", "build").deliveries()).toEqual([]);
	const yard = fixture("oci", "unreadable");
	for (const reference of [
		"registry.example/app:latest",
		`registry.example/app@${sha256Digest(entry)}`,
	]) {
		expect(() => yard.prepare({ ...yard.release, image: reference })).toThrow();
	}
	await expect(yard.prepare().apply()).rejects.toThrow("readable prebuilt");
	expect(yard.effects).toEqual([]);
});

it("checks direct Alchemy registrations and release pins before an effect can run", () => {
	const yard = fixture("oci");
	const product: AlchemyYardProduct = {
		primitive: "container",
		productId,
		kind: "oci",
		port: 8080,
	};
	expect(() => yard.deliveries([{ ...product, port: 9999 }])).toThrow(
		/conflicts/,
	);
	expect(() => yard.deliveries([product, product])).toThrow(/unique/);
	expect(() =>
		yard.prepare({ ...yard.release, projectionDigest: imageDigest }),
	).toThrow(/projection/);
	expect(() =>
		yard.prepare({ ...yard.release, signal: AbortSignal.abort() }),
	).toThrow();
	const web = fixture("static");
	expect(() =>
		web.prepare({ ...web.release, artifactDigest: imageDigest }),
	).toThrow(/digest/);
	expect(web.effects).toEqual([]);
	expect(yard.effects).toEqual([]);
});
