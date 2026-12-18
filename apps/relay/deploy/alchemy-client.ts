import { BUNDLED_SECRET_STORE_BINDING_FILE } from "@hobo/secrets-claim-adapters";
import type { VercelCloudApiClient } from "@hobo/yard-vercel/provider";
import { z } from "zod";
import {
	createReleaseJournal,
	createVercelReleaseProvider,
	deployVercelSource,
	type PinnedGitSource,
	promoteVerifiedRelease,
	RELAY_BUILD_SETTINGS,
	readBoundedJsonResponse,
	readRelaySource,
	resolveVercelProject,
	VercelProjectMissing,
} from "../src/ship/index.js";
import type { RelayOwnerCredentials } from "./owner-credentials.js";
import { RELAY_PLACEMENT } from "./yard.js";

const CREATED_PROJECT = z.object({
	id: z.string().regex(/^prj_[A-Za-z0-9]+$/u),
});

export class RelayAlchemyDeployError extends Error {
	constructor(
		readonly code:
			| "HOBO_RELAY_COMMIT_INVALID"
			| "HOBO_RELAY_PROJECT_UNAVAILABLE"
			| "HOBO_RELAY_DEPLOY_NOT_READY"
			| "HOBO_RELAY_PROMOTION_FAILED"
			| "HOBO_RELAY_ALIAS_UNSUPPORTED",
		message: string,
	) {
		super(message);
		this.name = "RelayAlchemyDeployError";
	}
}

export interface RelayAlchemyClientOptions {
	readonly cwd: string;
	readonly home: string;
	readonly credentials: () => Promise<RelayOwnerCredentials>;
	readonly fetch?: typeof fetch;
	readonly source?: (cwd: string, commit: string) => PinnedGitSource;
	readonly now?: () => number;
	readonly sleep?: (ms: number) => Promise<void>;
	readonly budgetMs?: number;
	readonly pollMs?: number;
}

export function createRelayVercelClient(
	options: RelayAlchemyClientOptions,
): VercelCloudApiClient {
	const http = options.fetch ?? fetch;
	const now = options.now ?? Date.now;
	const sleep =
		options.sleep ??
		((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	const readSource = options.source ?? readRelaySource;

	async function projectId(name: string): Promise<string> {
		const { token, teamId } = await options.credentials();
		try {
			return await resolveVercelProject({ token, teamId, name, fetch: http });
		} catch (error) {
			if (!(error instanceof VercelProjectMissing)) throw error;
			const response = await http(
				`https://api.vercel.com/v9/projects?teamId=${encodeURIComponent(teamId)}`,
				{
					method: "POST",
					headers: {
						Authorization: `Bearer ${token}`,
						"Content-Type": "application/json",
					},
					body: JSON.stringify({ name }),
					redirect: "error",
				},
			);
			const created = response.ok
				? CREATED_PROJECT.safeParse(
						await readBoundedJsonResponse(response).catch(() => undefined),
					)
				: await response.body?.cancel().catch(() => undefined);
			const id = created?.success === true ? created.data.id : undefined;
			if (id === undefined)
				throw new RelayAlchemyDeployError(
					"HOBO_RELAY_PROJECT_UNAVAILABLE",
					`Vercel neither found nor created the ${name} project.`,
				);
			return id;
		}
	}

	return {
		async upsertProject(input) {
			return { projectId: await projectId(input.name) };
		},
		async deleteProject() {},
		async deployService(input) {
			if (!/^[0-9a-f]{40}$/u.test(input.artifactDigest))
				throw new RelayAlchemyDeployError(
					"HOBO_RELAY_COMMIT_INVALID",
					"The relay deploys a full 40-character commit SHA.",
				);
			const commit = input.artifactDigest;
			const { token, teamId, binding } = await options.credentials();
			const deadline = now() + (options.budgetMs ?? 40 * 60_000);
			const source = readSource(options.cwd, commit);
			const deployment = await deployVercelSource({
				token,
				teamId,
				project: input.projectId,
				name: input.serviceName,
				repository: RELAY_PLACEMENT.repository,
				ref: commit,
				rootDirectory: RELAY_PLACEMENT.rootDirectory,
				source:
					input.target === "production"
						? {
								...source,
								files: [
									...source.files,
									{
										path: `${RELAY_PLACEMENT.rootDirectory}/${BUNDLED_SECRET_STORE_BINDING_FILE}`,
										mode: "100644",
										content: Buffer.from(binding),
									},
								],
							}
						: source,
				target: input.target,
				buildSettings: RELAY_BUILD_SETTINGS,
				deadline,
				fetch: http,
			});
			const provider = createVercelReleaseProvider({
				token,
				teamId,
				projectId: input.projectId,
				productionOrigin: RELAY_PLACEMENT.productionOrigin,
				fetch: http,
			});
			let state = await provider.sourceState(
				deployment.id,
				commit,
				input.target,
			);
			while (
				state !== "READY" &&
				state !== "ERROR" &&
				state !== "CANCELED" &&
				now() < deadline
			) {
				await sleep(options.pollMs ?? 10_000);
				state = await provider.sourceState(deployment.id, commit, input.target);
			}
			if (state !== "READY")
				throw new RelayAlchemyDeployError(
					"HOBO_RELAY_DEPLOY_NOT_READY",
					`The relay ${input.target} deployment ${deployment.id} ended ${state}.`,
				);
			if (input.target === "production") {
				const release = await promoteVerifiedRelease({
					provider,
					journal: createReleaseJournal(
						options.home,
						input.projectId,
						deployment.id,
					),
					deploymentId: deployment.id,
					commit,
					deadline,
				});
				if (!release.ok)
					throw new RelayAlchemyDeployError(
						"HOBO_RELAY_PROMOTION_FAILED",
						`The verified promotion of ${deployment.id} failed (${release.code}${release.rolledBack ? ", rolled back" : ""}).`,
					);
			}
			return {
				deploymentId: deployment.id,
				url: deployment.url,
				state: "READY" as const,
			};
		},
		async deleteDeployment() {},
		async assignAlias() {
			throw new RelayAlchemyDeployError(
				"HOBO_RELAY_ALIAS_UNSUPPORTED",
				"The relay's production origin moves only by verified promotion.",
			);
		},
		async removeAlias() {},
	};
}
