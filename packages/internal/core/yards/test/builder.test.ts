import { camp } from "@hobo/camps";
import {
	CAPABILITY_SLOTS,
	SLOT_BINDING_CONTRACT,
	type SlotBinding,
	slotBinding,
} from "@hobo/core";
import { describe, expect, it } from "vitest";
import {
	BuilderError,
	buildCamp,
	buildStation,
	defineStation,
	StationDefineError,
	YardBindingError,
	YardDefineError,
} from "../src/index.js";
import { buildYard, defineYard, providerIdOf } from "../src/inventory.js";
import type { JsonValue } from "../src/json.js";
import { withEndpoint } from "./provider-fixture.js";

const containerApps = slotBinding({
	slot: "web",
	profile: "web.hosted/v1",
	productId: "birch.container-apps/v1",
	properties: { ingress: "external" },
});
const appService = slotBinding({
	slot: "web",
	profile: "web.hosted/v1",
	productId: "birch.app-service/v1",
	properties: { sku: "P1v3" },
});
const postgres = slotBinding({
	slot: "data",
	profile: "data.postgres/v1",
	productId: "birch.postgres-flexible/v1",
	properties: { tier: "GeneralPurpose" },
});
const blob = slotBinding({
	slot: "bucket",
	profile: "bucket.object/v1",
	productId: "birch.blob-storage/v1",
	properties: { accessTier: "hot" },
});

describe("provider references", () => {
	it("reads a provider id from a namespace object, a string, or { id }", () => {
		expect(providerIdOf({ PROVIDER_ID: "birch" })).toBe("birch");
		expect(providerIdOf("birch")).toBe("birch");
		expect(providerIdOf({ id: "birch" })).toBe("birch");
	});

	it.each([
		"example",
		{ id: "example" },
		{ providerId: "example" },
		{ PROVIDER_ID: "example" },
	])(
		"refuses ID-only provider references when registering a Yard in a Station",
		(bare) => {
			expect(() =>
				buildStation("checkout", (station) => {
					// @ts-expect-error
					station.yard(bare, "host", () => undefined);
				}),
			).toThrow(/configured provider Yard/u);
		},
	);

	it("refuses a factory returning an unparsed Yard", () => {
		expect(() =>
			buildStation("checkout", (station) => {
				const lookalike = { Yard: () => ({ kind: "yard" }) };
				// @ts-expect-error
				station.yard(lookalike, "host", () => undefined);
			}),
		).toThrow(/configured provider Yard/u);
	});

	it("refuses to infer a provider from anything else", () => {
		expect(() => providerIdOf({} as never)).toThrowError(BuilderError);
		try {
			providerIdOf({ name: "birch" } as never);
			expect.unreachable("expected a refusal");
		} catch (error) {
			expect((error as BuilderError).code).toBe("PROVIDER_REF_UNRESOLVED");
			expect((error as BuilderError).remediation).toContain(
				"import a configured Yard",
			);
		}
	});
});

describe("buildYard equivalence with defineYard", () => {
	it("produces a Yard deep-equal to the defineYard authoring of the same thing", () => {
		const built = buildYard({ PROVIDER_ID: "birch" }, "prod-eu", (y) => {
			y.region("westeurope").residency("eu").label("tier", "public");
			y.web(containerApps, appService);
			y.data(postgres);
			y.bucket(blob);
			y.camp("api", (c) => c.production().label("exposure", "public"));
			y.camp("preview", (c) =>
				c.preview().require("ephemeral").label("ttl", "72h"),
			);
		});

		const defined = defineYard("prod-eu", {
			provider: "birch",
			region: "westeurope",
			residency: ["eu"],
			labels: { tier: "public" },
			web: [containerApps, appService],
			data: postgres,
			bucket: blob,
			camps: [
				camp("api", { envType: "production", labels: { exposure: "public" } }),
				camp("preview", {
					envType: "ephemeral",
					require: ["ephemeral"],
					labels: { ttl: "72h" },
				}),
			],
		});

		expect(built).toEqual(defined);
	});

	it("compiles slot methods for exactly the CAPABILITY_SLOTS vocabulary", () => {
		const seen: string[] = [];
		buildYard("birch", "vocab", (y) => {
			for (const slot of CAPABILITY_SLOTS) {
				expect(y[slot]).toBeTypeOf("function");
				seen.push(slot);
			}
			y.web(containerApps);
		});
		expect(seen).toEqual([...CAPABILITY_SLOTS]);
	});
});

