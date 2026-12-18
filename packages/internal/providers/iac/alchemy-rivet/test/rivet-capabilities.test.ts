import type { PoolHost } from "@alchemy.run/rivet/Host";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import { describeAlchemyPrimitiveSupport } from "@hobo/iac-alchemy/bindle-contract";
import * as Effect from "effect/Effect";
import { setup } from "rivetkit";
import { describe, expect, it } from "vitest";
import { CATALOG } from "../../../../core/bindles/src/catalog.js";
import { CATALOG_ROWS } from "../../../../core/bindles/src/types.js";
import {
	createRivetPrimitiveMappers,
	describeRivetPrimitiveSupport,
} from "../src/rivet.js";
import { createRivetMultiPoolPrimitiveMappers } from "../src/rivet-multi.js";
import { createRivetHttpActor } from "../src/rivet-runtime.js";

const kinds = ["api", "web", "service", "ui"] as const;
const catalog = [
	...kinds.map((factory) => ({
		factory,
		allowVerbs: factory === "ui" ? ["render", "drive"] : [],
	})),
	{ factory: "queue", allowVerbs: ["enqueue", "dequeue"] },
	{ factory: "topic", allowVerbs: ["publish", "subscribe"] },
];

function application(kind: (typeof kinds)[number], index: number) {
	const entrypoint = () => () => new Response(kind);
	const binding = createRivetHttpActor({
		actorName: kind,
		entrypoint,
		authorize: () => true,
	});
	const sourceDigest = `sha256:${"a".repeat(64)}`;
	const source = {
		main: `/src/${kind}.ts`,
		resourceName: kind,
		kind,
		actorName: kind,
		sourceDigest,
		sourceFence: {
			sourceDigest,
			environmentDigest: `sha256:${"b".repeat(64)}`,
			proofRef: "test:source-fence",
			verify: () => true,
		},
		registry: setup({ use: { [kind]: binding.actor }, noWelcome: true }),
		binding,
		verifySource: () => true,
	};
	const poolHost: PoolHost["Service"] = {
		deployExternal: () => Effect.void,
		deployDockerfile: () => Effect.void,
		deployCrate: () => Effect.void,
	};
	return {
		source,
		entrypoint,
		poolHost,
		poolDigest: `sha256:${String(index + 1).repeat(64)}`,
		isolationDigest: `sha256:${String(index + 1).repeat(64)}`,
	};
}

