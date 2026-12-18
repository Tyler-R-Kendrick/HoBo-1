import type { JsonObject } from "@bufbuild/protobuf";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import { githubCiProviders as oracleProviders } from "../../../providers/ci/runner-catalog/src/provider-contracts.js";
import fixture from "../data-models/fixtures/valid/desired-policy.json" with {
	type: "json",
};
import { defineCiPolicy, parseCiPolicy } from "../src/policy.js";

const forms = [
	"github",
	"local",
	"blacksmith",
	"depot",
	"warpbuild",
	"hobo-box-worker",
	"azure-devops",
	"dagger",
	"cloudflare",
	"kubernetes",
	"scaleSet",
	"engine",
	"vercel",
	"vercel-local",
	"vercel-remote",
] as const;
type Form = (typeof forms)[number];
function provider(form: Form, enabled: boolean, width: number): JsonObject {
	const kind = form.startsWith("vercel")
		? "vercel"
		: form === "scaleSet" || form === "engine"
			? "kubernetes"
			: form;
	const provider: JsonObject = {
		id: "runner",
		kind,
		enabled,
		connectionRef: "owned-connection",
		runsOn: form === "local" ? "hobo-local-host" : "ubuntu-24.04",
	};
	if (kind === "vercel")
		provider.location = form === "vercel" ? "vercel" : form.slice(7);
	if (form === "scaleSet")
		provider.scaleSet = {
			name: "arc",
			namespace: "runners",
			minRunners: width,
			maxRunners: width,
		};
	if (form === "engine") provider.engine = { name: "build-engine" };
	return provider;
}
function frozen<T>(value: T): boolean {
	return (
		!(value instanceof Object) ||
		(Object.isFrozen(value) && Object.values(value).every(frozen))
	);
}
const conformanceLaw = "authored CI policy";
const validHistory = fc.record({
	form: fc.constantFrom(...forms),
	enabled: fc.boolean(),
	width: fc.integer({ min: 1, max: 1000 }),
	objective: fc.constantFrom("min-cost", "maximize-credits"),
	local: fc.boolean(),
	cap: fc.constantFrom(0, 1, 1234, Number.MAX_SAFE_INTEGER),
});
function checkDoc(json: string) {
	try {
		const parsed = parseCiPolicy(json, oracleProviders);
		const first = parsed.providers[0];
		if (!first) return "missing provider";
		return {
			account: parsed.accountId,
			tenant: parsed.tenantId,
			budget: parsed.budget.limitMicros,
			objective: parsed.routing.strategy,
			kind: first.kind,
			enabled: first.enabled,
			location: first.location || null,
			capacity: first.capacity.case ?? null,
			width:
				first.capacity.case === "scaleSet"
					? first.capacity.value.maxRunners
					: null,
			threshold: parsed.thresholds[0]?.fraction ?? null,
			frozen: frozen(parsed),
		};
	} catch (e) {
		return e instanceof Error && !(e instanceof TypeError)
			? "refused"
			: "unexpected failure";
	}
}
oracleProperty({
	id: "ci-authored-provider-forms",
	owns: ["src/policy.ts#parseCiPolicy", "src/policy.ts#freezeBudgetPolicy"],
	law: {
		statement:
			"All declared provider forms preserve their binding, selected objective, account limit and capacity under the public parser. Parsed policy and all nested author-owned controls are immutable.",
		authority:
			"packages/internal/ci/data-models/ci.cue, #DesiredCiPolicy and #CiPolicyProvider; packages/internal/ci/README.md, authored CI policy",
		limits:
			"This checks declared operator intent. Credentials and runtime provider execution remain subject to hosted admission.",
	},
	histories: {
		arbitrary: validHistory,
		fixedSeeds: [21881],
		runs: 60,
		bases: 1,
		states: ["boundary capacity", "single runner"],
		constructed: [
			{
				name: "one runner and no shared constraints",
				enters: ["single runner"],
				build: (h) => ({ ...h, form: "scaleSet", width: 1, local: false }),
			},
			{
				name: "full Kubernetes pool with compound constraints",
				enters: ["boundary capacity"],
				build: (h) => ({ ...h, form: "scaleSet", width: 1000, local: false }),
			},
		],
	},
	model(h) {
		return {
			account: "acme",
			tenant: "acme",
			budget: h.cap,
			objective: h.objective,
			kind: h.form.startsWith("vercel")
				? "vercel"
				: ["engine", "scaleSet"].includes(h.form)
					? "kubernetes"
					: h.form,
			enabled: h.enabled,
			location:
				h.form === "vercel"
					? "vercel"
					: h.form === "vercel-local"
						? "local"
						: h.form === "vercel-remote"
							? "remote"
							: null,
			capacity: h.form === "scaleSet" || h.form === "engine" ? h.form : null,
			width: h.form === "scaleSet" ? h.width : null,
			threshold: h.local ? null : 1,
			frozen: true,
		};
	},
	driver(h, observe) {
		const shared: JsonObject = {
			...fixture.budgetPolicy,
			objective: h.objective,
		};
		if (h.width === 1) delete shared.constraints;
		else
			shared.constraints = [
				{ workload: "ci", key: "ci.queue.duration", unit: "ms", maximum: 0 },
			];
		const doc: JsonObject = {
			...fixture,
			providers: [provider(h.form, h.enabled, h.width)],
			budget: { ...fixture.budget, limitMicros: h.cap },
			routing: { ...fixture.routing, strategy: h.objective },
			thresholds: h.local ? [] : [{ fraction: 1, allow: ["runner"] }],
			budgetPolicy: shared,
		};
		if (h.local) delete doc.budgetPolicy;
		observe("parsed", checkDoc(JSON.stringify(doc)));
	},
	reached(h, _trace, expected) {
		if (expected.width === 1 && !h.local) return ["single runner"];
		return expected.width === 1000 && !h.local ? ["boundary capacity"] : [];
	},
	check(_h, trace, expected) {
		return differs("parsed", conformanceLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "an unfrozen caller-owned control",
			law: conformanceLaw,
			history: {
				constructed: "full Kubernetes pool with compound constraints",
			},
			corrupt: (trace) =>
				trace.map((t) => ({
					...t,
					value: { ...(t.value instanceof Object && t.value), frozen: false },
				})),
		},
	],
});