describe("nesting replaces attachment", () => {
	it("derives yardId and providerId for a nested camp", () => {
		const built = buildYard("birch", "prod-eu", (y) => {
			y.region("westeurope");
			y.web(containerApps);
			y.camp("api", (c) => c.production());
		});

		expect(built.camps).toHaveLength(1);
		const nested = built.camps[0];
		expect(nested?.id).toBe("prod-eu/api");
		expect(nested?.name).toBe("prod-eu/api");
		expect(nested?.derivedProviderId).toBe("birch");
		expect(nested?.enclosingYardId).toBe("prod-eu");
	});

	it("accepts a Camp authored separately by buildCamp", () => {
		const preview = buildCamp("preview", (c) => c.preview().require("cheap"));
		expect(preview.id).toBe("preview");
		expect(preview.derivedProviderId).toBeUndefined();

		const built = buildYard("birch", "prod-eu", (y) => {
			y.web(containerApps);
			y.camp(preview);
		});
		expect(built.camps[0]?.id).toBe("prod-eu/preview");
		expect(built.camps[0]?.derivedProviderId).toBe("birch");
	});

	it("preserves a named logical Camp through independently built Yard placements", () => {
		const source = buildYard("birch", "east", (y) => {
			y.web(containerApps);
			y.camp("api", (c) => c.logicalId("shop/api").production());
		});
		const destination = buildYard("ridge", "west", (y) => {
			y.camp("api", (c) => c.logicalId("shop/api").production());
		});
		expect(source.camps[0]).toMatchObject({
			id: "east/api",
			logicalId: "shop/api",
			enclosingYardId: "east",
		});
		expect(destination.camps[0]).toMatchObject({
			id: "west/api",
			logicalId: "shop/api",
			enclosingYardId: "west",
			derivedProviderId: "ridge",
		});
	});
});

describe("slot accumulation", () => {
	it("accumulates repeated slot calls instead of replacing them", () => {
		const built = buildYard("birch", "prod-eu", (y) => {
			y.web(containerApps);
			y.web(appService);
		});

		expect(built.bindings.map((row) => row.productId)).toEqual([
			"birch.app-service/v1",
			"birch.container-apps/v1",
		]);
	});

	it("refuses a slot call that declares no offerings", () => {
		try {
			buildYard("birch", "prod-eu", (y) => {
				y.web();
			});
			expect.unreachable("expected a refusal");
		} catch (error) {
			expect(error).toBeInstanceOf(BuilderError);
			expect((error as BuilderError).code).toBe("SLOT_CALL_EMPTY");
		}
	});
});

describe("determinism", () => {
	it("does not let declaration order reach the Yard record", () => {
		const forward = buildYard("birch", "prod-eu", (y) => {
			y.region("westeurope").region("northeurope");
			y.web(containerApps, appService);
			y.data(postgres);
			y.bucket(blob);
			y.label("tier", "public").label("owner", "platform");
			y.camp("api", (c) => c.production());
			y.camp("preview", (c) => c.preview());
		});
		const backward = buildYard("birch", "prod-eu", (y) => {
			y.camp("preview", (c) => c.preview());
			y.camp("api", (c) => c.production());
			y.label("owner", "platform").label("tier", "public");
			y.bucket(blob);
			y.data(postgres);
			y.web(appService);
			y.web(containerApps);
			y.region("northeurope").region("westeurope");
		});

		expect(backward).toEqual(forward);
		expect(JSON.stringify(backward)).toBe(JSON.stringify(forward));
	});

	it("preserves registration order while canonicalizing the wire references", () => {
		const yardA = withEndpoint(
			buildYard("birch", "a", (y) => {
				y.web(containerApps);
			}),
		);
		const yardB = withEndpoint(
			buildYard("birch", "b", (y) => {
				y.data(postgres);
			}),
		);

		const forward = buildStation("acme", (s) => {
			s.tenant("acme").residency("eu");
			s.yard(yardA).yard(yardB);
		});
		const backward = buildStation("acme", (s) => {
			s.yard(yardB).yard(yardA);
			s.residency("eu").tenant("acme");
		});

		expect(backward.yardRefs).toEqual(forward.yardRefs);
		expect(backward.yards).toEqual([yardB, yardA]);
	});
});

