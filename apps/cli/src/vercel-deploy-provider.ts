import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
	afterConflict,
	type CreateDeploymentInput,
	type CreateGitDeploymentInput,
	createVercelClient,
	isProjectNotFound,
	normalizeVercelTeamId,
	VercelApiError,
	type VercelClient,
	type VercelDeploymentFile,
	type VercelDeploymentResult,
	type VercelFetch,
	type VercelPlannedRequest,
	type VercelProjectEnvResult,
	type VercelProjectResult,
	vercelEnvCreateRequest,
	vercelEnvListRequest,
	vercelGitDeploymentRequest,
} from "@hobo/cloud-vercel/deployment-client";
import type {
	IacDiff,
	IacDriftReport,
	IacOutputs,
	IacProgram,
	IacProvider,
} from "@hobo/control-plane";
import { isJsonString } from "./json.js";

function defaultTemplateDir(): string {
	const here = dirname(fileURLToPath(import.meta.url));
	return join(here, "..", "fixtures", "deploy", "vercel");
}

function readVercelFileTree(rootDir: string): VercelDeploymentFile[] {
	const files: VercelDeploymentFile[] = [];
	const walk = (dir: string): void => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				walk(full);
				continue;
			}
			if (!entry.isFile()) {
				continue;
			}
			files.push({
				file: relative(rootDir, full).split("\\").join("/"),
				data: readFileSync(full).toString("base64"),
				encoding: "base64",
			});
		}
	};
	walk(rootDir);
	files.sort((a, b) => a.file.localeCompare(b.file));
	return files;
}

export interface VercelGitArtifact {
	readonly org: string;
	readonly repo: string;

	readonly ref: string;

	readonly sha?: string;

	readonly rootDirectory?: string;
}

export interface VercelGitRequestPlan {
	readonly project: string;
	readonly scope: string;
	readonly target: "preview" | "production";
	readonly createMissingProject: boolean;

	readonly configuration: readonly string[];

	readonly requests: readonly (VercelPlannedRequest & {
		readonly when: string;
	})[];
}

export interface VercelDeployProviderOptions {
	readonly fixtureArtifact?: true;

	readonly gitArtifact?: VercelGitArtifact;

	readonly configuration?: Readonly<Record<string, string>>;

	readonly createMissingProject?: boolean;
	readonly stageProduction?: boolean;

	readonly token: string;

	readonly fetch?: VercelFetch;

	readonly projectName?: string;

	readonly teamId?: string;

	readonly templateDir?: string;

	readonly target?: string;
}

interface GitDeployment {
	readonly project: string;
	readonly target: "preview" | "production";
	readonly createMissingProject: boolean;
	readonly configuration: Readonly<Record<string, string>>;
	readonly request: CreateGitDeploymentInput;
}

function gitDeploymentOf(
	options: Omit<VercelDeployProviderOptions, "token" | "fetch">,
	artifact: VercelGitArtifact,
): GitDeployment {
	if (options.fixtureArtifact === true)
		throw new TypeError(
			"createVercelDeployProvider: choose fixtureArtifact or gitArtifact, not both",
		);
	if (options.templateDir !== undefined)
		throw new TypeError(
			"createVercelDeployProvider: templateDir is the fixture path's; a git artifact deploys a commit",
		);
	const project = options.projectName;
	if (project === undefined || project === "")
		throw new TypeError(
			"createVercelDeployProvider: a git artifact needs an explicit projectName",
		);
	const asked = options.target ?? "preview";
	if (asked !== "preview" && asked !== "production")
		throw new TypeError(
			'createVercelDeployProvider: a git artifact deploys to "preview" (the default) or "production"',
		);
	return {
		project,
		target: asked,
		createMissingProject: options.createMissingProject ?? true,
		configuration: options.configuration ?? {},
		request: {
			name: project,
			project,
			gitSource: {
				type: "github",
				org: artifact.org,
				repo: artifact.repo,
				ref: artifact.ref,
				...(artifact.sha !== undefined ? { sha: artifact.sha } : undefined),
			},

			...(asked === "production" ? { target: asked } : undefined),
			...(asked === "production" && options.stageProduction === true
				? { autoAssignCustomDomains: false as const }
				: undefined),
			...(artifact.rootDirectory !== undefined
				? { projectSettings: { rootDirectory: artifact.rootDirectory } }
				: undefined),
		},
	};
}

