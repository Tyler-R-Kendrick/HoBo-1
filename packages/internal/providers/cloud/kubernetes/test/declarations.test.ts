import { describe, expect, it } from "vitest";
import { describeDeclarations } from "../../../../testing/conformance/test/cloud-declarations.js";

import {
	EQUIVALENCE_CLASSES,
	equivalenceForPort,
	INITIAL_CAPABILITY_PORTS,
} from "../src/equivalence.js";
import { kubernetes, PROVIDER_TARGET } from "../src/options.js";
import {
	KUBERNETES_YARD_GENERATOR_CONNECTOR_ID,
	KUBERNETES_YARD_RUNTIME_ID,
	kubernetesDefaultResolverPins,
	kubernetesYardRuntimeRegistration,
} from "../src/yard-defaults.js";

describe("kubernetes option blocks", () => {
	const placement = {
		namespace: "apps",
		name: "checkout",
		image: "registry.example.com/checkout:1.2.3",
	};

	it("stamps the provider target on both blocks", () => {
		expect(kubernetes.with.deployment().providerId).toBe(PROVIDER_TARGET);
		expect(kubernetes.with.workload(placement).providerId).toBe(
			PROVIDER_TARGET,
		);
	});

	it("names the provider target after the provider", () => {
		expect(PROVIDER_TARGET).toBe("kubernetes");
	});

	it("puts both blocks on the compute port under distinct names", () => {
		expect(kubernetes.with.deployment().port).toBe("compute");
		expect(kubernetes.with.workload(placement).port).toBe("compute");
		expect(kubernetes.with.deployment().optionName).not.toBe(
			kubernetes.with.workload(placement).optionName,
		);
	});

	it("keeps a plain deployment an inert preference", () => {
		const block = kubernetes.with.deployment();
		expect(block.negotiation).toBe("prefer");
		expect(block.options.simulation).toBe(true);
	});

	it("lets a caller turn simulation off", () => {
		expect(
			kubernetes.with.deployment({ simulation: false }).options.simulation,
		).toBe(false);
	});

	it("passes an unknown deployment key through to the resolver", () => {
		expect(
			kubernetes.with.deployment({ somethingNew: 7 }).options.somethingNew,
		).toBe(7);
	});

	it("does not share deployment option state between calls", () => {
		kubernetes.with.deployment({ leaked: true });
		expect(kubernetes.with.deployment().options.leaked).toBeUndefined();
	});

	it("makes a real workload a requirement, not a preference", () => {
		expect(kubernetes.with.workload(placement).negotiation).toBe("require");
	});

	it("parses the placement rather than carrying it unchecked", () => {
		const parsed = kubernetes.with.workload(placement).placement;
		expect(parsed.workloadName).toBe("checkout");
		expect(parsed.imageRef).toBe("registry.example.com/checkout:1.2.3");
	});

	it("refuses a name that is not an RFC 1123 label", () => {
		expect(() =>
			kubernetes.with.workload({ ...placement, name: "Check_Out" }),
		).toThrow(/RFC 1123/u);
	});

	it("refuses a placement that is not an object at all", () => {
		expect(() => kubernetes.with.workload(undefined as never)).toThrow(
			/placement must be an object/u,
		);
	});

	it("keeps the caller keys on the workload block alongside the placement", () => {
		expect(kubernetes.with.workload(placement).options.namespace).toBe("apps");
	});

	it("fills the resource requests the caller did not state", () => {
		const parsed = kubernetes.with.workload(placement).placement;
		expect(parsed.requests.cpuMillicores).toBeGreaterThan(0);
		expect(parsed.limits.memoryBytes).toBeGreaterThan(0);
		expect(parsed.replicas).toBeGreaterThan(0);
	});
});

describeDeclarations({
	provider: "kubernetes",
	runtimeId: KUBERNETES_YARD_RUNTIME_ID,
	connectorId: KUBERNETES_YARD_GENERATOR_CONNECTOR_ID,
	registrationFor: kubernetesYardRuntimeRegistration,
	pins: kubernetesDefaultResolverPins,
	ports: INITIAL_CAPABILITY_PORTS,
	classesByPort: EQUIVALENCE_CLASSES,
	equivalenceForPort,
});
