import { createHash } from "node:crypto";
import type {
	OptimizeRequest,
	TrainingCandidate,
	TrainingEngineId,
	TrainingEnginePort,
	Trajectory,
} from "@hobo/core";
import {
	CoreParseError,
	diagnosticJson,
	hashTrajectory,
	parseTrainingCandidate,
	parseTrainingEngineId,
	serializeTrainingArtifactProgram,
} from "@hobo/core";
import {
	isJsonNumber,
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJsonValue,
} from "@hobo/core/json";
import {
	createSeededPrng,
	positiveSafeInteger,
	type SeededPrng,
} from "./prng.js";
import {
	createTraceSink,
	OPENINFERENCE_SPAN_KIND_ATTRIBUTE,
	type OptimizerStepDecision,
	type OptimizerTraceSpan,
} from "./trace-sink.js";

// public-contract: engine identity the built-in optimizer registers under.
export const BUILTIN_TRAINING_ENGINE_ID = "hobo-builtin-opto";
// public-contract: engine version pinned into every emitted TrainingArtifact.
export const BUILTIN_TRAINING_ENGINE_VERSION = "0.1.0";

const MAX_UINT32 = 0xff_ff_ff_ff;
const DEFAULT_MAX_ITERATIONS = 8;
const DEFAULT_DEMOS_PER_CANDIDATE = 2;

const INSTRUCTION_FRAMINGS = [
	"Objective: %s",
	"Objective: %s Ground every answer in the recorded demonstrations.",
	"Objective: %s Prefer the strategy of the highest-reward demonstration.",
	"Objective: %s Stay strictly inside the contract's typed boundary.",
] as const;

const FRAMING_COUNT = positiveSafeInteger(INSTRUCTION_FRAMINGS.length);

export class TrainingOptimizerParseError extends CoreParseError {
	constructor(
		path: string,
		expected: string,
		received: JsonValue | undefined,
		message?: string,
	) {
		super("HOBO_TRAINING_OPTIMIZER_PARSE", path, expected, received, message);
		this.name = "TrainingOptimizerParseError";
	}
}

// domain-view: parse-produced optimizer config; wire form is OptimizerConfig in data-models/training_optimizer.proto.
export interface OptimizerConfig {
	readonly engineId: TrainingEngineId;
	readonly seed: number;
	readonly maxIterations: number;
	readonly demosPerCandidate: number;
}

export interface BuiltinTrainingEngine extends TrainingEnginePort {
	drainTraceSpans(): readonly OptimizerTraceSpan[];
}

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- SAFETY: the value is reported, never inspected; see the comment above.
function fail(path: string, expected: string, received: unknown): never {
	throw new TrainingOptimizerParseError(
		path,
		expected,
		diagnosticJson(received),
	);
}

function parsePositiveInt(
	value: JsonValue | undefined,
	path: string,
	fallback: number,
): number {
	if (value === undefined) return fallback;
	if (
		!isJsonNumber(value) ||
		!Number.isInteger(value) ||
		value < 1 ||
		value > MAX_UINT32
	) {
		fail(path, "integer in [1, 4294967295]", value);
	}
	return value;
}

export function parseOptimizerConfig(value: JsonValue): OptimizerConfig {
	if (!isJsonObject(value) || value === null || Array.isArray(value)) {
		fail("config", "OptimizerConfig object", value);
	}
	// SAFETY: `const record = value as JsonObject;` is required at this I/O or test boundary.
	const record = value as JsonObject;
	const seed = record.seed;
	if (
		!isJsonNumber(seed) ||
		!Number.isInteger(seed) ||
		seed < 0 ||
		seed > MAX_UINT32
	) {
		fail("config.seed", "integer in [0, 4294967295]", seed);
	}
	const rawEngineId = record.engineId ?? BUILTIN_TRAINING_ENGINE_ID;
	let engineId: TrainingEngineId;
	try {
		engineId = parseTrainingEngineId(rawEngineId);
	} catch {
		fail("config.engineId", "non-empty string", rawEngineId);
	}
	return Object.freeze({
		engineId,
		seed,
		maxIterations: parsePositiveInt(
			record.maxIterations,
			"config.maxIterations",
			DEFAULT_MAX_ITERATIONS,
		),
		demosPerCandidate: parsePositiveInt(
			record.demosPerCandidate,
			"config.demosPerCandidate",
			DEFAULT_DEMOS_PER_CANDIDATE,
		),
	});
}

interface DemoExample {
	readonly index: number;
	readonly input: JsonValue;
	readonly output: JsonValue;
	readonly reward: number;
}

interface Proposal {
	readonly instructions: string;
	readonly demoIndexes: readonly number[];
	readonly digest: string;
	readonly score: number;
}

function sha256Digest(value: JsonValue): string {
	return `sha256:${createHash("sha256")
		.update(JSON.stringify(value))
		.digest("hex")}`;
}

function parseJsonOr(value: string, fallback: JsonValue): JsonValue {
	if (value.length === 0) return fallback;
	try {
		return parseJsonValue(value);
	} catch {
		return fallback;
	}
}

function demoPool(trajectories: readonly Trajectory[]): DemoExample[] {
	return trajectories.map((trajectory, index) => {
		const reward = trajectory.reward;
		if (reward === undefined) {
			fail(`request.trajectories.${index}.reward`, "present", reward);
		}
		if (
			!Number.isFinite(reward.score) ||
			reward.score < 0 ||
			reward.score > 1
		) {
			fail(
				`request.trajectories.${index}.reward.score`,
				"number in [0, 1]",
				reward.score,
			);
		}
		const span =
			trajectory.spans.find(
				(candidate) =>
					candidate.inputsJson.length > 0 || candidate.outputsJson.length > 0,
			) ?? trajectory.spans[0];
		return {
			index,
			input: span === undefined ? null : parseJsonOr(span.inputsJson, null),
			output: span === undefined ? null : parseJsonOr(span.outputsJson, null),
			reward: reward.score,
		};
	});
}