export function planVercelGitDeployment(
	options: Omit<VercelDeployProviderOptions, "token" | "fetch">,
): VercelGitRequestPlan {
	if (options.gitArtifact === undefined)
		throw new TypeError("planVercelGitDeployment: gitArtifact is required");
	const git = gitDeploymentOf(options, options.gitArtifact);
	const teamId = normalizeVercelTeamId(options.teamId);
	const names = Object.keys(git.configuration).sort();
	return {
		project: git.project,
		scope: teamId ?? "token-default",
		target: git.target,
		createMissingProject: git.createMissingProject,
		configuration: names,
		requests: [
			...(names.length > 0
				? [
						{
							...vercelEnvListRequest(git.project, teamId),
							when: "always: read what the project holds, before any write",
						},
					]
				: []),
			...names.map((key) => ({
				...vercelEnvCreateRequest(
					{
						project: git.project,
						target: git.target,
						key,
						value: git.configuration[key] ?? "",
					},
					teamId,
				),
				when: `only if ${key} is not set for ${git.target}; a plain ${git.target}-only value that differs is edited instead, and one already as asked is left alone`,
			})),
			{
				...vercelGitDeploymentRequest(git.request, teamId),
				when: "always: one deployment, built by Vercel from the commit",
			},
		],
	};
}

async function deployCreatingProject(
	client: VercelClient,
	request: CreateDeploymentInput | CreateGitDeploymentInput,
	projectName: string,
	createMissing: boolean,
): Promise<{
	readonly result: VercelDeploymentResult;
	readonly projectCreated: boolean;
}> {
	try {
		return {
			result: await client.createDeployment(request),
			projectCreated: false,
		};
	} catch (error) {
		if (
			!createMissing ||
			!(error instanceof Error) ||
			!isProjectNotFound(error)
		)
			throw error;

		const project = await client.createProject(projectName);

		try {
			return {
				result: await client.createDeployment(request),
				projectCreated: project.created,
			};
		} catch (retryError) {
			if (project.created || !(retryError instanceof VercelApiError)) {
				throw retryError;
			}
			throw afterConflict(retryError, project);
		}
	}
}

async function configureCreatingProject(
	client: VercelClient,
	git: GitDeployment,
): Promise<{
	readonly env: VercelProjectEnvResult;
	readonly project: VercelProjectResult | undefined;
}> {
	const input = {
		project: git.project,
		target: git.target,
		variables: git.configuration,
	};
	try {
		return { env: await client.setProjectEnv(input), project: undefined };
	} catch (error) {
		if (
			!git.createMissingProject ||
			!(error instanceof Error) ||
			!isProjectNotFound(error)
		)
			throw error;
		const project = await client.createProject(git.project);
		try {
			return { env: await client.setProjectEnv(input), project };
		} catch (retryError) {
			if (project.created || !(retryError instanceof VercelApiError)) {
				throw retryError;
			}
			throw afterConflict(retryError, project);
		}
	}
}

