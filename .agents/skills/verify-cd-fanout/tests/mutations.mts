import { fileURLToPath } from "node:url";
import {
	killCodeMutants,
	killModelMutants,
} from "../../../../scripts/checks/mutation-harness.mts";
import { checkProofs, mutants } from "../../../../scripts/checks/z3-proof.mts";

const skill = (relative: string) => fileURLToPath(new URL(`../${relative}`, import.meta.url));

killModelMutants(skill("models"), [
	{
		label: "mandatory failure during catch-up",
		model: "FanoutMandatoryFailure",
		invariant: "NoStartsAfterMandatoryFailure",
		before: "IF Failed THEN {}",
		after: "IF Failed /\\ ~catchUp THEN {}",
	},
	{
		label: "halted pilot start",
		model: "Fanout",
		invariant: "NoNewStartsWhileHalted",
		before: 'StartPilot == /\\ ~halted /\\ pilot = "pending"',
		after: 'StartPilot == /\\ pilot = "pending"',
	},
	{
		label: "production before pilot",
		model: "Fanout",
		invariant: "PilotBeforeProduction",
		before: 'StartProd == /\\ ~halted /\\ pilot = "succeeded" /\\ prod = "pending"',
		after: 'StartProd == /\\ ~halted /\\ pilot = "pending" /\\ prod = "pending"',
	},
	{
		label: "catch-up bypasses pilot",
		model: "FanoutCatchup",
		invariant: "MandatoryBeforeProduction",
		before:
			'ELSE IF catchUp THEN CatchPilot \\cup (IF pilot = "succeeded" THEN CatchProduction ELSE {})',
		after: "ELSE IF catchUp THEN CatchPilot \\cup CatchProduction",
	},
	{
		label: "missing slot completes",
		model: "FanoutCatchup",
		invariant: "MissingIsNotComplete",
		before: "complete' = (pilot # \"missing\" /\\ production # \"missing\")",
		after: "complete' = TRUE",
	},
]);

const test = "test/fanout/schedule.property.test.ts";
const source = "src/fanout/schedule.ts";
killCodeMutants({
	pkg: "packages/internal/cd/core",
	config: skill("models/vitest.config.mts"),
	restore: [test],
	cases: [
		{
			label: "mandatory failure during catch-up",
			source,
			test,
			before: "free === 0 || mandatoryFailed",
			after: "free === 0 || (mandatoryFailed && !options.catchUp)",
			pattern: "stops all new starts after a mandatory failure",
		},
		{
			label: "halt guard",
			source,
			test,
			before: "options.halted || free === 0",
			after: "free === 0",
			pattern: "only offers mandatory camps",
		},
		{
			label: "mandatory group scope",
			source,
			test,
			before: "const scope = mandatoryGate ? mandatory : plan.groups;",
			after: "const scope = plan.groups;",
			pattern: "only offers mandatory camps",
		},
		{
			label: "catch-up mandatory gate",
			source,
			test,
			before: "candidates: (mandatoryGate ? mandatoryCamps : all).filter(",
			after: "candidates: all.filter(",
			pattern: "keeps mandatory gating during catch-up",
		},
		{
			label: "missing slot completion",
			source,
			test,
			before: "if (stateOf(slots, campId) === state) n += 1;",
			after: "if (slots.get(campId)?.state === state) n += 1;",
			pattern: "keeps mandatory gating during catch-up",
		},
	],
});

const proof = skill("proof/fanout_induction.mts");
await checkProofs(
	mutants(
		proof,
		"FANOUT_PROOF_MUTATION",
		["omit-halt-guard", "omit-pilot-gate", "omit-catchup-gate", "omit-mandatory-failure-guard"],
		(mutation) =>
			({
				"omit-halt-guard": "FAIL halt prevents a new start",
				"omit-pilot-gate": "FAIL production starts only after mandatory success",
				"omit-catchup-gate": "FAIL catch-up production starts only after mandatory success",
				"omit-mandatory-failure-guard": "FAIL mandatory failure prevents a new start",
			})[mutation] ?? "FAIL ",
	),
);