describe("Rivet source-aware primitive capabilities", () => {
	it("accounts for every HoBo catalog entry and explains the messaging gaps", () => {
		const { source } = application("web", 0);
		const rows = describeRivetPrimitiveSupport(
			CATALOG,
			createRivetPrimitiveMappers(source),
		);
		for (const row of rows) {
			expect(row.hosting).toEqual({
				runtime: "rivet",
				requiresHost: true,
				builtInPricing: false,
				pricingWithoutModel: "unavailable",
				modelSource: "developer-supplied",
			});
			expect(Object.isFrozen(row.hosting)).toBe(true);
		}
		expect(rows.map((row) => row.kind)).toEqual(
			CATALOG_ROWS.map((row) => row.factory),
		);
		expect(
			rows.filter((row) => row.status === "partial").map((row) => row.kind),
		).toEqual(["web"]);
		expect(rows.filter((row) => row.status === "unsupported")).toHaveLength(
			CATALOG_ROWS.length - 1,
		);
		expect(
			rows.every(
				(row) =>
					row.reason.length > 0 &&
					!row.reason.includes(
						"No Rivet Bindle mapping is implemented for this primitive",
					),
			),
		).toBe(true);
		expect(rows.find((row) => row.kind === "queue")?.reason).toContain(
			"byte-and-attribute",
		);
		expect(rows.find((row) => row.kind === "topic")?.reason).toContain(
			"No verified Rivet durable topic mapping",
		);
		expect(rows.find((row) => row.kind === "topic")?.reason).toContain(
			"consumer-group leases",
		);
		expect(
			rows.find((row) => row.kind === "topic")?.unsupportedOperations,
		).toEqual(["publish", "subscribe"]);
	});

	it("reports explicit custom mapper limitations and unknown kinds without claiming native support", () => {
		const { source } = application("web", 0);
		const mappers = createRivetPrimitiveMappers(source);
		const rows = describeRivetPrimitiveSupport(
			[
				{ factory: "topic", allowVerbs: ["publish", "subscribe"] },
				{ factory: "future-kind", allowVerbs: [] },
			],
			{
				...mappers,
				topic: {
					...mappers.web,
					operations: ["publish"],
					limitations: ["Custom publisher only."],
				},
			},
		);
		expect(rows[0]).toMatchObject({
			status: "partial",
			supportedOperations: ["publish"],
			unsupportedOperations: ["subscribe"],
			reason: "Unsupported operations: subscribe. Custom publisher only.",
		});
		expect(rows[1]).toMatchObject({
			status: "unsupported",
			reason: "No Rivet Bindle mapping is implemented for this primitive.",
		});
	});

	it.each(kinds)(
		"reports only the supplied %s source as partially mapped",
		(kind) => {
			const { source } = application(kind, 0);
			const mappers = createRivetPrimitiveMappers(source);
			expect(Object.isFrozen(mappers)).toBe(true);
			expect(
				kinds.every((key) => Object.isFrozen(mappers[key].resourceTypes)),
			).toBe(true);
			expect(Object.isFrozen(mappers[kind].limitations)).toBe(true);
			const rows = describeAlchemyPrimitiveSupport(catalog, mappers);
			for (const row of rows) {
				if (row.kind === kind) {
					expect(row.status).toBe("partial");
					expect(row.resourceTypes).toEqual(["Rivet.DurableObject"]);
					expect(row.limitations.join(" ")).toContain("dependencies");
				} else expect(row.status).toBe("unsupported");
			}
		},
	);

	it("reports UI render and drive as unsupported and rejects either grant", () => {
		const { source, entrypoint } = application("ui", 0);
		const mappers = createRivetPrimitiveMappers(source);
		const row = describeRivetPrimitiveSupport(CATALOG, mappers).find(
			(item) => item.kind === "ui",
		);
		expect(row).toMatchObject({
			status: "partial",
			resourceTypes: ["Rivet.DurableObject"],
			supportedOperations: [],
			unsupportedOperations: ["render", "drive"],
		});
		for (const operation of ["render", "drive"]) {
			const declaration = {
				name: "ui",
				kind: "ui",
				stableId: "ui:ui",
				declaredAllow: [operation],
				dependsOn: [],
				annotations: [],
			};
			expect(() =>
				mapBindleToAlchemy(
					{
						name: "app",
						resources: { ui: declaration },
						edges: [],
						requirements: {},
						entrypoint: () => entrypoint,
					},
					mappers,
					{ assessRequirements: () => ({ status: "supported" }) },
				),
			).toThrow(`does not support operation ${operation}`);
		}
	});

	it("refuses a declaration of an HTTP kind not attested by its source", () => {
		const { source, entrypoint } = application("web", 0);
		const declaration = {
			name: "web",
			kind: "api",
			stableId: "api:web",
			declaredAllow: [],
			dependsOn: [],
			annotations: [],
		};
		expect(() =>
			mapBindleToAlchemy(
				{
					name: "app",
					resources: { web: declaration },
					edges: [],
					requirements: {},
					entrypoint: () => entrypoint,
				},
				createRivetPrimitiveMappers(source),
				{ assessRequirements: () => ({ status: "supported" }) },
			),
		).toThrow("PRIMITIVE_UNSUPPORTED");
	});

	it("reports exactly the source kinds in every nonempty multi-pool combination", () => {
		for (let mask = 1; mask < 1 << kinds.length; mask++) {
			const entries = kinds.flatMap((kind, index) =>
				mask & (1 << index) ? [application(kind, index)] : [],
			);
			const mappers = createRivetMultiPoolPrimitiveMappers(entries, () => true);
			expect(Object.isFrozen(mappers)).toBe(true);
			expect(
				kinds.every((key) => Object.isFrozen(mappers[key].resourceTypes)),
			).toBe(true);
			const rows = describeAlchemyPrimitiveSupport(catalog, mappers);
			for (const [index, kind] of kinds.entries()) {
				expect(rows.find((row) => row.kind === kind)?.status).toBe(
					mask & (1 << index) ? "partial" : "unsupported",
				);
			}
			expect(rows.find((row) => row.kind === "topic")?.status).toBe(
				"unsupported",
			);
			expect(rows.find((row) => row.kind === "queue")?.status).toBe(
				"unsupported",
			);
		}
	});
});
