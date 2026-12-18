import type { JsonObject } from "@hobo/core/json";
import { describe, expect, it } from "vitest";

type OptionFactory = (options?: JsonObject) => {
	providerId: string;
	port: string;
	optionName: string;
	negotiation: string;
	options: JsonObject;
};
export function describeOptions(
	provider: string,
	target: string,
	factories: readonly (readonly [string, OptionFactory])[],
) {
	describe(`${provider} option blocks`, () => {
		it("ships at least one option factory", () => {
			expect(factories.length).toBeGreaterThan(0);
		});

		it.each(factories)("%s stamps the provider target", (_name, factory) => {
			expect(factory().providerId).toBe(target);
		});

		it.each(factories)("%s negotiates as a preference", (_name, factory) => {
			expect(factory().negotiation).toBe("prefer");
		});

		it.each(factories)("%s names a port and an option", (_name, factory) => {
			const block = factory();
			expect(block.port.length).toBeGreaterThan(0);
			expect(block.optionName.length).toBeGreaterThan(0);
		});

		it.each(factories)(
			"%s supplies defaults with no arguments",
			(_n, factory) => {
				expect(Object.keys(factory().options).length).toBeGreaterThan(0);
			},
		);

		it.each(factories)(
			"%s lets the caller override a default",
			(_n, factory) => {
				const [key] = Object.keys(factory().options);
				expect(
					factory({ [String(key)]: "overridden" }).options[String(key)],
				).toBe("overridden");
			},
		);

		it.each(factories)("%s passes an unknown key through", (_n, factory) => {
			expect(factory({ somethingNew: 7 }).options.somethingNew).toBe(7);
		});

		it.each(factories)(
			"%s does not share option state between calls",
			(_n, f) => {
				const first = f({ leaked: true });
				const second = f();
				expect(second.options.leaked).toBeUndefined();
				expect(first.options.leaked).toBe(true);
			},
		);

		it("gives each factory a distinct option name", () => {
			const names = factories.map(([, f]) => f().optionName);
			expect(new Set(names).size).toBe(names.length);
		});

		it("names the provider target after the provider", () => {
			expect(target).toBe(provider);
		});
	});
}
type Supported = {
	regions: readonly string[];
	capabilities: readonly string[];
};
type Registration = {
	runtimeId: string;
	providerId: string;
	schemaVersion: string;
	generatorConnectorId: string;
	status: string;
	priority: number;
	resolverCatalogHash: string;
	conformanceHash: string;
	requiredPermissions: readonly string[];
	conformanceRef: string;
} & ({ supportedCatalog: Supported } | { supportedKind: Supported });
type Row = {
	port: string;
	resourceClass: string;
	providerService: string;
	features: readonly string[];
};
export function describeDeclarations<Port extends string>({
	provider,
	runtimeId,
	connectorId,
	registrationFor,
	pins,
	ports,
	classesByPort,
	equivalenceForPort,
}: {
	provider: string;
	runtimeId: string;
	connectorId: string;
	registrationFor: (options?: {
		status?: "disabled";
		priority?: number;
	}) => Registration;
	pins: () => readonly { slot: string; resolverId: string }[];
	ports: readonly Port[];
	classesByPort: Readonly<Record<Port, Row>>;
	equivalenceForPort: (port: Port) => Row | undefined;
}) {
	describe(`the ${provider} Yard runtime registration`, () => {
		it("registers under the exact documented runtime id", () => {
			expect(registrationFor().runtimeId).toBe(runtimeId);
		});

		it("declares the provider it belongs to", () => {
			expect(registrationFor().providerId).toBe(provider);
		});

		it("carries the schema version the reader dispatches on", () => {
			expect(registrationFor().schemaVersion).toBe("hobo.yard-runtime/v1");
		});

		it("names the connector Broker policy is written against", () => {
			expect(registrationFor().generatorConnectorId).toBe(connectorId);
		});

		it("defaults to approved with a stated priority", () => {
			const registration = registrationFor();
			expect(registration.status).toBe("approved");
			expect(registration.priority).toBe(100);
		});

		it("honours a caller-supplied status", () => {
			expect(registrationFor({ status: "disabled" }).status).toBe("disabled");
		});

		it("honours a caller-supplied priority", () => {
			expect(registrationFor({ priority: 5 }).priority).toBe(5);
		});

		it("treats an empty options object as no options", () => {
			expect(registrationFor({}).status).toBe("approved");
		});

		it("freezes the registration", () => {
			expect(Object.isFrozen(registrationFor())).toBe(true);
		});

		it("pins its catalog and conformance hashes by algorithm", () => {
			const registration = registrationFor();
			expect(registration.resolverCatalogHash).toMatch(/^sha256:/u);
			expect(registration.conformanceHash).toMatch(/^sha256:/u);
		});

		it("declares a non-empty supported catalog", () => {
			const runtime = registrationFor();
			const catalog =
				"supportedKind" in runtime
					? runtime.supportedKind
					: runtime.supportedCatalog;
			expect(catalog.regions.length).toBeGreaterThan(0);
			expect(catalog.capabilities.length).toBeGreaterThan(0);
		});

		it("states the permissions generation needs", () => {
			expect(registrationFor().requiredPermissions.length).toBeGreaterThan(0);
		});

		it("points at a conformance suite rather than asserting conformance", () => {
			expect(registrationFor().conformanceRef).toContain("conformance");
		});
	});

	describe(`the ${provider} default resolver pins`, () => {
		it("pins at least one slot", () => {
			expect(pins().length).toBeGreaterThan(0);
		});

		it("pins each slot exactly once", () => {
			const slots = pins().map((pin) => pin.slot);
			expect(new Set(slots).size).toBe(slots.length);
		});

		it("names a resolver for every slot it pins", () => {
			for (const pin of pins()) {
				expect(pin.resolverId.length).toBeGreaterThan(0);
			}
		});

		it("freezes the pin list and every pin in it", () => {
			const list = pins();
			expect(Object.isFrozen(list)).toBe(true);
			for (const pin of list) expect(Object.isFrozen(pin)).toBe(true);
		});
	});

	describe(`the ${provider} equivalence table`, () => {
		const rows = Object.entries<Row>(classesByPort);

		it("declares at least one equivalence class", () => {
			expect(rows.length).toBeGreaterThan(0);
		});

		it("lists exactly the ports it has rows for", () => {
			expect([...ports].sort()).toEqual(rows.map(([port]) => port).sort());
		});

		it.each(rows)("the %s row names a port and a resource class", (_p, row) => {
			expect(row.port.length).toBeGreaterThan(0);
			expect(row.resourceClass.length).toBeGreaterThan(0);
		});

		it.each(rows)("the %s row names the product it maps to", (_p, row) => {
			expect(row.providerService.length).toBeGreaterThan(0);
		});

		it.each(rows)("the %s row lists the features it claims", (_p, row) => {
			expect(row.features.length).toBeGreaterThan(0);
		});

		it.each(rows)("the %s resource class is namespaced", (_p, row) => {
			expect(row.resourceClass).toContain(":");
		});

		it.each(ports)("looks the %s row up by port", (port) => {
			expect(equivalenceForPort(port)).toBe(classesByPort[port]);
		});

		it("gives each row a distinct resource class", () => {
			const classes = rows.map(([, row]) => row.resourceClass);
			expect(new Set(classes).size).toBe(classes.length);
		});

		it("freezes the table", () => {
			expect(Object.isFrozen(classesByPort)).toBe(true);
			expect(Object.isFrozen(ports)).toBe(true);
		});
	});
}