type Edits = {
	doc: JsonObject;
	provider: JsonObject;
	pool: JsonObject;
	budget: JsonObject;
	routing: JsonObject;
	shared: JsonObject;
	threshold: JsonObject;
	scale: JsonObject;
};
type PolicyEdits = Record<string, (e: Edits) => void>;
const editCases = {
	"valid provider count boundary": (e) => {
		e.doc.providers = Array.from({ length: 100 }, (_, i) => ({
			...e.provider,
			id: `p${i}`,
		}));
		e.threshold.allow = ["p99"];
	},
	"valid threshold count boundary": (e) => {
		e.doc.thresholds = Array.from({ length: 100 }, (_, i) => ({
			fraction: (i + 1) / 100,
			allow: ["runner"],
		}));
	},
	"foreign account syntax": (e) => {
		e.doc.accountId = "foreign id";
	},
	"foreign tenant syntax": (e) => {
		e.doc.tenantId = "foreign id";
	},
	"unknown control": (e) => {
		e.doc.spentMicros = 100;
	},
	"foreign field spelling": (e) => {
		e.doc.account_id = fixture.accountId;
		delete e.doc.accountId;
	},
	"competing tenant spellings": (e) => {
		e.doc.tenant_id = "acme";
	},
	"incomplete pool": (e) => {
		delete e.doc.pool;
	},
	"unknown pool label": (e) => {
		e.pool.label = "other";
	},
	"unknown pool OS": (e) => {
		e.pool.os = "windows";
	},
	"unknown pool architecture": (e) => {
		e.pool.architecture = "arm64";
	},
	"missing budget": (e) => {
		delete e.doc.budget;
	},
	"unknown budget scope": (e) => {
		e.budget.scope = "tenant";
	},
	"foreign currency": (e) => {
		e.budget.currency = "EUR";
	},
	"unsupported rollover": (e) => {
		e.budget.period = "automatic";
	},
	"non-UTC rollover": (e) => {
		e.budget.timeZone = "America/New_York";
	},
	"negative cap": (e) => {
		e.budget.limitMicros = -1;
	},
	"fractional cap": (e) => {
		e.budget.limitMicros = 1.1;
	},
	"unsafe cap": (e) => {
		e.budget.limitMicros = Number.MAX_SAFE_INTEGER + 1;
	},
	"coerced cap": (e) => {
		e.budget.limitMicros = "20";
	},
	"null cap": (e) => {
		e.budget.limitMicros = null;
	},
	"missing routing": (e) => {
		delete e.doc.routing;
	},
	"unsupported objective": (e) => {
		e.routing.strategy = "priority";
	},
	"fall through unknown capacity": (e) => {
		e.routing.unknownAllocation = "unlimited";
	},
	"dispatch without eligible provider": (e) => {
		e.routing.noEligibleProvider = "dispatch";
	},
	"shared foreign tenant": (e) => {
		e.shared.tenantId = "foreign";
	},
	"shared foreign workload": (e) => {
		e.shared.workloads = ["hosting"];
	},
	"shared conflicting objective": (e) => {
		e.shared.objective = "maximize-credits";
	},
	"no provider": (e) => {
		e.doc.providers = [];
		e.threshold.allow = [];
	},
	"over 100 providers": (e) => {
		e.threshold.allow = [];
		e.doc.providers = Array.from({ length: 101 }, (_, i) => ({
			...e.provider,
			id: `p${i}`,
		}));
	},
	"foreign provider id syntax": (e) => {
		e.provider.id = "bad id";
	},
	"repeated provider": (e) => {
		e.doc.providers = [e.provider, e.provider];
		e.threshold.allow = [];
	},
	"unknown provider kind": (e) => {
		e.provider.kind = "unbound";
	},
	"missing provider connection": (e) => {
		delete e.provider.connectionRef;
	},
	"inline connection secret": (e) => {
		e.provider.connectionRef = "token with spaces";
	},
	"invalid runner label": (e) => {
		e.provider.runsOn = "space here";
	},
	"recursive runner label": (e) => {
		e.provider.runsOn = "HoBo";
	},
	"mutable GitHub image label": (e) => {
		e.provider.kind = "github";
		delete e.provider.scaleSet;
		e.provider.runsOn = "Ubuntu-Latest";
	},
	"incorrect owned-host label": (e) => {
		e.provider.kind = "local";
		delete e.provider.scaleSet;
	},
	"capacity on wrong provider": (e) => {
		e.provider.kind = "github";
	},
	"two competing capacity sources": (e) => {
		e.provider.engine = { name: "also" };
	},
	"invalid scale-set name": (e) => {
		e.scale.name = "Bad Name";
	},
	"invalid scale-set namespace": (e) => {
		e.scale.namespace = "bad.ns";
	},
	"zero maximum runners": (e) => {
		e.scale.maxRunners = 0;
	},
	"more than 1000 runners": (e) => {
		e.scale.maxRunners = 1001;
	},
	"minimum above maximum": (e) => {
		e.scale.minRunners = 3;
	},
	"fractional runner capacity": (e) => {
		e.scale.maxRunners = 1.5;
	},
	"string runner capacity": (e) => {
		e.scale.maxRunners = "2";
	},
	"engine on a non-Kubernetes provider": (e) => {
		delete e.provider.scaleSet;
		e.provider.kind = "github";
		e.provider.engine = { name: "dagger" };
	},
	"location on a Kubernetes engine": (e) => {
		delete e.provider.scaleSet;
		e.provider.location = "remote";
		e.provider.engine = { name: "dagger" };
	},
	"null threshold table": (e) => {
		e.doc.thresholds = null;
	},
	"invalid engine name": (e) => {
		delete e.provider.scaleSet;
		e.provider.engine = { name: "Invalid" };
	},
	"non-Vercel location": (e) => {
		e.provider.location = "remote";
	},
	"empty non-Vercel location": (e) => {
		e.provider.location = "";
	},
	"null capacity": (e) => {
		e.provider.scaleSet = null;
	},
	"absent Vercel location": (e) => {
		e.provider.kind = "vercel";
		delete e.provider.scaleSet;
	},
	"unknown Vercel location": (e) => {
		e.provider.kind = "vercel";
		delete e.provider.scaleSet;
		e.provider.location = "other";
	},
	"threshold without authority": (e) => {
		delete e.doc.budgetPolicy;
	},
	"over 100 thresholds": (e) => {
		e.doc.thresholds = Array.from({ length: 101 }, (_, i) => ({
			fraction: (i + 1) / 101,
			allow: [],
		}));
	},
	"zero threshold": (e) => {
		e.threshold.fraction = 0;
	},
	"threshold above one": (e) => {
		e.threshold.fraction = 1.1;
	},
	"non-finite threshold": (e) => {
		e.threshold.fraction = "NaN";
	},
	"repeated threshold": (e) => {
		e.doc.thresholds = [e.threshold, e.threshold];
	},
	"duplicate threshold member": (e) => {
		e.threshold.allow = ["runner", "runner"];
	},
	"unknown threshold member": (e) => {
		e.threshold.allow = ["other"];
	},
	"unknown provider control": (e) => {
		e.provider.freeMinutes = 999;
	},
} satisfies PolicyEdits;
const editsByName = new Map(Object.entries(editCases));
function edgeDocument(name: string) {
	const scale: JsonObject = {
		name: "arc",
		namespace: "runners",
		minRunners: 1,
		maxRunners: 2,
	};
	const runtime = { ...provider("scaleSet", true, 2), scaleSet: scale };
	const pool = { ...fixture.pool };
	const budget = { ...fixture.budget };
	const routing = { ...fixture.routing };
	const shared = { ...fixture.budgetPolicy };
	const threshold: JsonObject = { fraction: 1, allow: ["runner"] };
	const doc: JsonObject = {
		...fixture,
		pool,
		budget,
		routing,
		budgetPolicy: shared,
		providers: [runtime],
		thresholds: [threshold],
	};
	editsByName.get(name)?.({
		doc,
		provider: runtime,
		pool,
		budget,
		routing,
		shared,
		threshold,
		scale,
	});
	return doc;
}
const invalidLaw = "refuse invalid authored policy";
const labels = [
	"valid baseline",
	"duplicate JSON key",
	...Object.keys(editCases),
];
oracleProperty({
	id: "ci-authored-policy-refusal",
	owns: ["src/policy.ts#parseCiPolicy"],
	law: {
		statement:
			"One invalid or foreign control invalidates the entire authored policy, including duplicate declarations, coerced numbers and unsupported provider capabilities.",
		authority:
			"packages/internal/ci/data-models/ci.cue, #DesiredCiPolicy; docs/design/shared-budget-policy.md, policy identity and constraints",
		limits:
			"Each case changes one defined coordinate of an otherwise valid fixture. Provider pricing and live binding belong to other authorities.",
	},
	histories: labels,
	model: (name) => (name.startsWith("valid ") ? "accepted" : "refused"),
	driver(name, observe) {
		let json = JSON.stringify(edgeDocument(name));
		if (name === "duplicate JSON key")
			json = json.replace(
				'"tenantId":"acme"',
				'"tenantId":"foreign","tenantId":"acme"',
			);
		const value = checkDoc(json);
		observe("admission", value instanceof Object ? "accepted" : value);
	},
	check(_h, trace, expected) {
		return differs("admission", invalidLaw, trace[0]?.value, expected) ?? pass;
	},
	calibrations: [
		{
			name: "accepting a foreign control",
			law: invalidLaw,
			history: { enumerated: labels.indexOf("unknown control") },
			corrupt: (trace) => trace.map((t) => ({ ...t, value: "accepted" })),
		},
	],
});

