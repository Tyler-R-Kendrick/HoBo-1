import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import {
	createAlchemyIacProvider,
	type FinancialPlan,
} from "@hobo/iac-alchemy/provider";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { describeRivetPrimitiveSupport } from "../src/rivet.js";
import {
	bindRivetBindleBucketEntrypoint,
	createRivetBindleBucketApplication,
} from "../src/rivet-bindle-bucket.js";
import { createRivetBindleBucketMappers } from "../src/rivet-bindle-bucket-mapper.js";
import { createRivetBindleKvMappers } from "../src/rivet-bindle-kv-mapper.js";
import { testStateOwnership } from "./route-fixture.js";
import {
	actorTarget,
	fixtureProviders,
	previewFinancial,
	previewProgram,
} from "./support/preview-fixture.js";
import {
	expectInvalidStoragePermissions,
	storageFixture,
} from "./support/storage-fixture.js";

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
	const state = await storageFixture((options, verify) =>
		createRivetBindleBucketApplication({
			...options,
			graph,
			resourceName: "assets",
			maxInFlight: 2,
			timeoutMs: 1000,
			verifyBucket: verify,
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
							value:
								result.value && new TextDecoder().decode(result.value.body),
						})
					: Response.json(result);
			},
		}),
	);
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
	return {
		...state,
		definition: bindRivetBindleBucketEntrypoint(declared, state.application),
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
		expectInvalidStoragePermissions(mappers.bucket, "bucket", "assets", [
			"read",
			"write",
		]);
		expect(() =>
			// @ts-expect-error
			createRivetBindleKvMappers(f.mapperOptions),
		).toThrow("BINDLE_GRAPH_UNSUPPORTED");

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
		const providers = fixtureProviders("web", "https://rivet.test", "test");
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
			target: actorTarget({
				targetId: "yard",
				tenantId: "tenant-a",
				stackName: "BucketApp",

				programResourceId: "app",
				sourceDigest: digest("a"),
				inventoryEvidenceRef: "inventory:1",

				resourceId: "web",

				providerAccountRef: "account-a",
			}),
			financial: previewFinancial(plans),
		});
		const result = await provider.preview(
			previewProgram("BucketApp", "app", "d"),
		);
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