describe("buildStation equivalence with defineStation", () => {
	it("registers independently configured Yards by reference", () => {
		const coast = withEndpoint(defineYard("coast", { provider: "team" }));
		const inland = withEndpoint(defineYard("inland", { provider: "team" }));
		const built = buildStation("acme", (station) => {
			station.tenant("acme").residency("eu").yard(inland).yard(coast);
		});
		const defined = defineStation("acme", {
			isolation: { tenant: "acme", residency: "eu" },
			yards: [inland, coast],
		});
		expect(built).toEqual(defined);
		expect(built.yards[0]).toBe(inland);
		expect(built.yardRefs).toEqual(["coast", "inland"]);
	});

	it("defaults isolation exactly as defineStation does", () => {
		const yardOnly = withEndpoint(
			buildYard("birch", "a", (y) => {
				y.web(containerApps);
			}),
		);
		const built = buildStation("acme", (s) => {
			s.yard(yardOnly);
		});
		expect(built.isolation).toEqual({
			tenant: "acme",
			residency: "local",
			airgap: false,
			trustDomain: "acme.hobo.local",
		});
	});

	it("carries an airgap declaration through", () => {
		const yardOnly = withEndpoint(
			buildYard("birch", "a", (y) => {
				y.web(containerApps);
			}),
		);
		expect(
			buildStation("acme", (s) => {
				s.airgap();
				s.yard(yardOnly);
			}).isolation.airgap,
		).toBe(true);
	});
});

