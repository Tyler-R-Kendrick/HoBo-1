import { isJsonObject, isText, parseJsonText } from "../authz/json.js";
import type { CdContext } from "../ports.js";
import type { createDeliveryAdvisor } from "./advisor.js";

type Runner = {
	run(input: { prompt: string; signal: AbortSignal }): Promise<{
		text: string;
		usage: { inputTokens: number; outputTokens: number };
	}>;
};
type Advisor = ReturnType<typeof createDeliveryAdvisor>;
type Proposal = Extract<Awaited<ReturnType<Advisor>>, { evidence: string }>;

function summary(proposal: Proposal) {
	const {
		action,
		evidence,
		expiresAtMs,
		candidateDigest,
		baselineDigest,
		observations,
		limit,
	} = proposal;
	return {
		action,
		evidence,
		expiresAtMs,
		candidateDigest,
		baselineDigest,
		observations,
		limit,
	};
}
async function assess(runner: Runner, proposal: Proposal, signal: AbortSignal) {
	signal.throwIfAborted();
	const prompt = [
		"Review five paired application error rates and traffic counts against the limit. Return JSON only with evidence (copy the digest), action (promote, reverse or investigate) and confidence (low or high). Promote only when both series stay within limit. Reverse only when every candidate exceeds it and every baseline stays within it. Otherwise investigate.",
		JSON.stringify({ ...summary(proposal), action: undefined }),
	].join("\n");
	const response = await runner.run({ prompt, signal });
	signal.throwIfAborted();
	const { inputTokens, outputTokens } = response.usage;
	if (
		!Number.isSafeInteger(inputTokens) ||
		inputTokens < 1 ||
		inputTokens > 4096 ||
		!Number.isSafeInteger(outputTokens) ||
		outputTokens < 1 ||
		outputTokens > 512 ||
		!isText(response.text) ||
		Buffer.byteLength(response.text) > 2048
	)
		return;
	const parsed = parseJsonText(response.text);
	if (
		!isJsonObject(parsed) ||
		Object.keys(parsed).length !== 3 ||
		parsed.evidence !== proposal.evidence ||
		parsed.action !== proposal.action ||
		parsed.confidence !== "high"
	)
		return;
	return { inputTokens, outputTokens };
}
export function createReleaseReview(
	advise: Advisor,
	resolve: (ctx: CdContext) => Runner | undefined,
) {
	return async function review(ctx: CdContext) {
		const proposal = await advise(ctx);
		if (proposal.action === "hold") return proposal;
		const hold = { action: "hold", reason: "review-unavailable" } as const;
		try {
			if (ctx.signal?.aborted) return hold;
			const runner = resolve(ctx);
			if (!runner) return hold;
			const remaining = proposal.expiresAtMs - ctx.now();
			if (!Number.isSafeInteger(remaining) || remaining <= 0) return hold;
			const deadline = AbortSignal.timeout(Math.min(remaining, 15000));
			const signal = ctx.signal
				? AbortSignal.any([ctx.signal, deadline])
				: deadline;
			const usage = await Promise.race([
				assess(runner, proposal, signal),
				new Promise<undefined>((done) =>
					signal.addEventListener("abort", () => done(undefined), {
						once: true,
					}),
				),
			]);
			if (!usage || signal.aborted) return hold;
			const fresh = await advise(ctx);
			const now = ctx.now();
			if (
				fresh.action === "hold" ||
				fresh.evidence !== proposal.evidence ||
				fresh.action !== proposal.action ||
				!Number.isSafeInteger(now) ||
				now >= proposal.expiresAtMs ||
				signal.aborted
			)
				return hold;
			return { ...summary(proposal), confidence: "high", usage } as const;
		} catch {
			return hold;
		}
	};
}