export function createVercelDeployProvider(
	options: VercelDeployProviderOptions,
): IacProvider {
	const git =
		options.gitArtifact !== undefined
			? gitDeploymentOf(options, options.gitArtifact)
			: undefined;
	if (git === undefined && options.configuration !== undefined)
		throw new TypeError(
			"createVercelDeployProvider: configuration is set before a git deployment; the fixture path sets none",
		);
	const projectName =
		git?.project ?? options.projectName ?? "hobo-hello-bindle";
	const target = git?.target ?? options.target ?? "production";
	const templateDir = options.templateDir ?? defaultTemplateDir();
	const teamId = normalizeVercelTeamId(options.teamId);
	const scope = teamId ?? "token-default";
	const client = createVercelClient({
		token: options.token,
		...(options.fetch !== undefined ? { fetch: options.fetch } : undefined),
		...(teamId !== undefined ? { teamId } : undefined),
	});

	const byDeployment = new Map<string, IacOutputs>();

	return {
		id: `vercel-deploy:${projectName}`,
		async preview(_program: IacProgram): Promise<IacDiff> {
			if (git !== undefined) {
				const { gitSource } = git.request;
				const names = Object.keys(git.configuration);
				return {
					summary: `vercel deploy ${projectName} target=${target} git=${gitSource.org}/${gitSource.repo}@${gitSource.sha ?? gitSource.ref} (${names.length} settings) [dry-run; live call cred-gated]`,
					changes: names.length + 1,
				};
			}
			const files = readVercelFileTree(templateDir);
			return {
				summary: `vercel deploy ${projectName} target=${target} (${files.length} files) [dry-run; live call cred-gated]`,
				changes: files.length,
			};
		},
		async apply(program: IacProgram): Promise<IacOutputs> {
			if (git !== undefined) {
				const cached = byDeployment.get(program.deploymentId);
				if (cached !== undefined) return cached;

				const configured = await configureCreatingProject(client, git);
				const deployed = await deployCreatingProject(
					client,
					git.request,
					projectName,
					git.createMissingProject,
				);
				const { gitSource } = git.request;
				const outputs: IacOutputs = {
					url: deployed.result.url,
					deploymentId: deployed.result.id,
					provider: "vercel",
					target,
					projectCreated: String(
						deployed.projectCreated || configured.project?.created === true,
					),
					scope,
					artifact: "git",
					gitRepository: `${gitSource.org}/${gitSource.repo}`,
					gitRef: gitSource.ref,
					gitSha: gitSource.sha ?? "",
					configCreated: configured.env.created.join(","),
					configUpdated: configured.env.updated.join(","),
					configUnchanged: configured.env.unchanged.join(","),
				};
				byDeployment.set(program.deploymentId, outputs);
				return outputs;
			}
			if (options.fixtureArtifact !== true)
				throw new Error(
					"fixture deploy requires explicit fixtureArtifact:true; production hosting requires the approved resolver artifact",
				);
			const cached = byDeployment.get(program.deploymentId);
			if (cached !== undefined) {
				return cached;
			}
			const files = readVercelFileTree(templateDir);
			const request = { name: projectName, files, target };
			const { result, projectCreated } = await deployCreatingProject(
				client,
				request,
				projectName,
				true,
			);
			const outputs: IacOutputs = {
				url: result.url,
				deploymentId: result.id,
				provider: "vercel",
				target,
				projectCreated: String(projectCreated),
				scope,
			};
			byDeployment.set(program.deploymentId, outputs);
			return outputs;
		},
		async destroy(program: IacProgram): Promise<void> {
			const receipt = byDeployment.get(program.deploymentId);
			if (
				!receipt ||
				!isJsonString(receipt.deploymentId) ||
				!receipt.deploymentId
			)
				throw new Error(
					"fixture teardown requires its original provider-minted deployment receipt; use the durable resolver path after restart",
				);
			await client.deleteDeployment(receipt.deploymentId);
			byDeployment.delete(program.deploymentId);
		},
		async refresh(program: IacProgram): Promise<IacDriftReport> {
			const receipt = byDeployment.get(program.deploymentId);
			if (
				!receipt ||
				!isJsonString(receipt.deploymentId) ||
				!receipt.deploymentId
			)
				return { drift: true, observed: { contentVerified: "false" } };
			const observed = await client.getDeployment(receipt.deploymentId);
			return {
				drift: true,
				observed: {
					exists: String(observed !== undefined),
					contentVerified: "false",
					...(observed
						? {
								deploymentId: observed.id,
								readyState: observed.readyState ?? "unknown",
							}
						: undefined),
				},
			};
		},
	};
}
