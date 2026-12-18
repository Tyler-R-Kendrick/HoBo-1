import {
	allowDecision,
	denyDecision,
	type PolicyDecision,
	type PolicyRequest,
} from "@hobo/core";
import {
	allowed,
	conjunction,
	type Decision,
	denied,
	isAllowed,
	requireThat,
	undetermined,
} from "@hobo/core/decision";
import { parseIsolationClass } from "@hobo/fleet-network";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "@hobo/fleet-network/json";

const REGO_LITE_ENGINE_ID = "hobo.policy.opa-rego/v1" as const;

export interface RegoLiteWhen {
	readonly sameTenant?: boolean;
	readonly sameEnv?: boolean;
	readonly subjectTagsAny?: readonly string[];
	readonly subjectTagsAll?: readonly string[];
	readonly resourceKinds?: readonly string[];
	readonly resourceShared?: boolean;
	readonly actions?: readonly string[];
}

const REGO_LITE_WHEN_KEYS: ReadonlySet<string> = new Set<keyof RegoLiteWhen>([
	"sameTenant",
	"sameEnv",
	"subjectTagsAny",
	"subjectTagsAll",
	"resourceKinds",
	"resourceShared",
	"actions",
]);

function stringList(value: JsonValue, path: string): readonly string[] {
	if (!Array.isArray(value) || value.length === 0) {
		throw new TypeError(`${path} must be a non-empty array of strings`);
	}
	return value.map((entry, index) => {
		if (!isJsonString(entry)) {
			throw new TypeError(`${path}[${index}] must be a string`);
		}
		return entry;
	});
}

function booleanFlag(value: JsonValue, path: string): boolean {
	if (value !== true && value !== false) {
		throw new TypeError(`${path} must be a boolean`);
	}
	return value;
}

function optionalField<T>(
	source: JsonObject,
	key: string,
	path: string,
	parse: (value: JsonValue, path: string) => T,
): T | undefined {
	const value = source[key];
	return value === undefined ? undefined : parse(value, `${path}.${key}`);
}

function parseRegoLiteWhen(value: JsonValue, path: string): RegoLiteWhen {
	if (value === null || !isJsonObject(value)) {
		throw new TypeError(`${path} must be an object`);
	}
	for (const key of Object.keys(value)) {
		if (!REGO_LITE_WHEN_KEYS.has(key)) {
			throw new TypeError(`${path}.${key} is not a rego-lite predicate`);
		}
	}
	const sameTenant = optionalField(value, "sameTenant", path, booleanFlag);
	const sameEnv = optionalField(value, "sameEnv", path, booleanFlag);
	const subjectTagsAny = optionalField(
		value,
		"subjectTagsAny",
		path,
		stringList,
	);
	const subjectTagsAll = optionalField(
		value,
		"subjectTagsAll",
		path,
		stringList,
	);
	const resourceKinds = optionalField(value, "resourceKinds", path, stringList);
	const resourceShared = optionalField(
		value,
		"resourceShared",
		path,
		booleanFlag,
	);
	const actions = optionalField(value, "actions", path, stringList);
	return {
		...(sameTenant === undefined ? undefined : { sameTenant }),
		...(sameEnv === undefined ? undefined : { sameEnv }),
		...(subjectTagsAny === undefined ? undefined : { subjectTagsAny }),
		...(subjectTagsAll === undefined ? undefined : { subjectTagsAll }),
		...(resourceKinds === undefined ? undefined : { resourceKinds }),
		...(resourceShared === undefined ? undefined : { resourceShared }),
		...(actions === undefined ? undefined : { actions }),
	};
}

export interface RegoLiteRule {
	readonly effect: "allow" | "deny";
	readonly actions?: readonly string[];
	readonly when?: RegoLiteWhen;
	readonly reason?: string;
}

export interface RegoLiteDocument {
	readonly default?: "allow" | "deny";
	readonly rules: readonly RegoLiteRule[];
}

export function parseRegoLiteDocument(raw: JsonValue): RegoLiteDocument {
	if (raw === null || !isJsonObject(raw)) {
		throw new TypeError("rego-lite document must be an object");
	}
	if (!Array.isArray(raw.rules)) {
		throw new TypeError("rego-lite.rules must be an array");
	}
	if (
		raw.default !== undefined &&
		raw.default !== "allow" &&
		raw.default !== "deny"
	) {
		throw new TypeError("rego-lite.default must be allow|deny");
	}
	const rules: RegoLiteRule[] = raw.rules.map((rule, i) => {
		const path = `rego-lite.rules[${i}]`;
		if (rule === null || !isJsonObject(rule)) {
			throw new TypeError(`${path} must be an object`);
		}
		if (rule.effect !== "allow" && rule.effect !== "deny") {
			throw new TypeError(`${path}.effect must be allow|deny`);
		}
		const actions = optionalField(rule, "actions", path, stringList);
		const when = optionalField(rule, "when", path, parseRegoLiteWhen);
		return {
			effect: rule.effect,
			...(actions === undefined ? undefined : { actions }),
			...(when === undefined ? undefined : { when }),
			...(isJsonString(rule.reason) ? { reason: rule.reason } : undefined),
		};
	});
	return {
		rules,
		...(raw.default === undefined ? undefined : { default: raw.default }),
	};
}

