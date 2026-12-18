import * as Output from "alchemy/Output";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { describe, expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { mapBindleToAlchemy } from "../src/bindle.js";
import type { AlchemyBindleMapping } from "../src/bindle-contract.js";
import {
	composeExternalConnections,
	existingConnection,
	existingExternalConnection,
	existingExternalReachability,
} from "../src/existing-connection.js";
import { createAlchemyTestHarness } from "../src/test-harness/index.js";

describe("existing connection resource", () => {
	it("checks the external binding and only records whether it is reachable", async () => {
		let checks = 0;
		const owner = existingConnection(
			"Owner.ExistingConnection",
			Effect.sync(() => {
				checks += 1;
			}),
		);
		const harness = createAlchemyTestHarness({ providers: owner.providers() });
		await harness.withProviderSession(async (session) => {
			const deployed = await session.deploy(
				"attached",
				Effect.gen(function* () {
					const { primary } = yield* owner.mapping.build({
						declaration: { name: "connection" },
					});
					return { reachable: primary.reachable };
				}),
			);
			expect(deployed.outputs).toEqual({ reachable: true });
			await deployed.destroy();
		});
		expect(checks).toBeGreaterThan(0);
	});
	it("redacts unexpected check defects", async () => {
		const owner = existingConnection(
			"Owner.DefectiveConnection",
			Effect.sync(() => {
				throw new Error("private upstream detail");
			}),
		);
		const harness = createAlchemyTestHarness({ providers: owner.providers() });
		let caught: unknown;
		try {
			await harness.withProviderSession(async (session) => {
				await session.deploy(
					"defect",
					Effect.gen(function* () {
						yield* owner.mapping.build({ declaration: { name: "connection" } });
						return {};
					}),
				);
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toMatchObject({
			_tag: "ConnectionUnavailable",
			message: "The declared connection could not be verified",
		});
		expect(JSON.stringify(caught)).not.toContain("private upstream detail");
	});
	it("reports an unreachable provider without including the underlying error", async () => {
		const owner = existingConnection(
			"Owner.UnavailableConnection",
			Effect.fail(new Error("private upstream detail")),
		);
		const harness = createAlchemyTestHarness({ providers: owner.providers() });
		await expect(
			harness.withProviderSession(async (session) => {
				await session.deploy(
					"missing",
					Effect.gen(function* () {
						const { primary } = yield* owner.mapping.build({
							declaration: { name: "connection" },
						});
						return { reachable: primary.reachable };
					}),
				);
			}),
		).rejects.toThrow(/connection could not be verified/i);
	});
});

const externalRequirements = {
	assessRequirements: () => ({ status: "supported" as const }),
};
const externalStack = {
	name: "shop",
	stage: "test",
	resources: {},
	bindings: {},
	actions: {},
};

describe("existing external dependency mapping", () => {
	it("exposes a dependency output only for the exact verified external declaration", async () => {
		let authorized = true;
		const external = existingExternalConnection("Example.External", {
			check: Effect.void,
			timeoutMs: 1000,
			verify: () => authorized,
		});
		const app = bindle("shop", (b) => ({
			upstream: b.external({ endpoints: { api: "https://example.test" } }),
		}));
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(
				app,
				{ external: external.mapping },
				externalRequirements,
			).pipe(
				Effect.provideService(StackContext, {
					...externalStack,
					resources: {},
					bindings: {},
					actions: {},
				}),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		const resource = mapped.primary.upstream;
		const declaration = app.resources.upstream;
		if (!resource || !declaration) throw new Error("mapped dependency missing");
		const input = {
			bindleName: "shop",
			declaration,
			requirements: app.requirements,
			entrypoint: undefined,
			dependencyDeclarations: {},
		};
		expect(Output.isOutput(existingExternalReachability(resource, input))).toBe(
			true,
		);
		expect(() =>
			existingExternalReachability(resource, { ...input, bindleName: "other" }),
		).toThrow();
		const other = bindle("shop", (b) => ({
			upstream: b.external({ endpoints: { api: "https://different.test" } }),
		})).resources.upstream;
		if (!other) throw new Error("other dependency missing");
		expect(() =>
			existingExternalReachability(resource, { ...input, declaration: other }),
		).toThrow();
		expect(() =>
			existingExternalReachability(Object.create(resource), input),
		).toThrow("external dependency has no verified connection mapping");
		authorized = false;
		expect(() => existingExternalReachability(resource, input)).toThrow();
	});

	it("verifies and maps exact connection metadata without persisting it in the Alchemy resource", async () => {
		const claims: unknown[] = [];
		const external = existingExternalConnection("Example.External", {
			check: Effect.void,
			timeoutMs: 1000,
			verify: (claim) => {
				claims.push(claim);
				return true;
			},
		});
		const app = bindle("shop", (b) => ({
			upstream: b.external({
				connectionString: "secret-connection",
				endpoints: { api: "https://example.test" },
				managedBy: { provider: "partner", via: "marketplace" },
			}),
		}));
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(
				app,
				{ external: external.mapping },
				externalRequirements,
			).pipe(
				Effect.provideService(StackContext, externalStack),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		expect(mapped.primary.upstream?.Type).toBe("Example.External");
		expect(mapped.primary.upstream?.Props).toEqual({});
		expect(claims).toContainEqual({
			bindleName: "shop",
			resourceName: "upstream",
			resourceType: "Example.External",
			configuration: {
				runtime: "none",
				kind: "external",
				connectionString: "secret-connection",
				endpoints: { api: "https://example.test" },
				managedBy: { provider: "partner", via: "marketplace" },
			},
		});
	});
	it("refuses unverified, asynchronous, or throwing verification without exposing connection data", () => {
		const app = bindle("shop", (b) => ({
			upstream: b.external({ connectionString: "secret-connection" }),
		}));
		for (const verify of [
			() => false,
			() => {
				throw Error("secret-connection");
			},
			() => Promise.resolve(true) as never,
		]) {
			const external = existingExternalConnection("Example.External", {
				check: Effect.void,
				timeoutMs: 1000,
				verify,
			});
			expect(() =>
				mapBindleToAlchemy(
					app,
					{ external: external.mapping },
					externalRequirements,
				),
			).toThrow("external declaration was not verified");
			try {
				mapBindleToAlchemy(
					app,
					{ external: external.mapping },
					externalRequirements,
				);
			} catch (error) {
				expect(String(error)).not.toContain("secret-connection");
			}
		}
	});
	it("rejects invalid bounds and configurations before verification", () => {
		for (const timeoutMs of [0, -1, 300001, NaN])
			expect(() =>
				existingExternalConnection("Example.External", {
					check: Effect.void,
					timeoutMs,
					verify: () => true,
				}),
			).toThrow("external check timeout is invalid");
		let verified = 0;
		const external = existingExternalConnection("Example.External", {
			check: Effect.void,
			timeoutMs: 1000,
			verify: () => {
				verified++;
				return true;
			},
		});
		const endpoints = Object.fromEntries(
			Array.from({ length: 33 }, (_, i) => [`port-${i}`, "service"]),
		);
		const app = bindle("shop", (b) => ({
			upstream: b.external({ endpoints }),
		}));
		expect(() =>
			mapBindleToAlchemy(
				app,
				{ external: external.mapping },
				externalRequirements,
			),
		).toThrow("external configuration is invalid");
		expect(verified).toBe(0);
	});
	it("does not reuse one mapper for a different declaration", () => {
		const external = existingExternalConnection("Example.External", {
			check: Effect.void,
			timeoutMs: 1000,
			verify: () => true,
		});
		const app = (endpoint: string) =>
			bindle("shop", (b) => ({
				upstream: b.external({ endpoints: { api: endpoint } }),
			}));
		mapBindleToAlchemy(
			app("first"),
			{ external: external.mapping },
			externalRequirements,
		);
		expect(() =>
			mapBindleToAlchemy(
				app("second"),
				{ external: external.mapping },
				externalRequirements,
			),
		).toThrow("external declaration was not verified");
	});
	it("checks the captured connection and revalidates before disclosing reachability", async () => {
		let checks = 0;
		let verifications = 0;
		const options = {
			check: Effect.sync(() => {
				checks++;
			}),
			timeoutMs: 1000,
			verify: () => {
				verifications++;
				return true;
			},
		};
		const external = existingExternalConnection("Example.External", options);
		options.check = Effect.sync(() => {
			throw Error("replaced check");
		});
		const app = bindle("shop", (b) => ({ upstream: b.external() }));
		const program = mapBindleToAlchemy(
			app,
			{ external: external.mapping },
			externalRequirements,
		);
		const harness = createAlchemyTestHarness({
			providers: external.providers(),
		});
		await harness.withProviderSession(async (session) => {
			const deployed = await session.deploy(
				"available",
				Effect.gen(function* () {
					yield* program;
					return {};
				}),
			);
			expect(deployed.outputs).toEqual({});
			await deployed.destroy();
		});
		expect(checks).toBeGreaterThan(0);
		expect(verifications).toBeGreaterThanOrEqual(4);
	});
	it("rechecks the verified declaration before running the provider check", async () => {
		let allowed = true;
		let checks = 0;
		const external = existingExternalConnection("Example.External", {
			timeoutMs: 1000,
			check: Effect.sync(() => {
				checks++;
			}),
			verify: () => allowed,
		});
		const app = bindle("shop", (b) => ({ upstream: b.external() }));
		const program = mapBindleToAlchemy(
			app,
			{ external: external.mapping },
			externalRequirements,
		);
		const harness = createAlchemyTestHarness({
			providers: external.providers(),
		});
		await expect(
			harness.withProviderSession(async (session) => {
				await session.deploy(
					"revoked",
					Effect.gen(function* () {
						yield* program;
						allowed = false;
						return {};
					}),
				);
			}),
		).rejects.toThrow(/connection could not be verified/i);
		expect(checks).toBe(0);
	});
	it("does not report reachability after verification is revoked during the check", async () => {
		let allowed = true;
		const external = existingExternalConnection("Example.External", {
			check: Effect.sync(() => {
				allowed = false;
			}),
			timeoutMs: 1000,
			verify: () => allowed,
		});
		const app = bindle("shop", (b) => ({ upstream: b.external() }));
		const program = mapBindleToAlchemy(
			app,
			{ external: external.mapping },
			externalRequirements,
		);
		const harness = createAlchemyTestHarness({
			providers: external.providers(),
		});
		await expect(
			harness.withProviderSession(async (session) => {
				await session.deploy(
					"revoked-during-check",
					Effect.gen(function* () {
						yield* program;
						return {};
					}),
				);
			}),
		).rejects.toThrow(/connection could not be verified/i);
	});
	it("bounds an uninterruptible check and refuses overlapping retries", async () => {
		let checks = 0;
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const external = existingExternalConnection("Example.External", {
			check: Effect.suspend(() => {
				checks++;
				return checks === 1
					? Effect.uninterruptible(Effect.promise(() => gate))
					: Effect.void;
			}),
			timeoutMs: 20,
			verify: () => true,
		});
		const app = bindle("shop", (b) => ({ upstream: b.external() }));
		const program = mapBindleToAlchemy(
			app,
			{ external: external.mapping },
			externalRequirements,
		);
		const harness = createAlchemyTestHarness({
			providers: external.providers(),
		});
		await harness.withProviderSession(async (session) => {
			const deploy = (name: string) =>
				session.deploy(
					name,
					Effect.gen(function* () {
						yield* program;
						return {};
					}),
				);
			const first = deploy("slow").then(
				() => "success",
				() => "unavailable",
			);
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				expect(
					await Promise.race([
						first,
						new Promise((resolve) => {
							timer = setTimeout(() => resolve("stalled"), 2000);
						}),
					]),
				).toBe("unavailable");
				await expect(deploy("overlap")).rejects.toBeDefined();
				expect(checks).toBe(1);
			} finally {
				if (timer !== undefined) clearTimeout(timer);
				release();
			}
			await new Promise<void>((resolve) => setImmediate(resolve));
			const recovered = await deploy("recovered");
			await recovered.destroy();
			expect(checks).toBeGreaterThan(1);
		});
	});
	it("bounds an unresponsive external check", async () => {
		let completed = () => {};
		const stopped = new Promise<void>((resolve) => {
			completed = resolve;
		});
		const external = existingExternalConnection("Example.External", {
			check: Effect.never.pipe(Effect.ensuring(Effect.sync(completed))),
			timeoutMs: 25,
			verify: () => true,
		});
		const app = bindle("shop", (b) => ({ upstream: b.external() }));
		const program = mapBindleToAlchemy(
			app,
			{ external: external.mapping },
			externalRequirements,
		);
		const harness = createAlchemyTestHarness({
			providers: external.providers(),
		});
		await expect(
			harness.withProviderSession(async (session) => {
				await session.deploy(
					"timed-out",
					Effect.gen(function* () {
						yield* program;
						return {};
					}),
				);
			}),
		).rejects.toThrow(/connection could not be verified/i);
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			expect(
				await Promise.race([
					stopped.then(() => "stopped"),
					new Promise((resolve) => {
						timer = setTimeout(() => resolve("still-running"), 2000);
					}),
				]),
			).toBe("stopped");
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	});
});

describe("multiple external dependencies", () => {
	it("maps and checks each declaration through its own provider", async () => {
		const checked: string[] = [];
		const customer = existingExternalConnection("Example.Customer", {
			check: Effect.sync(() => {
				checked.push("customer");
			}),
			timeoutMs: 1000,
			verify: (claim) => claim.resourceName === "customer",
		});
		const payment = existingExternalConnection("Example.Payment", {
			check: Effect.sync(() => {
				checked.push("payment");
			}),
			timeoutMs: 1000,
			verify: (claim) => claim.resourceName === "payment",
		});
		const mapping = composeExternalConnections([
			{ name: "customer", mapping: customer.mapping },
			{ name: "payment", mapping: payment.mapping },
		]);
		const app = bindle("shop", (b) => ({
			customer: b.external(),
			payment: b.external(),
		}));
		const program = mapBindleToAlchemy(
			app,
			{ external: mapping },
			externalRequirements,
		);
		const harness = createAlchemyTestHarness({
			providers: Layer.merge(customer.providers(), payment.providers()),
		});
		await harness.withProviderSession(async (session) => {
			const deployed = await session.deploy(
				"multiple",
				Effect.gen(function* () {
					const result = yield* program;
					expect(result.primary.customer?.Type).toBe("Example.Customer");
					expect(result.primary.payment?.Type).toBe("Example.Payment");
					return {};
				}),
			);
			await deployed.destroy();
		});
		expect(checked).toContain("customer");
		expect(checked).toContain("payment");
	});
	it("rejects swapped connections before either check is dispatched", () => {
		let checks = 0;
		const customer = existingExternalConnection("Example.Customer", {
			check: Effect.sync(() => {
				checks++;
			}),
			timeoutMs: 1000,
			verify: (claim) => claim.resourceName === "customer",
		});
		const payment = existingExternalConnection("Example.Payment", {
			check: Effect.sync(() => {
				checks++;
			}),
			timeoutMs: 1000,
			verify: (claim) => claim.resourceName === "payment",
		});
		const mapping = composeExternalConnections([
			{ name: "customer", mapping: payment.mapping },
			{ name: "payment", mapping: customer.mapping },
		]);
		const app = bindle("shop", (b) => ({
			customer: b.external(),
			payment: b.external(),
		}));
		expect(() =>
			mapBindleToAlchemy(app, { external: mapping }, externalRequirements),
		).toThrow("external declaration was not verified");
		expect(checks).toBe(0);
	});
	it("rejects duplicate names or provider resource types and missing declarations", () => {
		const one = existingExternalConnection("Example.One", {
			check: Effect.void,
			timeoutMs: 1000,
			verify: () => true,
		});
		expect(() => composeExternalConnections([])).toThrow();
		expect(() =>
			composeExternalConnections([
				{ name: "forged", mapping: { ...one.mapping } },
			]),
		).toThrow();
		expect(() =>
			composeExternalConnections([
				{ name: "one", mapping: one.mapping },
				{ name: "one", mapping: one.mapping },
			]),
		).toThrow();
		expect(() =>
			composeExternalConnections([
				{ name: "one", mapping: one.mapping },
				{ name: "two", mapping: one.mapping },
			]),
		).toThrow();
		const mapping = composeExternalConnections([
			{ name: "one", mapping: one.mapping },
		]);
		const app = bindle("shop", (b) => ({ two: b.external() }));
		expect(() =>
			mapBindleToAlchemy(app, { external: mapping }, externalRequirements),
		).toThrow("external declaration has no mapping");
	});
	it("rejects duplicate names even when the mapping types differ", () => {
		const one = existingExternalConnection("Example.One", {
			check: Effect.void,
			timeoutMs: 1000,
			verify: () => true,
		});
		const two = existingExternalConnection("Example.Two", {
			check: Effect.void,
			timeoutMs: 1000,
			verify: () => true,
		});
		expect(() =>
			composeExternalConnections([
				{ name: "same", mapping: one.mapping },
				{ name: "same", mapping: two.mapping },
			]),
		).toThrow("external mappings need distinct names and resource types");
	});
	it("accepts at most 32 distinct verified mappings", () => {
		const entries = Array.from({ length: 33 }, (_, index) => {
			const connection = existingExternalConnection(`Example.Type${index}`, {
				check: Effect.void,
				timeoutMs: 1000,
				verify: () => true,
			});
			return { name: `connection-${index}`, mapping: connection.mapping };
		});
		expect(() =>
			composeExternalConnections(entries.slice(0, 32)),
		).not.toThrow();
		expect(() => composeExternalConnections(entries)).toThrow(
			"one to thirty-two external mappings are required",
		);
	});
});
