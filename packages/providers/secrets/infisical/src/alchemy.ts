import * as Infisical from "@alchemy.run/infisical";
import { parseYardStage } from "@hobo/yards";
import * as AlchemySecrets from "alchemy/Secrets";

export interface HoboInfisicalSecretsOptions {
	readonly project: string;
	readonly path?: string;
	readonly recursive?: boolean;
	readonly includeImports?: boolean;
	readonly stageEnvironmentMap?: Readonly<Record<string, string>>;
}

export function mapStageToInfisicalEnvironment(
	stage: string,
	overrides?: Readonly<Record<string, string>>,
): string {
	const valid = parseYardStage(stage);
	if (overrides !== undefined && Object.hasOwn(overrides, valid)) {
		const mapped = overrides[valid];
		if (mapped !== undefined && mapped.length > 0) return mapped;
	}
	if (valid === "prod" || valid === "production") return "prod";
	if (valid === "staging" || valid === "stage") return "staging";
	return "dev";
}

export function createHoboInfisicalSecrets(
	options: HoboInfisicalSecretsOptions,
): readonly AlchemySecrets.SecretsEntry[] {
	const infisicalEntry = Infisical.Secrets(({ stage }) => ({
		project: options.project,
		environment: mapStageToInfisicalEnvironment(
			stage,
			options.stageEnvironmentMap,
		),
		path: options.path ?? "/",
		recursive: options.recursive ?? false,
		includeImports: options.includeImports ?? true,
	}));
	return [AlchemySecrets.ProcessEnv({ disabled: true }), infisicalEntry];
}

export { Infisical };