function sampleIndexes(
	prng: SeededPrng,
	poolSize: number,
	count: number,
): number[] {
	const indexes = Array.from({ length: poolSize }, (_, i) => i);
	const taken = Math.min(count, poolSize);
	for (let i = 0; i < taken; i += 1) {
		const j = i + prng.nextInt(positiveSafeInteger(poolSize - i));
		// SAFETY: `const a = indexes[i] as number;` is required at this I/O or test boundary.
		const a = indexes[i] as number;
		// SAFETY: `indexes[i] = indexes[j] as number;` is required at this I/O or test boundary.
		indexes[i] = indexes[j] as number;
		indexes[j] = a;
	}
	return indexes.slice(0, taken);
}

function propose(
	prng: SeededPrng,
	pool: readonly DemoExample[],
	objective: string,
	demosPerCandidate: number,
): Proposal {
	// SAFETY: `const framing = INSTRUCTION_FRAMINGS[` is required at this I/O or test boundary.
	const framing = INSTRUCTION_FRAMINGS[prng.nextInt(FRAMING_COUNT)] as string;
	const instructions = framing.replace("%s", objective);
	const demoIndexes = sampleIndexes(prng, pool.length, demosPerCandidate);
	const score =
		demoIndexes.reduce(
			// SAFETY: `(sum, index) => sum + (pool[index] as DemoExample).reward,` is required at this I/O or test boundary.
			(sum, index) => sum + (pool[index] as DemoExample).reward,
			0,
		) / Math.max(demoIndexes.length, 1);
	return {
		instructions,
		demoIndexes,
		digest: sha256Digest({ instructions, demoIndexes }),
		score,
	};
}

function stepSpan(
	iteration: number,
	proposal: Proposal,
	decision: OptimizerStepDecision,
): OptimizerTraceSpan {
	return Object.freeze({
		id: `opto-step-${iteration}`,
		parentId: "",
		kind: "CHAIN" as const,
		name: `opto.step.${iteration}`,
		inputDigest: proposal.digest,
		score: proposal.score,
		decision,
		attributes: Object.freeze({
			[OPENINFERENCE_SPAN_KIND_ATTRIBUTE]: "CHAIN",
			"optimizer.iteration": String(iteration),
			"optimizer.input_digest": proposal.digest,
			"optimizer.score": proposal.score.toFixed(6),
			"optimizer.decision": decision,
		}),
	});
}

export function createBuiltinTrainingEngine(
	config: JsonValue,
): BuiltinTrainingEngine {
	const parsed = parseOptimizerConfig(config);
	const sink = createTraceSink();

	async function optimize(
		request: OptimizeRequest,
	): Promise<TrainingCandidate> {
		if (request.trajectories.length === 0) {
			fail("request.trajectories", "non-empty array", request.trajectories);
		}
		const rubric = request.rubric;
		const contract = request.contract;
		if (rubric === undefined) fail("request.rubric", "present", rubric);
		if (contract === undefined) fail("request.contract", "present", contract);

		const pool = demoPool(request.trajectories);
		const prng = createSeededPrng(parsed.seed);

		let best: Proposal | undefined;
		const traceBatch: OptimizerTraceSpan[] = [];
		for (let iteration = 0; iteration < parsed.maxIterations; iteration += 1) {
			const proposal = propose(
				prng,
				pool,
				rubric.objective,
				parsed.demosPerCandidate,
			);
			const kept = best === undefined || proposal.score > best.score;
			if (kept) best = proposal;
			traceBatch.push(
				stepSpan(iteration, proposal, kept ? "kept" : "rejected"),
			);
		}
		// SAFETY: `const winner = best as Proposal;` is required at this I/O or test boundary.
		const winner = best as Proposal;

		const programJson = serializeTrainingArtifactProgram({
			instructions: winner.instructions,
			demos: winner.demoIndexes.map((index) => {
				// SAFETY: `const demo = pool[index] as DemoExample;` is required at this I/O or test boundary.
				const demo = pool[index] as DemoExample;
				return { input: demo.input, output: demo.output };
			}),
			enginePayloadJson: JSON.stringify({
				seed: parsed.seed,
				iterations: parsed.maxIterations,
				winnerDigest: winner.digest,
				winnerScore: winner.score,
			}),
		});

		const candidate = parseTrainingCandidate({
			id: `opto-${winner.digest.slice("sha256:".length, "sha256:".length + 16)}`,
			engineId: parsed.engineId,
			provenance: {
				trajectoryHashes: request.trajectories.map((trajectory) =>
					hashTrajectory(trajectory),
				),
				rubricRef: rubric.id,
				contractRef: contract.ref,
			},
			artifact: {
				engineId: parsed.engineId,
				engineVersion: BUILTIN_TRAINING_ENGINE_VERSION,
				methodRef: `${contract.ref}#${contract.method}`,
				programJson,
			},
		});
		for (const span of traceBatch) sink.record(span);
		return candidate;
	}

	return {
		engineId: parsed.engineId,
		optimize,
		drainTraceSpans(): readonly OptimizerTraceSpan[] {
			return sink.drain();
		},
	};
}
