import { acceptSynchronousTrue } from "@hobo/iac-alchemy-contracts/synchronous-result";
import { compareCodeUnits } from "./code-unit-order.js";
import { boundedFinancialReceipt } from "./financial-boundary.js";

export type BindingAction = "create" | "update" | "delete" | "noop";

export interface ObservedFinancialBinding {
	readonly ownerId: string;
	readonly bindingId: string;
	readonly action: BindingAction;
	readonly fingerprint: string;
}

export interface BindingFinancialSubject {
	readonly resourceId: string;
	readonly providerId: string;
	readonly providerAccountRef: string;
	readonly productId: string;
}

export type DeclaredBindingCoverage = ObservedFinancialBinding &
	(
		| { readonly coverage: "included" }
		| {
				readonly coverage: "separate";
				readonly subject: BindingFinancialSubject;
		  }
	);

export type BindingFinancialInventory =
	| {
			readonly status: "coverage-complete";
			readonly subjects: readonly BindingFinancialSubject[];
			readonly coverage: readonly DeclaredBindingCoverage[];
	  }
	| {
			readonly status: "coverage-unverified";
			readonly reason: "denied" | "invalid-result" | "unavailable";
	  }
	| {
			readonly status: "coverage-incomplete";
			readonly reason:
				| "invalid-inventory"
				| "duplicate-observation"
				| "duplicate-coverage"
				| "missing-coverage"
				| "unexpected-coverage"
				| "binding-mismatch"
				| "inventory-limit"
				| "subject-collision";
	  };

const incomplete = (
	reason: Extract<
		BindingFinancialInventory,
		{ status: "coverage-incomplete" }
	>["reason"],
): BindingFinancialInventory =>
	Object.freeze({ status: "coverage-incomplete", reason });
/* oxlint-disable anti-slop/no-runtime-typeof */
const validName = (value: string) =>
	typeof value === "string" &&
	value.length > 0 &&
	value.length <= 200 &&
	value.trim() === value &&
	!/[\p{Cc}]/u.test(value);
const validBinding = (value: ObservedFinancialBinding) =>
	value !== null &&
	typeof value === "object" &&
	validName(value.ownerId) &&
	validName(value.bindingId) &&
	["create", "update", "delete", "noop"].includes(value.action) &&
	/^sha256:[0-9a-f]{64}$/u.test(value.fingerprint);
const key = (value: ObservedFinancialBinding) =>
	JSON.stringify([value.ownerId, value.bindingId]);
const exactKeys = (
	value: ObservedFinancialBinding | BindingFinancialSubject,
	keys: readonly string[],
) =>
	!Array.isArray(value) &&
	Object.keys(value).length === keys.length &&
	keys.every((field) => Object.hasOwn(value, field));

export function assessBindingFinancialInventory(
	resourceIds: readonly string[],
	observations: readonly ObservedFinancialBinding[],
	declarations: readonly DeclaredBindingCoverage[],
	verify: (coverage: DeclaredBindingCoverage) => boolean,
): BindingFinancialInventory {
	if (
		!boundedFinancialReceipt(resourceIds) ||
		!boundedFinancialReceipt(observations) ||
		!boundedFinancialReceipt(declarations)
	)
		return incomplete("invalid-inventory");
	let owners: readonly string[];
	let observed: readonly ObservedFinancialBinding[];
	let declared: readonly DeclaredBindingCoverage[];
	try {
		owners = structuredClone(resourceIds);
		observed = structuredClone(observations);
		declared = structuredClone(declarations);
	} catch {
		return incomplete("invalid-inventory");
	}
	if (
		!Array.isArray(owners) ||
		owners.length === 0 ||
		owners.length > 256 ||
		!Array.isArray(observed) ||
		observed.length > 256 ||
		!Array.isArray(declared) ||
		declared.length > 256 ||
		!Array.from(owners).every(validName) ||
		new Set(owners).size !== owners.length ||
		typeof verify !== "function"
	)
		return incomplete("invalid-inventory");
	const ownerSet = new Set(owners);
	const observedById = new Map<string, ObservedFinancialBinding>();
	for (const entry of observed) {
		if (
			!validBinding(entry) ||
			!ownerSet.has(entry.ownerId) ||
			!exactKeys(entry, ["ownerId", "bindingId", "action", "fingerprint"])
		)
			return incomplete("invalid-inventory");
		const id = key(entry);
		if (observedById.has(id)) return incomplete("duplicate-observation");
		observedById.set(id, entry);
	}
	const declaredById = new Map<string, DeclaredBindingCoverage>();
	const subjects: BindingFinancialSubject[] = [];
	const subjectIds = new Set(owners);
	for (const entry of declared) {
		if (!validBinding(entry) || !ownerSet.has(entry.ownerId))
			return incomplete("invalid-inventory");
		const id = key(entry);
		if (declaredById.has(id)) return incomplete("duplicate-coverage");
		if (entry.coverage === "separate") {
			const value = entry.subject;
			if (
				!exactKeys(entry, [
					"ownerId",
					"bindingId",
					"action",
					"fingerprint",
					"coverage",
					"subject",
				]) ||
				!value ||
				typeof value !== "object" ||
				!exactKeys(value, [
					"resourceId",
					"providerId",
					"providerAccountRef",
					"productId",
				]) ||
				!validName(value.resourceId) ||
				!validName(value.providerId) ||
				!validName(value.providerAccountRef) ||
				!validName(value.productId)
			)
				return incomplete("invalid-inventory");
			if (subjectIds.has(value.resourceId))
				return incomplete("subject-collision");
			if (subjectIds.size >= 256) return incomplete("inventory-limit");
			subjectIds.add(value.resourceId);
			subjects.push(Object.freeze({ ...value }));
		} else if (
			entry.coverage !== "included" ||
			!exactKeys(entry, [
				"ownerId",
				"bindingId",
				"action",
				"fingerprint",
				"coverage",
			])
		)
			return incomplete("invalid-inventory");
		declaredById.set(id, entry);
	}
	for (const [id, entry] of observedById) {
		const coverage = declaredById.get(id);
		if (!coverage) return incomplete("missing-coverage");
		if (
			coverage.action !== entry.action ||
			coverage.fingerprint !== entry.fingerprint
		)
			return incomplete("binding-mismatch");
	}
	if (observedById.size !== declaredById.size)
		return incomplete("unexpected-coverage");
	const coverage: DeclaredBindingCoverage[] = [];
	const entries = [...declaredById.values()].sort(
		(a, b) =>
			compareCodeUnits(a.ownerId, b.ownerId) ||
			compareCodeUnits(a.bindingId, b.bindingId),
	);
	for (const entry of entries) {
		const claim = Object.freeze(
			entry.coverage === "separate"
				? { ...entry, subject: Object.freeze({ ...entry.subject }) }
				: { ...entry },
		);
		try {
			const result = verify(claim);
			if (!acceptSynchronousTrue(result))
				return Object.freeze({
					status: "coverage-unverified",
					reason: result === false ? "denied" : "invalid-result",
				});
		} catch {
			return Object.freeze({
				status: "coverage-unverified",
				reason: "unavailable",
			});
		}
		coverage.push(claim);
	}
	subjects.sort((a, b) => compareCodeUnits(a.resourceId, b.resourceId));
	return Object.freeze({
		status: "coverage-complete",
		subjects: Object.freeze(subjects),
		coverage: Object.freeze(coverage),
	});
}
/* oxlint-enable anti-slop/no-runtime-typeof */
