import assert from "node:assert/strict";
import { create, toJson } from "@bufbuild/protobuf";
import { expect, test } from "vitest";
import pact from "../contracts/pacts/promotion_gate.pact.json" with {
	type: "json",
};
import {
	EvalResultSchema,
	PromotionDecisionSchema,
} from "../src/_generated/promotion_decision_pb.js";

import {
	aggregateEvalResults,
	evaluatePromotionGate,
	PromotionGateParseError,
	PromotionOutcome,
	parseEvalResult,
	parsePromotionThresholds,
	promotionEventNames,
} from "../src/index.js";

const thresholds = parsePromotionThresholds({
	metricFloors: { accuracy: 0.85 },
	minSamples: 100,
});

function evalResult(accuracy: number, sampleCount = 128) {
	return parseEvalResult({
		rubricRef: "rubric://support/classification@1.0.0",
		scores: { accuracy },
		sampleCount,
		source: "live-eval",
	});
}

test("promotes a challenger that clears every lens", () => {
	const decision = evaluatePromotionGate({
		candidateId: "candidate-1",
		conformance: true,
		policy: true,
		championId: "champion-1",
		evalResult: evalResult(0.92),
		thresholds,
	});

	assert.equal(decision.outcome, PromotionOutcome.PROMOTE);
	assert.equal(decision.passed?.conformance, true);
	assert.equal(decision.passed?.eval, true);
	assert.equal(decision.passed?.policy, true);
	assert.deepEqual(decision.failures, []);
	assert.equal(decision.championChallenger?.championId, "champion-1");
	assert.equal(decision.championChallenger?.challengerId, "candidate-1");
	assert.deepEqual(promotionEventNames(decision), [
		"training.Promoted",
		"impl.Promoted",
	]);
});

test("refuses a challenger below the metric floor", () => {
	const decision = evaluatePromotionGate({
		candidateId: "candidate-2",
		conformance: true,
		policy: true,
		evalResult: evalResult(0.71),
		thresholds,
	});

	assert.equal(decision.outcome, PromotionOutcome.REFUSE);
	assert.equal(decision.passed?.eval, false);
	assert.ok(decision.failures.some((f) => f.includes("accuracy")));
	assert.deepEqual(promotionEventNames(decision), ["eval.GateFailed"]);
});

test("refuses when the sample count is below the minimum floor", () => {
	const decision = evaluatePromotionGate({
		candidateId: "candidate-3",
		conformance: true,
		policy: true,
		evalResult: evalResult(0.99, 10),
		thresholds,
	});

	assert.equal(decision.outcome, PromotionOutcome.REFUSE);
	assert.equal(decision.passed?.eval, false);
	assert.ok(decision.failures.some((f) => f.includes("samples")));
});

test("refuses when conformance or policy blocks even with passing eval", () => {
	const conformanceBlocked = evaluatePromotionGate({
		candidateId: "candidate-4",
		conformance: false,
		policy: true,
		evalResult: evalResult(0.92),
		thresholds,
	});
	assert.equal(conformanceBlocked.outcome, PromotionOutcome.REFUSE);
	assert.equal(conformanceBlocked.passed?.eval, true);
	assert.equal(conformanceBlocked.passed?.conformance, false);

	const policyBlocked = evaluatePromotionGate({
		candidateId: "candidate-5",
		conformance: true,
		policy: false,
		evalResult: evalResult(0.92),
		thresholds,
	});
	assert.equal(policyBlocked.outcome, PromotionOutcome.REFUSE);
	assert.equal(policyBlocked.passed?.policy, false);
});

test.each(["accuracy", "constructor", "toString"])(
	"reports floor metric %s missing from the eval result",
	(metric) => {
		const decision = evaluatePromotionGate({
			candidateId: "candidate-6",
			conformance: true,
			policy: true,
			evalResult: parseEvalResult({
				rubricRef: "rubric://support/classification@1.0.0",
				scores: { latency: 0.9 },
				sampleCount: 128,
				source: "live-eval",
			}),
			thresholds: parsePromotionThresholds({
				metricFloors: { [metric]: 0.85 },
				minSamples: 100,
			}),
		});
		assert.equal(decision.outcome, PromotionOutcome.REFUSE);
		assert.deepEqual(decision.failures, [
			`eval: metric ${metric} missing from eval result`,
		]);
	},
);

test("refuses a floor metric scored on fewer than the minimum samples", () => {
	const samples = Array.from({ length: 200 }, (_, index) => ({
		scores: index === 0 ? { accuracy: 0.9, safety: 1 } : { accuracy: 0.9 },
	}));
	const decision = evaluatePromotionGate({
		candidateId: "candidate-8",
		conformance: true,
		policy: true,
		evalResult: aggregateEvalResults(samples, {
			rubricRef: "rubric://support/classification@1.0.0",
			source: "live-eval",
		}),
		thresholds: parsePromotionThresholds({
			metricFloors: { accuracy: 0.85, safety: 0.95 },
			minSamples: 100,
		}),
	});
	assert.equal(decision.outcome, PromotionOutcome.REFUSE);
	assert.deepEqual(decision.failures, [
		"eval: metric safety scored on 1 samples below min 100",
	]);
});

test("refuses a floor metric whose unparsed score is not finite", () => {
	const decision = evaluatePromotionGate({
		candidateId: "candidate-7",
		conformance: true,
		policy: true,
		evalResult: create(EvalResultSchema, {
			rubricRef: "rubric://support/classification@1.0.0",
			scores: { accuracy: Number.NaN },
			sampleCount: 128,
			source: "live-eval",
		}),
		thresholds,
	});
	assert.equal(decision.outcome, PromotionOutcome.REFUSE);
	assert.equal(decision.passed?.eval, false);
});

test("rejects an eval score outside the unit interval at the parse boundary", () => {
	assert.throws(
		() =>
			parseEvalResult({
				rubricRef: "rubric://x@1.0.0",
				scores: { accuracy: 1.4 },
				sampleCount: 10,
				source: "live-eval",
			}),
		PromotionGateParseError,
	);
});

test.each([
	[{ latency: 10 }, "evalResult.metricSampleCounts.latency"],
	[{ accuracy: 11 }, "evalResult.metricSampleCounts.accuracy"],
])(
	"rejects metric sample counts %o at the parse boundary",
	(metricSampleCounts, path) => {
		assert.throws(
			() =>
				parseEvalResult({
					rubricRef: "rubric://x@1.0.0",
					scores: { accuracy: 0.9 },
					sampleCount: 10,
					source: "live-eval",
					metricSampleCounts,
				}),
			{ name: "PromotionGateParseError", path },
		);
	},
);

test.each(pact.interactions)("$description", ({ request, response }) => {
	const input = request.body;
	const decision = evaluatePromotionGate({
		candidateId: input.candidateId,
		conformance: input.conformance,
		policy: input.policy,
		...(input.championId === undefined
			? undefined
			: { championId: input.championId }),
		evalResult: parseEvalResult(input.evalResult),
		thresholds: parsePromotionThresholds(input.thresholds),
	});
	expect(
		toJson(PromotionDecisionSchema, decision, { alwaysEmitImplicit: true }),
	).toMatchObject(response.body);
});
