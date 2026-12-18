import { type CapabilitySlot, capability } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { describeDefaultYard } from "../../../../testing/conformance/test/default-yard.js";

import {
	DEFAULT_REGIONS,
	KUBERNETES_DEFAULT_BINDINGS,
	kubernetesYardSpec,
} from "../src/index.js";

/**
 * Every published capability profile, derived from `@hobo/core`'s catalog
 * rather than restated here.
 *
 * This used to be a hand-written list, and it drifted the moment a factory was
 * pointed at a more specific profile — the test failed for the list's reason,
 * not the catalog's. Deriving it means a profile the core vocabulary adds is
 * automatically legal, and a profile it does not define still fails.
 */
const REAL_PROFILES: readonly string[] = Object.values(capability).flatMap(
	(family) => Object.values(family),
);

/** Entries declared for one slot, or an empty list when the slot is absent. */
function slotEntries(slot: CapabilitySlot) {
	return KUBERNETES_DEFAULT_BINDINGS[slot] ?? [];
}

describe("the Kubernetes Yard is an allocatable catalog", () => {
	it.each([
		["web", "web.hosted/v1", "kubernetes.deployment/v1"],
		["api", "api.http/v1", "kubernetes.service/v1"],
		["service", "service.batch/v1", "kubernetes.job/v1"],
		["bucket", "bucket.filesystem/v1", "kubernetes.persistent-volume-claim/v1"],
		["secretRef", "secret-ref.runtime-projection/v1", "kubernetes.secret/v1"],
	] as const)(
		"declares %s from the landed factories",
		(slot, profile, productId) => {
			const entries = slotEntries(slot);
			expect(entries.map((entry) => entry.profile)).toContain(profile);
			expect(entries.map((entry) => entry.productId)).toContain(productId);
		},
	);

	it("holds a non-empty list per slot", () => {
		for (const entries of Object.values(KUBERNETES_DEFAULT_BINDINGS)) {
			expect(Array.isArray(entries)).toBe(true);
			expect(entries.length).toBeGreaterThan(0);
		}
	});

	/**
	 * The load-bearing honesty test. Kubernetes provides no database, cache,
	 * queue or topic — those arrive through operators, which are third-party
	 * software this package cannot see, let alone install. A row for one would
	 * be a claim about somebody else's software.
	 */
	it("leaves the slots that need an operator empty", () => {
		for (const slot of ["data", "kv", "queue", "topic"] as const) {
			expect(slotEntries(slot)).toEqual([]);
		}
	});

	/**
	 * A cluster offers several distinct controllers for the same capability and
	 * a workload picks between them for reasons only it knows — stable identity
	 * for a StatefulSet, one-pod-per-node for a DaemonSet. Every one of them is
	 * a row.
	 */
	it("declares every built-in controller that satisfies a capability", () => {
		expect(slotEntries("web").map((entry) => entry.productId)).toEqual(
			expect.arrayContaining([
				"kubernetes.deployment/v1",
				"kubernetes.statefulset/v1",
			]),
		);
		expect(slotEntries("service").map((entry) => entry.productId)).toEqual(
			expect.arrayContaining([
				"kubernetes.deployment/v1",
				"kubernetes.statefulset/v1",
				"kubernetes.daemonset/v1",
				"kubernetes.job/v1",
				"kubernetes.cronjob/v1",
			]),
		);
	});

	it("declares both ways a cluster can front an HTTP capability", () => {
		expect(slotEntries("api").map((entry) => entry.productId)).toEqual(
			expect.arrayContaining([
				"kubernetes.service/v1",
				"kubernetes.ingress/v1",
			]),
		);
	});
});

describe("kubernetesYardSpec emits raw, canonical rows", () => {
	/**
	 * `deployment()` and `deploymentWorker()` emit the same productId under
	 * different profiles. Rows key on `(profile, productId, connectivityId)`,
	 * so both survive — a dedup on productId alone would silently drop one.
	 */
	it("keeps one product reached through two profiles as two rows", () => {
		const rows = kubernetesYardSpec().bindings.filter(
			(row) => row.productId === "kubernetes.deployment/v1",
		);
		expect(rows.map((row) => row.profile).sort()).toEqual([
			"service.worker/v1",
			"web.hosted/v1",
		]);
	});
});

describeDefaultYard(
	"kubernetes",
	KUBERNETES_DEFAULT_BINDINGS,
	REAL_PROFILES,
	DEFAULT_REGIONS,
	kubernetesYardSpec,
);
