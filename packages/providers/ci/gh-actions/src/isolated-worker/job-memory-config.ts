export type JobMemoryConfig = Readonly<{
	heapMb: number;
	turboConcurrency: number;
	vitestMaxWorkers: number;
}>;

export const MAIN_WORKSPACE_MEMORY_FLOOR_MB = 4096;

export const TURBO_PARALLEL_SLOT_MB = 896;

export function computeTurboConcurrency(input: {
	limitMb: number;
	cpuCount: number;
	vitestMaxWorkers: number;
	heapMb: number;
	recentPeakMb?: number;
}): number {
	if (input.limitMb < MAIN_WORKSPACE_MEMORY_FLOOR_MB) return 1;
	const nodeBudgetMb = (input.vitestMaxWorkers + 1) * input.heapMb + 768;
	const usedMb = input.recentPeakMb
		? Math.ceil(input.recentPeakMb * 1.15)
		: nodeBudgetMb;
	const slackMb = input.limitMb - usedMb;
	const extra = Math.floor(slackMb / TURBO_PARALLEL_SLOT_MB);
	const maxExtra = Math.max(0, Math.min(input.cpuCount - 1, 3));
	return Math.max(1, 1 + Math.min(extra, maxExtra));
}

export const BALANCED_TURBO_MEMORY_FLOOR_MB = 8192;

export function computeJobMemoryConfig(input: {
	limitMb: number;
	cpuCount: number;
	recentPeakMb?: number;
}): JobMemoryConfig {
	const heapBudgetMb = input.limitMb - 768;
	const targetTurboSlots =
		input.limitMb >= BALANCED_TURBO_MEMORY_FLOOR_MB && input.cpuCount >= 4
			? input.limitMb >= 12_288
				? 4
				: 3
			: 1;
	const turboReserveMb = (targetTurboSlots - 1) * TURBO_PARALLEL_SLOT_MB;
	const workerBudgetMb =
		targetTurboSlots > 1
			? Math.max(2048, heapBudgetMb - turboReserveMb)
			: heapBudgetMb;
	const balancedWorkers = input.limitMb >= 12_288
		? Math.max(2, Math.floor(input.cpuCount / 2))
		: 2;
	const vitestMaxWorkers =
		targetTurboSlots > 1
			? Math.max(
					1,
					Math.min(balancedWorkers, Math.floor(workerBudgetMb / 1792) - 1),
				)
			: Math.max(
					1,
					Math.min(input.cpuCount, Math.floor(heapBudgetMb / 1280) - 1),
				);
	const heapMb = Math.min(
		3072,
		Math.floor(workerBudgetMb / (vitestMaxWorkers + 1)),
	);
	const turboConcurrencyInput: Parameters<typeof computeTurboConcurrency>[0] = {
		limitMb: input.limitMb,
		cpuCount: input.cpuCount,
		vitestMaxWorkers,
		heapMb,
	};
	if (input.recentPeakMb !== undefined) {
		turboConcurrencyInput.recentPeakMb = input.recentPeakMb;
	}
	const turboConcurrency = computeTurboConcurrency(turboConcurrencyInput);
	return {
		heapMb,
		turboConcurrency,
		vitestMaxWorkers,
	};
}