describe("every existing refusal still fires through the builder", () => {
	it("SLOT_KEY_MISMATCH", () => {
		try {
			buildYard("birch", "prod-eu", (y) => {
				y.bucket(postgres);
			});
			expect.unreachable("expected a refusal");
		} catch (error) {
			expect(error).toBeInstanceOf(YardDefineError);
			expect((error as YardDefineError).code).toBe("SLOT_KEY_MISMATCH");
		}
	});

	it("SLOT_PROFILE_MISMATCH", () => {
		const misfiled: SlotBinding = {
			contract: SLOT_BINDING_CONTRACT,
			slot: "bucket",
			profile: "data.postgres/v1",
			productId: "birch.postgres-flexible/v1",
			properties: {},
		};
		try {
			buildYard("birch", "prod-eu", (y) => {
				y.bucket(misfiled);
			});
			expect.unreachable("expected a refusal");
		} catch (error) {
			expect((error as YardDefineError).code).toBe("SLOT_PROFILE_MISMATCH");
		}
	});

	it("SLOT_BINDING_CREDENTIAL_PROPERTY", () => {
		try {
			buildYard("birch", "prod-eu", (y) => {
				y.bucket(
					slotBinding({
						slot: "bucket",
						profile: "bucket.object/v1",
						productId: "birch.blob-storage/v1",
						properties: { accessKey: "hunter2", apiKey: "hunter2" },
					}),
				);
			});
			expect.unreachable("expected a refusal");
		} catch (error) {
			expect((error as { code?: string }).code).toBe(
				"SLOT_BINDING_CREDENTIAL_PROPERTY",
			);
		}
	});

	it("YARD_BINDING_DUPLICATE", () => {
		try {
			buildYard("birch", "prod-eu", (y) => {
				y.web(containerApps);
				y.web(containerApps);
			});
			expect.unreachable("expected a refusal");
		} catch (error) {
			expect(error).toBeInstanceOf(YardBindingError);
			expect((error as YardBindingError).code).toBe("YARD_BINDING_DUPLICATE");
		}
	});

	it("YARD_BINDING_EMPTY_CONSTRAINT", () => {
		const unconstrained: SlotBinding = {
			contract: SLOT_BINDING_CONTRACT,
			slot: "bucket",
			profile: "bucket.object/v1",
			properties: {},
		};
		try {
			buildYard("birch", "prod-eu", (y) => {
				y.bucket(unconstrained);
			});
			expect.unreachable("expected a refusal");
		} catch (error) {
			expect(error).toBeInstanceOf(YardBindingError);
			expect((error as YardBindingError).code).toBe(
				"YARD_BINDING_EMPTY_CONSTRAINT",
			);
		}
	});

	it("STATION_NO_YARDS", () => {
		try {
			buildStation("acme", (s) => {
				s.tenant("acme");
			});
			expect.unreachable("expected a refusal");
		} catch (error) {
			expect(error).toBeInstanceOf(StationDefineError);
			expect((error as StationDefineError).code).toBe("STATION_NO_YARDS");
		}
	});

	it("STATION_DUPLICATE_YARD", () => {
		try {
			buildStation("acme", (s) => {
				s.yard(withEndpoint(defineYard("prod-eu", { provider: "team" })));
				s.yard(withEndpoint(defineYard("prod-eu", { provider: "team" })));
			});
			expect.unreachable("expected a refusal");
		} catch (error) {
			expect(error).toBeInstanceOf(StationDefineError);
			expect((error as StationDefineError).code).toBe("STATION_DUPLICATE_YARD");
		}
	});

	it("refuses an unusable provider before the callback body runs", () => {
		let bodyRan = false;
		let raised: JsonValue;
		try {
			buildYard({} as never, "prod-eu", (y) => {
				bodyRan = true;
				y.web(containerApps);
			});
		} catch (error) {
			raised = error;
		}

		expect(raised).toBeInstanceOf(BuilderError);
		expect((raised as BuilderError).code).toBe("PROVIDER_REF_UNRESOLVED");
		expect(bodyRan, "the callback must not run without a provider").toBe(false);
	});
});

describe("camp builder", () => {
	it("matches camp() for the same declaration", () => {
		expect(
			buildCamp("api", (c) =>
				c
					.production()
					.require("gpu", "fast")
					.prefer("cheap")
					.label("exposure", "public")
					.runtime("node22")
					.pin("data", "birch.postgres"),
			),
		).toEqual(
			camp("api", {
				envType: "production",
				require: ["gpu", "fast"],
				prefer: ["cheap"],
				labels: { exposure: "public" },
				runtimeRequirements: ["node22"],
				resolverConfig: {
					pins: [{ slot: "data", resolverId: "birch.postgres" }],
				},
			}),
		);
	});

	it("rejects an external Camp with no environment type on attachment", () => {
		const { envType, ...missingType } = buildCamp("prod", (c) => c.preview());
		expect(envType).toBe("ephemeral");

		expect(() => buildYard("aws", "shop", (y) => y.camp(missingType))).toThrow(
			/envType/,
		);
	});

	it("requires an environment declaration on named and nested Camps", () => {
		expect(() => buildCamp("prod")).toThrow(/envType/);
		expect(() => buildCamp("prod", (c) => c.label("owner", "shop"))).toThrow(
			/envType/,
		);
		expect(() =>
			buildYard("aws", "public", (y) =>
				y.camp("prod", (c) => c.require("gpu")),
			),
		).toThrow(/envType/);
		expect(buildCamp("prod", (c) => c.preview()).envType).toBe("ephemeral");
	});
});
