import * as Doppler from "@alchemy.run/doppler";
import { parseYardStage } from "@hobo/yards";
import * as AlchemySecrets from "alchemy/Secrets";

export interface HoboDopplerSecretsOptions {
	readonly project: string;
	readonly stageConfigMap?: Readonly<Record<string, string>>;
}

export function mapStageToDopplerConfig(
	stage: string,
	overrides?: Readonly<Record<string, string>>,
): string {
	const valid = parseYardStage(stage);
	if (overrides !== undefined && Object.hasOwn(overrides, valid)) {
		const mapped = overrides[valid];
		if (mapped !== undefined && mapped.length > 0) return mapped;
	}
	if (valid === "prod" || valid === "production") return "prd";
	if (valid === "staging" || valid === "stage") return "stg";
	return "dev";
}

export function createHoboDopplerSecrets(
	options: HoboDopplerSecretsOptions,
): readonly AlchemySecrets.SecretsEntry[] {
	const dopplerEntry = Doppler.Secrets(({ stage }) => ({
		project: options.project,
		config: mapStageToDopplerConfig(stage, options.stageConfigMap),
	}));
	return [AlchemySecrets.ProcessEnv({ disabled: true }), dopplerEntry];
}

export { Doppler };