function sharesAnyTag(
	wanted: readonly string[],
	present: readonly string[],
): boolean {
	const tags = new Set(present);
	return wanted.filter((tag) => tags.has(tag)).length > 0;
}

function actionDecision(
	actions: readonly string[] | undefined,
	action: string,
): Decision {
	if (actions === undefined) return allowed();
	return requireThat(
		actions.includes("*") || actions.includes(action),
		`action ${action} is not listed`,
	);
}

function sameEnvDecision(expected: boolean, request: PolicyRequest): Decision {
	const subjectEnv = parseIsolationClass(request.subject.tags);
	const resourceEnv = parseIsolationClass(request.resource.tags ?? []);
	if (subjectEnv === null || resourceEnv === null) {
		return undetermined("environment of subject or resource is unknown");
	}
	return requireThat(
		(subjectEnv === resourceEnv) === expected,
		expected ? "environments differ" : "environments match",
	);
}

function whenDecision(
	when: RegoLiteWhen | undefined,
	request: PolicyRequest,
): Decision {
	if (!when) return allowed();
	const sameTenant = request.subject.tenantId === request.resource.tenantId;
	const shared =
		request.resource.tags?.includes("shared:true") === true ||
		request.resource.attributes?.shared === "true";
	const predicates: Decision[] = [];
	if (when.sameTenant !== undefined) {
		predicates.push(
			requireThat(
				sameTenant === when.sameTenant,
				when.sameTenant ? "tenants differ" : "tenants match",
			),
		);
	}
	if (when.sameEnv !== undefined) {
		predicates.push(sameEnvDecision(when.sameEnv, request));
	}
	if (when.resourceShared !== undefined) {
		predicates.push(
			requireThat(
				shared === when.resourceShared,
				when.resourceShared ? "resource is not shared" : "resource is shared",
			),
		);
	}
	if (when.resourceKinds !== undefined) {
		predicates.push(
			requireThat(
				when.resourceKinds.includes(request.resource.kind),
				`resource kind ${request.resource.kind} is not listed`,
			),
		);
	}
	if (when.subjectTagsAny !== undefined) {
		predicates.push(
			requireThat(
				sharesAnyTag(when.subjectTagsAny, request.subject.tags),
				"subject has none of the listed tags",
			),
		);
	}
	for (const tag of when.subjectTagsAll ?? []) {
		predicates.push(
			requireThat(
				request.subject.tags.includes(tag),
				`subject lacks tag ${tag}`,
			),
		);
	}
	return conjunction(predicates, allowed());
}

function ruleMatch(rule: RegoLiteRule, request: PolicyRequest): Decision {
	return conjunction(
		[
			actionDecision(rule.actions ?? rule.when?.actions, request.action),
			whenDecision(rule.when, request),
		],
		allowed(),
	);
}

function ruleReason(rule: RegoLiteRule): string {
	return rule.reason ?? `rego-lite rule ${rule.effect}`;
}

function denyRuleDecision(
	rule: RegoLiteRule,
	request: PolicyRequest,
): Decision {
	const match = ruleMatch(rule, request);
	if (match.verdict === "allow") return denied(ruleReason(rule));
	if (match.verdict === "unknown") {
		return undetermined(`${ruleReason(rule)}: ${match.reasons.join("; ")}`);
	}
	return allowed();
}

function permitDecision(
	doc: RegoLiteDocument,
	request: PolicyRequest,
): Decision {
	const permitting = doc.rules
		.filter((rule) => rule.effect === "allow")
		.filter((rule) => isAllowed(ruleMatch(rule, request)))
		.map(ruleReason);
	if (permitting.length > 0) return allowed(...permitting);
	return (doc.default ?? "deny") === "allow"
		? allowed("rego-lite default allow")
		: denied("rego-lite default deny");
}

export function decideRegoLite(
	doc: RegoLiteDocument,
	request: PolicyRequest,
): Decision {
	return conjunction(
		[
			...doc.rules
				.filter((rule) => rule.effect === "deny")
				.map((rule) => denyRuleDecision(rule, request)),
			permitDecision(doc, request),
		],
		denied("rego-lite default deny"),
	);
}

export function evaluateRegoLite(
	doc: RegoLiteDocument,
	request: PolicyRequest,
	engineId: string = REGO_LITE_ENGINE_ID,
): PolicyDecision {
	const decision = decideRegoLite(doc, request);
	return isAllowed(decision)
		? allowDecision(engineId, request, decision.reasons)
		: denyDecision(engineId, request, decision.reasons);
}

export const HOBO_DEFAULT_POLICY_DOCUMENT: RegoLiteDocument = {
	default: "deny",
	rules: [
		{
			effect: "allow",
			actions: ["*"],
			when: { subjectTagsAny: ["role:admin"], sameEnv: true },
			reason: "admin role same-env",
		},
		{
			effect: "allow",
			when: { sameTenant: true, sameEnv: true },
			reason: "same-tenant same-env",
		},
		{
			effect: "allow",
			when: { resourceShared: true, sameEnv: true },
			reason: "shared-resource same-env",
		},
	],
};

export const ENV_NETWORK_ISOLATION_REGO_DOCUMENT: RegoLiteDocument = {
	default: "deny",
	rules: [
		{
			effect: "allow",
			when: { sameTenant: true, sameEnv: true },
			reason: "env-isolation: same-tenant same-env",
		},
	],
};
