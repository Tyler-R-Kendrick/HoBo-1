import * as Effect from "effect/Effect";
import {
	VercelAlias,
	VercelProject,
	type VercelRuntimeKind,
	VercelServiceDeployment,
} from "./provider.js";

export interface VercelServiceStackInput {
	readonly projectId: string;
	readonly projectName: string;
	readonly serviceName: string;
	readonly artifactDigest: string;
	readonly domain: string;
	readonly runtime?: VercelRuntimeKind;
	readonly regions?: readonly string[];
	readonly credentialConfigKey?: string;
	readonly credentialLocator?: string;
}

export function declareVercelServiceStack(input: VercelServiceStackInput) {
	return Effect.gen(function* () {
		const project = yield* VercelProject(input.projectId, {
			name: input.projectName,
			gitLink: "disabled",
			...(input.regions !== undefined ? { regions: input.regions } : undefined),
			...(input.credentialConfigKey !== undefined
				? { credentialConfigKey: input.credentialConfigKey }
				: undefined),
			...(input.credentialLocator !== undefined
				? { credentialLocator: input.credentialLocator }
				: undefined),
		});
		const deployment = yield* VercelServiceDeployment(
			`${input.projectId}-deploy`,
			{
				projectId: project.projectId,
				serviceName: input.serviceName,
				artifactDigest: input.artifactDigest,
				...(input.runtime !== undefined
					? { runtime: input.runtime }
					: undefined),
				...(input.regions !== undefined
					? { regions: input.regions }
					: undefined),
				...(input.credentialConfigKey !== undefined
					? { credentialConfigKey: input.credentialConfigKey }
					: undefined),
				...(input.credentialLocator !== undefined
					? { credentialLocator: input.credentialLocator }
					: undefined),
			},
		);
		const alias = yield* VercelAlias(`${input.projectId}-alias`, {
			deploymentId: deployment.deploymentId,
			domain: input.domain,
			...(input.credentialConfigKey !== undefined
				? { credentialConfigKey: input.credentialConfigKey }
				: undefined),
			...(input.credentialLocator !== undefined
				? { credentialLocator: input.credentialLocator }
				: undefined),
		});
		return {
			provider: "vercel" as const,
			gitLink: project.gitLink,
			projectId: project.projectId,
			deploymentId: deployment.deploymentId,
			url: alias.url,
		};
	});
}
