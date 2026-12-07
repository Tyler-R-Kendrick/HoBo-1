/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion */

import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import {
	alchemyTarget,
	createAlchemyIacProvider,
	type FinancialPlan,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { setup } from "rivetkit";
import type { RawAccess } from "rivetkit/db";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { describeRivetPrimitiveSupport } from "../src/rivet.js";
import {
	bindRivetBindleBucketEntrypoint,
	createRivetBindleBucketApplication,
} from "../src/rivet-bindle-bucket.js";
import { createRivetBindleBucketMappers } from "../src/rivet-bindle-bucket-mapper.js";
import {
	createRivetAsyncKvActor,
	migrateRivetAsyncKv,
} from "../src/rivet-kv-runtime.js";
import { testStateOwnership } from "./route-fixture.js";

const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
const graph = {
	bindleName: "shop",
	applicationName: "web",
	resources: {
		web: { kind: "web", name: "web", declaredAllow: [], dependsOn: ["bucket"] },
		assets: {
			kind: "bucket",
			name: "assets",
			declaredAllow: ["read", "write"],
			dependsOn: [],
		},
	},
	edges: [{ from: "web", to: "assets" }],
};
async function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	const execute = async (query: string, ...args: SQLInputValue[]) =>
		sqlite.prepare(query).all(...args);
	const database = {
		execute,
		transaction: async <T>(run: (tx: RawAccess) => Promise<T>) => {
			sqlite.exec("BEGIN IMMEDIATE");
			try {
				const value = await run({ execute } as RawAccess);
				sqlite.exec("COMMIT");
				return value;
			} catch (error) {
				sqlite.exec("ROLLBACK");
				throw error;
			}
		},
	} as RawAccess;
	await migrateRivetAsyncKv(database);
	let allowed = true;
	let calls = 0;
	const storage = createRivetAsyncKvActor({
		actorName: "storage",
		semanticDigest: digest("d"),
		verifyIngress: ({ actorKey }) => actorKey[0] === "tenant-a",
		authorize: () => true,
	});
	const application = createRivetBindleBucketApplication({
		actorName: "web",
		storage,
		graph,
		resourceName: "assets",
		maxInFlight: 2,
		timeoutMs: 1000,
		verifyBucket: () => allowed,
		transport: {
			actorName: "storage",
			actorId: "actor-1",
			actorKey: ["tenant-a"],
			semanticDigest: storage.semanticDigest,
			verifyTransport: () => allowed,
			fetch: async (path, init) => {
				calls++;
				return storage.handle(
					{ name: "storage", key: ["tenant-a"], db: database },
					new Request(`https://kv.test${path}`, init),
				);
			},
		},
		verifyScope: () => allowed,
		authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
		application: (bucket) => async (request) => {
			if (request.method === "POST") {
				const body = new TextEncoder().encode("hello");
				return Response.json(
					await bucket.write({
						name: "greeting",
						contentType: "text/plain",
						body,
						size: body.length,
						digest: `sha256:${createHash("sha256").update(body).digest("hex")}`,
					}),
				);
			}
			if (request.method === "DELETE")
				return Response.json(await bucket.delete("greeting"));
			const result = await bucket.read("greeting");
			return result.status === "ok"
				? Response.json({
						status: "ok",
						value: result.value && new TextDecoder().decode(result.value.body),
					})
				: Response.json(result);
		},
	});
	const registry = setup({
		use: { web: application.application.http.actor, storage: storage.actor },
		noWelcome: true,
	});
	const source = {
		main: "/src/kv-app.ts",
		resourceName: "web",
		kind: "web" as const,
		actorName: "web",
		sourceDigest: digest("a"),
		sourceFence: {
			sourceDigest: digest("a"),
			environmentDigest: storage.semanticDigest,
			proofRef: "host:source",
			verify: () => allowed,
		},
		registry,
		binding: application.application.http,
		verifySource: () => allowed,
	};
	const mapperOptions = {
		application,
		source,
		poolDigest: digest("b"),
		isolationDigest: digest("c"),
		poolHost: {
			deployExternal: () => Effect.void,
			deployCrate: () => Effect.void,
		},
		verifyPool: () => allowed,
	};
	const declared = bindle("shop", (b) => {
		const assets = b.bucket().allow("read", "write");
		return {
			assets,
			web: b
				.web()
				.with(sessionReplay({ enabled: false }))
				.dependsOn(assets),
		};
	});
	const definition = bindRivetBindleBucketEntrypoint(declared, application);
	return {
		sqlite,
		storage,
		application,
		mapperOptions,
		definition,
		calls: () => calls,
		revoke: () => {
			allowed = false;
		},
	};
}

it("binds declared bucket operations to the actual actor and SQLite transactions", async () => {
	const f = await fixture();
	try {
		const call = (method: string, tenant = "tenant-a") =>
			f.application.application.http.handle(
				{ name: "web", key: [tenant], vars: {} },
				new Request("https://app.test/", { method }),
			);
		expect((await call("POST", "tenant-b")).status).toBe(403);
		expect(f.calls()).toBe(0);
		expect(await (await call("POST")).json()).toEqual({ status: "ok" });
		expect(await (await call("GET")).json()).toEqual({
			status: "ok",
			value: "hello",
		});
		expect(await (await call("DELETE")).json()).toEqual({
			status: "denied",
			code: "forbidden",
		});
		expect(f.calls()).toBe(2);
		f.revoke();
		expect((await call("GET")).status).toBe(503);
		expect(f.calls()).toBe(2);
	} finally {
		f.sqlite.close();
	}
});

