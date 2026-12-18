import { createSecretKey } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DurableObjectResource,
	Namespace,
	Providers,
} from "@alchemy.run/rivet";
import { PoolHost } from "@alchemy.run/rivet/Host";
import { bindle, sessionReplay } from "@hobo/bindles";
import {
	alchemyTarget,
	createAlchemyIacProvider,
	type FinancialPlan,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { alchemySourceFor } from "@hobo/iac-alchemy/adapter-support";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import { Self } from "alchemy/Self";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { expect, it, vi } from "vitest";
import {
	createIacFinancialServices,
	type IacFinancialServicesOptions,
} from "../../../../economics/broker/src/iac-financial-services.js";
import {
	makeScenario,
	perUnitCharge,
	rehashScenario,
	usage,
	workload,
} from "../../../../economics/pricing/test/fixtures.js";
import { describeRivetPrimitiveSupport } from "../src/rivet-catalog.js";
import { createRivetWebSocketBindleMapper } from "../src/rivet-websocket-bindle-mapper.js";
import { createRivetWebSocketDurableObject } from "../src/rivet-websocket-durable-object.js";
import { testStateOwnership } from "./route-fixture.js";
import {
	fixtureProviders,
	previewFinancial,
	previewProgram,
} from "./support/preview-fixture.js";

function objectProviders() {
	return Layer.effect(
		Providers,
		Provider.collection([DurableObjectResource]),
	).pipe(
		Layer.provide(
			Provider.succeed(DurableObjectResource, {
				reconcile: () =>
					Effect.succeed({
						name: "websocket",
						pool: "pool",
						endpoint: "https://example.test",
						namespace: "test",
						token: undefined,
					}),
				delete: () => Effect.void,
			}),
		),
	);
}
function setup(
	extraPoolResource = false,
	resourceTypes = ["Rivet.DurableObject"],
	handler = "default",
	withClose = false,
	withConnect = false,
) {
	const entrypoint = () => ({});
	const definition = bindle("chat", (b) => ({
		websocket: b
			.websocket(entrypoint)
			.allow(
				"accept",
				"send",
				...(withClose ? ["close" as const] : []),
				...(withConnect ? ["connect" as const] : []),
			)
			.with(sessionReplay({ enabled: false })),
	}));
	const pool = Layer.effect(
		PoolHost,
		Effect.gen(function* () {
			if (extraPoolResource)
				yield* Namespace("pool-namespace", {
					endpoint: "https://example.test",
					token: Redacted.make("fixture"),
					name: "test",
				});
			const self = yield* Self;
			const register: (
				deploy: () => Effect.Effect<void>,
			) => Effect.Effect<void> = Object.getOwnPropertyDescriptor(
				self,
				"registerPool",
			)?.value;
			yield* register(() => Effect.void);
			return {
				deployExternal: () => Effect.void,
				deployDockerfile: () => Effect.void,
				deployCrate: () => Effect.void,
			};
		}),
	);
	const component = {
		digest: `sha256:${"a".repeat(64)}`,
		imports: ["hobo:websocket/sockets@0.1.0"],
		instantiate: async () => ({}),
	};
	const object = createRivetWebSocketDurableObject({
		id: "websocket",
		main: "/src/chat.ts",
		handler,
		definition,
		applicationName: "websocket",
		pool,
		limits: {
			connections: 2,
			topicsPerConnection: 2,
			frameBytes: 100,
			inFlight: 2,
			sendTimeoutMs: 1000,
		},
		callbackLimits: { inFlight: 2, timeoutMs: 1000 },
		outbound: withConnect
			? {
					verify: (endpoint: string) => endpoint === "wss://allowed.test",
					pendingFrames: 4,
				}
			: undefined,
		component,
		verify: () => true,
		nextConnection: () => ({ id: "one", metadata: { path: "/" } }),
		observe: () => {},
	});
	const verifyBinding = vi.fn(() => true);
	const mapperOptions = {
		object,
		definition,
		runtimeProgram: {
			fingerprint: `sha256:${"d".repeat(64)}`,
			verify: () => true,
		},
		sourceFence: {
			sourceDigest: `sha256:${"b".repeat(64)}`,
			environmentDigest: `sha256:${"c".repeat(64)}`,
			proofRef: "host:source",
			verify: () => true,
		},
		resourceTypes,
		verifyBinding,
	};
	const mapper = createRivetWebSocketBindleMapper(mapperOptions);
	return {
		definition,
		object,
		mapper,
		mapperOptions,
		entrypoint,
		verifyBinding,
	};
}

it("maps outbound connections only with an attested endpoint verifier", () => {
	const without = setup();
	expect(without.mapper.operations).not.toContain("connect");
	const { definition, mapper, entrypoint, verifyBinding } = setup(
		false,
		undefined,
		"default",
		false,
		true,
	);
	const declaration = definition.resources.websocket;
	if (!declaration) throw new Error("missing WebSocket declaration");
	expect(mapper.operations).toContain("connect");
	mapper.validate?.({
		bindleName: "chat",
		declaration,
		requirements: definition.requirements,
		entrypoint,
		dependencyDeclarations: {},
	});
	expect(verifyBinding).toHaveBeenCalledWith(
		expect.objectContaining({
			outbound: expect.objectContaining({
				pendingFrames: 4,
				verify: expect.any(Function),
			}),
		}),
	);
});

it("maps an explicit close grant to the native DurableObject", () => {
	const { definition, mapper, entrypoint } = setup(
		false,
		undefined,
		"default",
		true,
	);
	const declaration = definition.resources.websocket;
	if (!declaration) throw new Error("missing WebSocket declaration");
	expect(declaration.declaredAllow).toContain("close");
	expect(mapper.operations).toContain("close");
	expect(() =>
		mapper.validate?.({
			bindleName: "chat",
			declaration,
			requirements: definition.requirements,
			entrypoint,
			dependencyDeclarations: {},
		}),
	).not.toThrow();
});

it("rejects a different SDK definition even when its grants match", () => {
	const { mapperOptions, entrypoint } = setup();
	const definition = bindle("chat", (b) => ({
		websocket: b
			.websocket(entrypoint)
			.allow("accept", "send")
			.with(sessionReplay({ enabled: false })),
	}));
	expect(() =>
		createRivetWebSocketBindleMapper({ ...mapperOptions, definition }),
	).toThrow("RIVET_SOURCE_MISMATCH");
});

it("rejects a different entrypoint, changed grants, or unavailable verification", () => {
	const { definition, mapper, entrypoint, verifyBinding } = setup();
	const declaration = definition.resources.websocket;
	if (!declaration) throw new Error("missing WebSocket declaration");
	const input = {
		bindleName: "chat",
		declaration,
		requirements: definition.requirements,
		entrypoint,
		dependencyDeclarations: {},
	};
	expect(() => mapper.validate?.(input)).not.toThrow();
	expect(verifyBinding).toHaveBeenCalledWith(
		expect.objectContaining({
			handler: "default",
			claim: expect.objectContaining({ sourcePath: "/src/chat.ts" }),
		}),
	);
	expect(() => mapper.validate?.({ ...input, entrypoint: () => ({}) })).toThrow(
		"BINDLE_GRAPH_UNSUPPORTED",
	);
	expect(() =>
		mapper.validate?.({
			...input,
			declaration: { ...declaration, declaredAllow: ["accept", "accept"] },
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	verifyBinding.mockReturnValue(false);
	expect(() => mapper.validate?.(input)).toThrow("RIVET_SOURCE_UNVERIFIED");
});

it("passes the selected source export to the binding verifier", () => {
	const { definition, mapper, entrypoint, verifyBinding } = setup(
		false,
		["Rivet.DurableObject"],
		"ChatSocket",
	);
	const declaration = definition.resources.websocket;
	if (!declaration) throw new Error("missing WebSocket declaration");
	mapper.validate?.({
		bindleName: "chat",
		declaration,
		requirements: definition.requirements,
		entrypoint,
		dependencyDeclarations: {},
	});
	expect(verifyBinding).toHaveBeenCalledWith(
		expect.objectContaining({
			handler: "ChatSocket",
			claim: expect.objectContaining({ sourcePath: "/src/chat.ts" }),
		}),
	);
});

it("rechecks the binding before an already-created mapping effect runs", async () => {
	const { definition, mapper, entrypoint, verifyBinding } = setup();
	const declaration = definition.resources.websocket;
	if (!declaration) throw new Error("missing WebSocket declaration");
	const effect = mapper.build({
		bindleName: "chat",
		declaration,
		requirements: definition.requirements,
		entrypoint,
		dependencyDeclarations: {},
		dependencies: {},
		bindingDependencies: {},
	});
	verifyBinding.mockReturnValue(false);
	await expect(
		Effect.runPromise(
			effect.pipe(
				Effect.provide(objectProviders()),
				Effect.provideService(StackContext, {
					name: "App",
					stage: "test",
					resources: {},
					bindings: {},
					actions: {},
				}),
			),
		),
	).rejects.toThrow("RIVET_SOURCE_UNVERIFIED");
});

it("rejects accessor-backed resource types without executing them", () => {
	const getter = vi.fn(() => "Rivet.DurableObject");
	const allowed = ["Rivet.DurableObject"];
	Object.defineProperty(allowed, "0", { enumerable: true, get: getter });
	expect(() => setup(false, allowed)).toThrow("RIVET_SOURCE_INVALID");
	expect(getter).not.toHaveBeenCalled();
});

it("rejects an accessor-backed replay policy without invoking it", () => {
	const { definition, mapper, entrypoint } = setup();
	const declaration = definition.resources.websocket;
	if (!declaration) throw new Error("missing WebSocket declaration");
	const getter = vi.fn(() => false);
	const config = Object.defineProperty({}, "enabled", {
		enumerable: true,
		get: getter,
	});
	const input = {
		bindleName: "chat",
		declaration: {
			...declaration,
			annotations: [{ provider: "hobo", option: "session-replay", config }],
		},
		requirements: definition.requirements,
		entrypoint,
		dependencyDeclarations: {},
	};
	expect(() => mapper.validate?.(input)).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	expect(getter).not.toHaveBeenCalled();
});

it.each([false, true])(
	"accounts for pool resources; namespace type allowed: %s",
	async (allowed) => {
		const { definition, mapper } = setup(
			true,
			allowed
				? ["Rivet.DurableObject", "Rivet.Namespace"]
				: ["Rivet.DurableObject"],
		);
		const mapped = mapBindleToAlchemy(
			definition,
			{ websocket: mapper },
			{ assessRequirements: () => ({ status: "supported" }) },
		);
		const providers = Layer.effect(
			Providers,
			Provider.collection([DurableObjectResource, Namespace]),
		).pipe(
			Layer.provide(
				Layer.merge(
					Provider.succeed(DurableObjectResource, {
						reconcile: () =>
							Effect.succeed({
								name: "websocket",
								pool: "pool",
								endpoint: "https://example.test",
								namespace: "test",
								token: undefined,
							}),
						delete: () => Effect.void,
					}),
					Provider.succeed(Namespace, {
						reconcile: () =>
							Effect.succeed({
								name: "test",
								endpoint: "https://example.test",
								createdAt: 0,
							}),
						delete: () => Effect.void,
					}),
				),
			),
		);
		const execution = Effect.runPromise(
			Effect.provide(mapped, providers).pipe(
				Effect.provideService(StackContext, {
					name: "App",
					stage: "test",
					resources: {},
					bindings: {},
					actions: {},
				}),
			),
		);
		if (!allowed)
			return expect(execution).rejects.toThrow("PRIMITIVE_UNSUPPORTED");
		const result = await execution;
		expect(result.resources.map((resource) => resource.Type).sort()).toEqual([
			"Rivet.DurableObject",
			"Rivet.Namespace",
		]);
	},
);

it("requires pricing coverage for an additional native pool resource", async () => {
	const { definition, mapper } = setup(true, [
		"Rivet.DurableObject",
		"Rivet.Namespace",
	]);
	const directory = mkdtempSync(join(tmpdir(), "hobo-rivet-pool-pricing-"));
	const previous = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = join(directory, "auth");
	try {
		const providers = Layer.effect(
			Providers,
			Provider.collection([DurableObjectResource, Namespace]),
		).pipe(
			Layer.provide(
				Layer.merge(
					Provider.succeed(DurableObjectResource, {
						reconcile: () =>
							Effect.succeed({
								name: "websocket",
								pool: "pool",
								endpoint: "https://example.test",
								namespace: "test",
								token: undefined,
							}),
						delete: () => Effect.void,
					}),
					Provider.succeed(Namespace, {
						reconcile: () =>
							Effect.succeed({
								name: "test",
								endpoint: "https://example.test",
								createdAt: 0,
							}),
						delete: () => Effect.void,
					}),
				),
			),
		);
		const stack = Stack(
			"SocketApp",
			{ providers, state: inMemoryState() },
			mapBindleToAlchemy(
				definition,
				{ websocket: mapper },
				{ assessRequirements: () => ({ status: "supported" }) },
			).pipe(Effect.map(() => ({}))),
		);
		const plans: FinancialPlan[] = [];
		const provider = createAlchemyIacProvider({
			stack,
			stateOwnership: testStateOwnership,
			runtimeLayer: Alchemist.layer(),
			runtimeDirectory: directory,
			target: alchemyTarget({
				targetId: "yard",
				tenantId: "tenant-a",
				stackName: "SocketApp",
				stage: "test",
				programResourceId: "app",
				sourceDigest: `sha256:${"b".repeat(64)}`,
				inventoryEvidenceRef: "inventory:1",
				resources: [
					{
						resourceId: "websocket",
						resourceType: "Rivet.DurableObject",
						providerId: "fixture-host",
						providerAccountRef: "account-a",
						productId: "actor",
					},
					{
						resourceId: "pool-namespace",
						resourceType: "Rivet.Namespace",
						providerId: "fixture-host",
						providerAccountRef: "account-a",
						productId: "actor",
					},
				],
			}),
			composite: {
				proofRef: "host:source",
				environmentDigest: `sha256:${"c".repeat(64)}`,
				sourceRequirements: [
					{
						resourceId: "websocket",
						resourceType: "Rivet.DurableObject",
						bindleName: "chat",
						applicationName: "websocket",
						sourceKind: "rivet-native-websocket",
						sourcePath: "/src/chat.ts",
					},
				],
				secretFingerprint: {
					key: createSecretKey(Buffer.alloc(32, 23)),
					epoch: "host-key-1",
					proofRef: "host:key",
					verify: () => true,
				},
				verifyEnvironment: () => true,
				verifyPlan: ({ sourceClaims }) => sourceClaims.length === 1,
			},
			financial: previewFinancial(plans),
		});
		await provider.preview(previewProgram("SocketApp", "app", "d"));
		const plan = plans[0];
		if (!plan) throw new Error("missing financial plan");
		expect(
			plan.resources.map((resource) => resource.resourceId).sort(),
		).toEqual(["pool-namespace", "websocket"]);
		const scenario = makeScenario({
			charges: [perUnitCharge("runtime", "minute", "0.25")],
			candidate: [
				workload("agreement-a", [usage("minute", "4", "minute")]),
				workload("agreement-a", [usage("minute", "1", "minute")]),
			],
		});
		const product = scenario.catalog?.products[0];
		const agreement = scenario.state?.agreements[0];
		if (!product || !agreement || scenario.candidate.length !== 2)
			throw new Error("pricing fixture incomplete");
		product.id = "actor";
		product.providerId = "fixture-host";
		agreement.productId = "actor";
		for (const candidate of scenario.candidate) candidate.productRef = "actor";
		rehashScenario(scenario);
		const base = {
			authority: {} as IacFinancialServicesOptions["authority"],
			now: () => "2026-01-02T00:00:00Z",
			verifyLiability: () => false,
			authorize: () => {
				throw new Error("unexpected authorization");
			},
			issueLiability: () => {
				throw new Error("unexpected liability");
			},
		};
		const pricing = { modelId: "terms", revision: "1", scenario };
		const fullModel = {
			...pricing,
			bindings: [
				{ resourceId: "websocket", candidateIndex: 0 },
				{ resourceId: "pool-namespace", candidateIndex: 1 },
			],
		};
		const services = createIacFinancialServices({
			...base,
			pricing: fullModel,
		});
		const differentHost = {
			...plan,
			resources: plan.resources.map((resource) => ({
				...resource,
				providerId: "other-host",
			})),
		};
		expect(services.assess(differentHost)).toMatchObject({
			quote: { ok: false, code: "PRICING_MODEL_SCOPE_MISMATCH" },
			admissionPath: { kind: "unavailable" },
			providerCoverage: {
				providers: [{ providerId: "other-host", status: "unverified" }],
			},
		});
		expect(
			createIacFinancialServices({
				...base,
				pricing: {
					...pricing,
					bindings: [{ resourceId: "websocket", candidateIndex: 0 }],
				},
			}).assess(plan),
		).toMatchObject({
			quote: { ok: false, code: "TARGET_PRICING_INCOMPLETE" },
			admissionPath: { kind: "unavailable" },
			providerCoverage: {
				providers: [{ providerId: "fixture-host", status: "incomplete" }],
			},
		});
		expect(
			createIacFinancialServices({
				...base,
				pricing: {
					...pricing,
					bindings: [
						{ resourceId: "websocket", candidateIndex: 0 },
						{ resourceId: "pool-namespace", candidateIndex: 0 },
					],
				},
			}).assess(plan),
		).toMatchObject({
			quote: { ok: false, code: "TARGET_PRICING_INCOMPLETE" },
			admissionPath: { kind: "unavailable" },
		});
		expect(services.assess(plan)).toMatchObject({
			quote: { ok: true },
			admissionPath: { kind: "bounded-budget" },
			providerCoverage: {
				providers: [
					{
						providerId: "fixture-host",
						status: "quoted",
						model: {
							source: "developer-supplied",
							modelId: "terms",
							revision: "1",
						},
					},
				],
			},
		});
	} finally {
		if (previous === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = previous;
		rmSync(directory, { recursive: true, force: true });
	}
});

it("reports the supported operations and explicit WebSocket limitations", () => {
	const { mapper } = setup();
	const [support] = describeRivetPrimitiveSupport(
		[
			{
				factory: "websocket",
				allowVerbs: [
					"accept",
					"connect",
					"send",
					"broadcast",
					"subscribe",
					"close",
				],
			},
		],
		{ websocket: mapper },
	);
	expect(support).toMatchObject({
		status: "partial",
		bindsEntrypoint: true,
		unsupportedOperations: ["connect"],
		supportedOperations: ["accept", "send", "broadcast", "subscribe", "close"],
	});
	expect(support?.reason).toContain(
		"Replay and additional ports are unsupported",
	);
});

it("maps the SDK declaration to an actual native Alchemy DurableObject", async () => {
	const { definition, mapper } = setup();
	const mapped = mapBindleToAlchemy(
		definition,
		{ websocket: mapper },
		{ assessRequirements: () => ({ status: "supported" }) },
	);
	const providers = fixtureProviders(
		"websocket",
		"https://example.test",
		"test",
	);
	const result = await Effect.runPromise(
		Effect.provide(mapped, providers).pipe(
			Effect.provideService(StackContext, {
				name: "App",
				stage: "test",
				resources: {},
				bindings: {},
				actions: {},
			}),
		),
	);
	expect(result.primary.websocket).toMatchObject({
		FQN: "websocket",
		Type: "Rivet.DurableObject",
	});
	const resource = result.primary.websocket;
	if (!resource) throw new Error("missing mapped resource");
	const source = alchemySourceFor(resource);
	expect(source?.claim).toMatchObject({
		sourceKind: "rivet-native-websocket",
		sourcePath: "/src/chat.ts",
		bindleName: "chat",
		applicationName: "websocket",
	});
	expect(source?.verify(source.claim)).toBe(true);
	expect(source?.verify({ ...source.claim, sourcePath: "/src/other.ts" })).toBe(
		false,
	);
});
