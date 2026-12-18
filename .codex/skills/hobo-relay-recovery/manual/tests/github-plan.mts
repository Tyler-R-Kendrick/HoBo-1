import assert from "node:assert/strict";
import { mkdtempDisposable, readFile } from "node:fs/promises";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";
import { type Facts, githubPlan } from "../../scripts/github-plan.mts";

const installations = [
	"absent",
	"uninstalled",
	"installed",
	"suspended",
	"wrong-owner",
	"ambiguous",
	"unknown",
] as const;
const users = ["unknown", "required", "authorized"] as const;
const actions = ["create", "install", "authorize", "none"] as const;
const inputs: Facts[] = [];
for (const installation of installations)
	for (const user of users)
		for (const writer of [false, true])
			for (const pending of actions)
				for (const uncertain of [false, true])
					inputs.push(
						Object.freeze({ installation, user, writer, pending, uncertain }),
					);

const baseline = inputs.map(githubPlan);
const rows = inputs.map(
	({ installation, user, writer, pending, uncertain }, index) =>
		`<<"${installation}",${writer ? "TRUE" : "FALSE"},"${user}","${pending}",${uncertain ? "TRUE" : "FALSE"},"${baseline[index]}">>`,
);
assert.equal(new Set(rows).size, 336);
await using scratch = await mkdtempDisposable(join(tmpdir(), "relay-github-"));
const check = createModelCheck(scratch.path, "GithubJourney");
const model = await readFile(
	new URL("../models/GithubJourney.tla", import.meta.url),
	"utf8",
);
const cfg = await readFile(
	new URL("../models/GithubJourney.cfg", import.meta.url),
	"utf8",
);
check(
	"PlanCorrespondence",
	model.replace(
		/^=+$/mu,
		String.raw`
VARIABLE planned
Catalog == \E row \in {${rows.join(",\n                        ")}}:
           /\ installation = row[1] /\ writer = row[2] /\ user = row[3]
           /\ pending = row[4] /\ uncertain = row[5] /\ planned = row[6]
           /\ stopped = FALSE /\ dispatched = {} /\ count = 0
Idle == UNCHANGED <<vars, planned>>
DecisionMatches == Plan = planned
=============================================================================`,
	),
	"INIT Catalog\nNEXT Idle\nINVARIANT DecisionMatches\n",
);

for (const counterexample of [
	"NoNewAppSuccess",
	"NoExistingSuccess",
	"NoMissingReceipt",
]) {
	check(
		`Witness${counterexample}`,
		model,
		`${cfg}\nINVARIANT ${counterexample}\n`,
		counterexample,
	);
}
function replaceOnce(source: string, before: string, after: string) {
	assert.equal(
		source.split(before).length,
		2,
		`Missing or ambiguous mutation target ${before}`,
	);
	return source.replace(before, after);
}
check(
	"StaleConfirmation",
	replaceOnce(
		model,
		'THEN "uninstalled" ELSE "installed"',
		'THEN "absent" ELSE "installed"',
	),
	cfg,
	"OnePerAction",
);
check(
	"LostConfirmation",
	replaceOnce(model, 'uncertain -> "reconcile"', 'uncertain -> "wait"'),
	cfg,
	"HoldAmbiguity",
);

const mutationTargets = [
	["if (facts.uncertain)", "if (false)"],
	['if (facts.pending !== "none")', 'if (facts.pending === "none")'],
	['return "wait";', 'return "install";'],
	["facts.writer ?", "true ?"],
	['return "install";', 'return "create";'],
	['return "manage";', 'return "install";'],
	['return "reuse";', 'return "authorize";'],
	['facts.user === "required"', 'facts.user === "unknown"'],
	['case "installed":', 'case "ambiguous":'],
	["default:", 'case "unknown": return "create"; default:'],
	["default:", 'case "wrong-owner": return "install"; default:'],
] as const;
const source = new URL("../../scripts/github-plan.mts", import.meta.url);
const original = await readFile(source, "utf8");
async function runVariant(name: string, typescript: string) {
	const variant = new URL(source);
	variant.searchParams.set("variant", name);
	const code = stripTypeScriptTypes(typescript);
	let loaded = false;
	const hooks = registerHooks({
		load(url, context, next) {
			if (url !== variant.href) return next(url, context);
			loaded = true;
			return { format: "module", shortCircuit: true, source: code };
		},
	});
	try {
		const mod: typeof import("../../scripts/github-plan.mts") = await import(
			variant.href
		);
		assert(loaded);
		return inputs.map(mod.githubPlan);
	} finally {
		hooks.deregister();
	}
}
assert.deepEqual(await runVariant("control", original), baseline);
for (const [index, [before, after]] of mutationTargets.entries()) {
	const actual = await runVariant(
		String(index),
		replaceOnce(original, before, after),
	);
	assert.notDeepEqual(
		actual,
		baseline,
		`Surviving mutant ${before} → ${after}`,
	);
}

const seed = 786201;
const numRuns = 500;
const event = fc.record({
	installation: fc.constantFrom(...installations),
	writer: fc.boolean(),
	user: fc.constantFrom(...users),
	receiptLost: fc.boolean(),
});
fc.assert(
	fc.property(
		fc.constantFrom(
			"create" as const,
			"install" as const,
			"authorize" as const,
		),
		fc.array(event, { minLength: 1, maxLength: 100 }),
		(pending, observations) => {
			let uncertain = false;
			for (const { receiptLost, ...facts } of observations) {
				uncertain ||= receiptLost;
				assert.equal(
					githubPlan({ ...facts, pending, uncertain }),
					uncertain ? "reconcile" : "wait",
				);
			}
		},
	),
	{ seed, numRuns },
);
console.log(
	JSON.stringify({
		inputs: inputs.length,
		mutantsKilled: mutationTargets.length,
		traces: numRuns,
		seed,
	}),
);