it("maps the exact Bindle dependency to one Alchemy Rivet DurableObject", async () => {
	const f = await fixture();
	const directory = mkdtempSync(join(tmpdir(), "hobo-rivet-bindle-bucket-"));
	const previous = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = join(directory, "auth");
	try {
		const mappers = createRivetBindleBucketMappers(f.mapperOptions);
		const [support] = describeRivetPrimitiveSupport(
			[{ factory: "bucket", allowVerbs: ["read", "write", "delete"] }],
			mappers,
		);
		expect(support).toMatchObject({
			status: "partial",
			supportedOperations: ["read", "write"],
			unsupportedOperations: ["delete"],
		});
		expect(support?.reason).toContain("synchronous WASI");
		const invalidAllow = ["read", "delete"];
		Object.defineProperty(invalidAllow, "every", { value: () => true });
		Object.defineProperty(invalidAllow, "includes", { value: () => true });
		const invalidInput = {
			bindleName: "shop",
			declaration: {
				kind: "bucket",
				name: "assets",
				stableId: "bucket:assets",
				declaredAllow: invalidAllow,
				dependsOn: [],
				annotations: [],
			},
			requirements: {},
			entrypoint: undefined,
			dependencyDeclarations: {},
		};
		expect(() => mappers.bucket.validate?.(invalidInput)).toThrow(
			"BINDLE_GRAPH_UNSUPPORTED",
		);
		expect(() =>
			mappers.bucket.build({ ...invalidInput, dependencies: {} }),
		).toThrow("BINDLE_GRAPH_UNSUPPORTED");
		let getterCalled = false;
		const getterAllow = ["read", "write"];
		Object.defineProperty(getterAllow, "0", {
			enumerable: true,
			get() {
				getterCalled = true;
				return "read";
			},
		});
		expect(() =>
			mappers.bucket.validate?.({
				...invalidInput,
				declaration: {
					...invalidInput.declaration,
					declaredAllow: getterAllow,
				},
			}),
		).toThrow("BINDLE_GRAPH_UNSUPPORTED");
		expect(getterCalled).toBe(false);
		expect(() =>
			createRivetBindleBucketMappers({
				...f.mapperOptions,
				application: { ...f.application },
			}),
		).toThrow("BINDLE_GRAPH_UNSUPPORTED");
		const changed = bindle("shop", (b) => {
			const assets = b.bucket().allow("delete");
			return {
				assets,
				web: b
					.web()
					.with(sessionReplay({ enabled: false }))
					.dependsOn(assets),
			};
		});
		expect(() =>
			mapBindleToAlchemy(
				bindRivetBindleBucketEntrypoint(changed, f.application),
				mappers,
				{
					assessRequirements: () => ({ status: "supported" }),
				},
			),
		).toThrow();
		const providers = Layer.effect(
			Providers,
			Provider.collection([DurableObjectResource]),
		).pipe(
			Layer.provide(
				Provider.succeed(DurableObjectResource, {
					reconcile: () =>
						Effect.succeed({
							name: "web",
							pool: "pool",
							endpoint: "https://rivet.test",
							namespace: "test",
							token: undefined,
						}),
					delete: () => Effect.void,
				}),
			),
		);
		const stack = Stack(
			"BucketApp",
			{ providers, state: inMemoryState() },
			mapBindleToAlchemy(f.definition, mappers, {
				assessRequirements: () => ({ status: "supported" }),
			}).pipe(Effect.map(() => ({}))),
		);
		const plans: FinancialPlan[] = [];
		const provider = createAlchemyIacProvider({
			stateOwnership: testStateOwnership,
			stack,
			runtimeLayer: Alchemist.layer(),
			runtimeDirectory: directory,
			composite: {
				proofRef: "host:source",
				environmentDigest: f.storage.semanticDigest,
				sourceRequirements: [
					{
						resourceId: "web",
						resourceType: "Rivet.DurableObject",
						bindleName: "shop",
						applicationName: "web",
						sourceKind: "rivet-http",
						sourcePath: f.mapperOptions.source.main,
					},
				],
				verifyEnvironment: () => true,
				verifyPlan: ({ sourceClaims }) => sourceClaims.length === 1,
			},
			target: alchemyTarget({
				targetId: "yard",
				tenantId: "tenant-a",
				stackName: "BucketApp",
				stage: "test",
				programResourceId: "app",
				sourceDigest: digest("a"),
				inventoryEvidenceRef: "inventory:1",
				resources: [
					{
						resourceId: "web",
						resourceType: "Rivet.DurableObject",
						providerId: "rivet",
						providerAccountRef: "account-a",
						productId: "actor",
					},
				],
			}),
			financial: {
				assess: (inventory) => {
					plans.push(inventory);
					return { inventory };
				},
				admit: async () => {
					throw new Error("unexpected admission");
				},
				revalidate: () => true,
				uncertain: () => {},
			},
		});
		const result = await provider.preview({
			programId: "app",
			deploymentId: "d",
			resourceId: "app",
			provider: "rivet",
			driver: "external",
			action: "apply",
			stackName: "BucketApp",
		});
		expect(result.changes).toBe(1);
		const plan = plans[0];
		if (!plan) throw new Error("missing financial plan");
		expect(plan.resources.map((item) => item.resourceId)).toEqual(["web"]);
	} finally {
		if (previous === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = previous;
		rmSync(directory, { recursive: true, force: true });
		f.sqlite.close();
	}
});
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
