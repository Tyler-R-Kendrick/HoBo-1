const YARD_STAGE_PATTERN = /^[a-z0-9][-_a-z0-9]*$/u;

export class YardStageError extends Error {
	readonly code = "YARD_STAGE_INVALID";
	readonly stage: string;

	constructor(stage: string) {
		super(`invalid stage name: ${stage}`);
		this.name = "YardStageError";
		this.stage = stage;
	}
}

export function isYardStage(stage: string): boolean {
	return YARD_STAGE_PATTERN.test(stage);
}

export function parseYardStage(stage: string): string {
	if (!isYardStage(stage)) throw new YardStageError(stage);
	return stage;
}

export function isProductionYardStage(stage: string): boolean {
	const valid = parseYardStage(stage);
	return valid === "prod" || valid === "production";
}

export function selectDatabaseBranchForStage(
	stage: string,
	productionBranch = "main",
): string {
	const valid = parseYardStage(stage);
	if (isProductionYardStage(valid)) return productionBranch;
	return `preview-${valid}`;
}