const sdkLaw =
	"SDK-authored CI budget intent is a validated immutable snapshot";
oracleProperty({
	id: "ci-sdk-policy-authoring",
	owns: ["src/policy.ts#defineCiPolicy"],
	law: {
		statement:
			"The SDK compiles a caller-owned policy into frozen financial intent, retaining zero-dollar budgets and rejecting an invalid currency. Later edits to the authored object cannot change the compiled budget.",
		authority:
			"packages/internal/ci/README.md, Authored CI policy; packages/internal/ci/data-models/ci.cue, #DesiredCiPolicy",
		limits:
			"One connected provider and a budget cap at zero or 123 microdollars. Execution and secret resolution are outside the authoring contract.",
	},
	histories: [
		{ limit: 0, currency: "USD" },
		{ limit: 123, currency: "USD" },
		{ limit: 123, currency: "EUR" },
	],
	model: (h) =>
		h.currency === "USD"
			? { account: "acme", limit: h.limit, frozen: true }
			: "refused",
	driver(h, observe) {
		const doc = structuredClone(fixture);
		doc.budget.limitMicros = h.limit;
		doc.budget.currency = h.currency;
		doc.budgetPolicy.limitMicros = h.limit;
		try {
			const policy = defineCiPolicy(doc, oracleProviders);
			doc.budget.limitMicros = 456;
			observe("sdk policy", {
				account: policy.accountId,
				limit: policy.budget.limitMicros,
				frozen: frozen(policy),
			});
		} catch (e) {
			observe(
				"sdk policy",
				e instanceof TypeError ? "unexpected failure" : "refused",
			);
		}
	},
	check: (_h, trace, expected) =>
		differs("sdk policy", sdkLaw, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "an authored budget changes after publication",
			law: sdkLaw,
			history: { enumerated: 1 },
			corrupt: (trace) =>
				trace.map((t) => ({ ...t, value: { ...Object(t.value), limit: 456 } })),
		},
	],
});
