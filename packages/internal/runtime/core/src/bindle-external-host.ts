/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
import { types } from "node:util";
import {
	type BindleResourceGraph,
	compileBindleResourceGrants,
} from "./bindle-resource-grants.js";
import { synchronousResult } from "./synchronous-result.js";

export interface BindleExternalGrant {
	readonly resourceName: string;
	readonly allow: readonly never[];
}

function compileBindleExternalGrants(
	graph: BindleResourceGraph,
): readonly BindleExternalGrant[] {
	try {
		return compileBindleResourceGrants(
			graph,
			"external",
			(_operation): _operation is never => false,
			true,
		);
	} catch {
		throw new TypeError("bindle_external.invalid_binding");
	}
}

export interface BindleExternalClaim {
	readonly bindleName: string;
	readonly applicationName: string;
	readonly grant: BindleExternalGrant;
	readonly endpoints: Readonly<Record<string, string>>;
	readonly managedBy?: Readonly<{ provider: string; via: "marketplace" }>;
}
export type BindleExternalAccess =
	| {
			readonly status: "ok";
			readonly endpoints: Readonly<Record<string, string>>;
	  }
	| {
			readonly status: "denied";
			readonly reason: "unknown-resource" | "unavailable";
	  };

function invalid(): never {
	throw new TypeError("bindle_external.invalid_binding");
}
function record(value: unknown): object {
	if (
		typeof value !== "object" ||
		value === null ||
		types.isProxy(value) ||
		Array.isArray(value)
	)
		return invalid();
	const prototype = Object.getPrototypeOf(value);
	if (prototype !== Object.prototype && prototype !== null) return invalid();
	return value;
}
function own(value: unknown, key: string): unknown {
	const field = Object.getOwnPropertyDescriptor(record(value), key);
	if (!field?.enumerable || !Object.hasOwn(field, "value")) return invalid();
	return field.value;
}
function text(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length < 1 ||
		value.length > 200 ||
		value.trim() !== value ||
		/[\p{Cc}\uD800-\uDFFF]/u.test(value)
	)
		return invalid();
	return value;
}
function captureClaim(
	graph: BindleResourceGraph,
	grant: BindleExternalGrant,
): BindleExternalClaim {
	const resources = own(graph, "resources");
	const resource = own(resources, grant.resourceName);
	const annotations = own(resource, "annotations");
	if (
		types.isProxy(annotations) ||
		!Array.isArray(annotations) ||
		Object.getPrototypeOf(annotations) !== Array.prototype ||
		annotations.length !== 1 ||
		Reflect.ownKeys(annotations).length !== 2
	)
		return invalid();
	const annotationField = Object.getOwnPropertyDescriptor(annotations, "0");
	if (!annotationField?.enumerable || !Object.hasOwn(annotationField, "value"))
		return invalid();
	const annotation = annotationField.value;
	if (
		own(annotation, "provider") !== "hobo" ||
		own(annotation, "option") !== "dependency"
	)
		return invalid();
	const config = record(own(annotation, "config"));
	const fields = Reflect.ownKeys(config);
	if (
		fields.some(
			(key) =>
				typeof key !== "string" ||
				!["runtime", "kind", "endpoints", "managedBy"].includes(key),
		)
	)
		return invalid();
	if (own(config, "runtime") !== "none" || own(config, "kind") !== "external")
		return invalid();
	const input = record(own(config, "endpoints"));
	const names = Reflect.ownKeys(input);
	if (
		names.length < 1 ||
		names.length > 16 ||
		names.some((name) => typeof name !== "string")
	)
		return invalid();
	const endpoints: Record<string, string> = Object.create(null);
	for (const key of names.sort()) {
		if (typeof key !== "string") return invalid();
		const name = text(key);
		const value = own(input, name);
		if (
			typeof value !== "string" ||
			value.length > 2048 ||
			!value.startsWith("https://") ||
			/[\s\\?#\p{Cc}\uD800-\uDFFF]/u.test(value)
		)
			return invalid();
		let url: URL;
		try {
			url = new URL(value);
		} catch {
			return invalid();
		}
		if (
			url.protocol !== "https:" ||
			!url.hostname ||
			url.username ||
			url.password
		)
			return invalid();
		Object.defineProperty(endpoints, name, { value, enumerable: true });
	}
	let managedBy: BindleExternalClaim["managedBy"];
	if (Object.hasOwn(config, "managedBy")) {
		const owner = record(own(config, "managedBy"));
		if (
			Reflect.ownKeys(owner).length !== 2 ||
			own(owner, "via") !== "marketplace"
		)
			return invalid();
		managedBy = Object.freeze({
			provider: text(own(owner, "provider")),
			via: "marketplace",
		});
	}
	const claim = {
		bindleName: text(own(graph, "bindleName")),
		applicationName: text(own(graph, "applicationName")),
		grant,
		endpoints: Object.freeze(endpoints),
	};
	return managedBy === undefined
		? Object.freeze(claim)
		: Object.freeze({ ...claim, managedBy });
}

export function createBindleExternalScope(
	graph: BindleResourceGraph,
	options: Readonly<{ verify: (claim: BindleExternalClaim) => boolean }>,
) {
	const verify = own(options, "verify");
	if (typeof verify !== "function" || types.isProxy(verify)) return invalid();
	const grants = compileBindleExternalGrants(graph);
	const claims = Object.freeze(
		grants.map((grant) => captureClaim(graph, grant)),
	);
	let active = true;
	let quarantined = false;
	let checking = false;
	const access = Object.freeze({
		external(name: string): BindleExternalAccess {
			if (!active || quarantined || checking)
				return { status: "denied", reason: "unavailable" };
			if (typeof name !== "string" || name.length > 128)
				return { status: "denied", reason: "unknown-resource" };
			const claim = claims.find((entry) => entry.grant.resourceName === name);
			if (!claim) return { status: "denied", reason: "unknown-resource" };
			checking = true;
			try {
				const decision: unknown = synchronousResult(verify(claim));
				if (
					(typeof decision === "object" && decision !== null) ||
					typeof decision === "function"
				)
					quarantined = true;
				if (decision === true && active && !quarantined)
					return { status: "ok", endpoints: claim.endpoints };
			} catch {
			} finally {
				checking = false;
			}
			return { status: "denied", reason: "unavailable" };
		},
	});
	return Object.freeze({
		claims,
		access,
		available() {
			return active && !quarantined;
		},
		matchesDeclaration(name: string, annotations: unknown): boolean {
			if (
				!active ||
				quarantined ||
				typeof name !== "string" ||
				name.length > 128
			)
				return false;
			const claim = claims.find((entry) => entry.grant.resourceName === name);
			if (!claim) return false;
			try {
				const declaration = {
					kind: "external",
					name,
					declaredAllow: [],
					dependsOn: [],
					annotations,
				};
				const graph: BindleResourceGraph = {
					bindleName: claim.bindleName,
					applicationName: claim.applicationName,
					resources: { [name]: declaration },
					edges: [],
				};
				const candidate = captureClaim(graph, claim.grant);
				return (
					JSON.stringify(candidate.endpoints) ===
						JSON.stringify(claim.endpoints) &&
					JSON.stringify(candidate.managedBy) ===
						JSON.stringify(claim.managedBy)
				);
			} catch {
				return false;
			}
		},
		revoke() {
			active = false;
		},
	});
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
