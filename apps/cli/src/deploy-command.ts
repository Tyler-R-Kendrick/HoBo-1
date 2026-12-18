import type { CredentialResolver, Outcome } from "@hobo/cd-core";
import type { CommandModule, CommandResult } from "@hobo/commands";
import { HostingTransitionPhase } from "@hobo/control-plane";
import { checkHash } from "./_generated/cue/controller/parse.js";
import {
	type CdDeployHost,
	cdDeployUsage,
	matchCdSubcommand,
	runCdDeploySubcommand,
} from "./cd-deploy.js";
import { cdFlagsOf, cdRefused, cdUsage, parseCdFormat } from "./cd-render.js";
import { topologyFilesOf } from "./cd-topology.js";
import { defaultHoboHome } from "./hobo-home.js";
import type { createProductionHostingExecution } from "./hosting-execution.js";
import { isJsonString, type JsonObject } from "./json.js";

export type OpenedCdHost = Readonly<{
	host: CdDeployHost;
	close(): Promise<void>;
}>;

export type CdHostOpener = (
	input: Readonly<{
		simulate: boolean;
		cwd: string;
		env: Readonly<Record<string, string | undefined>>;
		home: string;
		topologyFiles?: readonly string[];
		credentials?: CredentialResolver;
	}>,
) => Promise<Outcome<OpenedCdHost>>;

export interface DeployCommandDeps {
	readonly hosting?:
		| ReturnType<typeof createProductionHostingExecution>
		| undefined;
	readonly env?: NodeJS.ProcessEnv;
	readonly hoboHome?: string;
	readonly openCd?: CdHostOpener;
	readonly remoteOwner?: boolean;
	readonly credentialsFor?: (cwd: string) => CredentialResolver;
}

export function cdTopologyFiles(
	args: readonly string[],
	flags: JsonObject,
	env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
	const files = [...topologyFilesOf(flags, env)];
	const module = flags.file;
	if (
		args[0] === "pipeline" &&
		args[1] === "apply" &&
		isJsonString(module) &&
		!module.trim().endsWith(".json")
	)
		files.push(module.trim());
	return [...new Set(files)];
}

export const openDefaultCdHost: CdHostOpener = async (input) => {
	const { openCdRuntime } = await import("./cd-runtime.js");
	const { withOwnerJournalFleet } = await import("./cd-owner-journal.js");
	const journal = await withOwnerJournalFleet(input.env, input.cwd);
	const runtime = await openCdRuntime({
		env: journal.env,
		...(journal.readSecret !== undefined
			? { readSecret: journal.readSecret }
			: undefined),
		home: input.home,
		cwd: input.cwd,
		simulate: input.simulate,
		...(input.topologyFiles
			? { topologyFiles: input.topologyFiles }
			: undefined),
		...(input.credentials !== undefined
			? { credentials: input.credentials }
			: undefined),
	});
	if (!runtime.ok) return runtime;
	return {
		ok: true,
		value: {
			host: {
				...runtime.value.host,
				async enrollYard(request, review) {
					const { runYardEnrollment } = await import("./cd-yard-enrollment.js");
					return runYardEnrollment(
						runtime.value,
						input.home,
						{
							cwd: input.cwd,
							env: input.env,
							...(input.credentials && { credentials: input.credentials }),
						},
						request,
						review,
					);
				},
				async inspectYard(camp, releaseId, memberKey) {
					const { inspectYard } = await import("./cd-yard-inspect.js");
					return inspectYard(
						runtime.value,
						input.home,
						camp,
						releaseId,
						memberKey,
						input.env.HOBO_STATION,
					);
				},
			},
			close: runtime.value.close,
		},
	};
};

export function isSimulate(flags: JsonObject): boolean {
	return flags.simulate === true || flags.simulate === "true";
}

async function hostingSubcommand(
	deps: DeployCommandDeps,
	args: readonly string[],
): Promise<CommandResult> {
	const deploymentId = args[1];
	if (!deps.hosting || !deploymentId)
		return {
			ok: false,
			status: "rejected",
			code: "HOBO_HOSTING_NOT_CONFIGURED",
			message:
				"hosting supervision requires an authenticated configured runtime and deployment ID",
			remediation: [
				"hobo deploy hosting-status <deployment-id> (with a production hosting runtime)",
			],
		};
	const sub = args[0];
	const state =
		sub === "hosting-status"
			? await deps.hosting.status(deploymentId)
			: sub === "hosting-resume"
				? await deps.hosting.resumeDeployment(deploymentId)
				: sub === "hosting-cancel"
					? await deps.hosting.cancel(deploymentId)
					: sub === "hosting-resume-mutation"
						? await deps.hosting.resumeMutation(deploymentId)
						: undefined;
	if (!state)
		return {
			ok: false,
			status: "rejected",
			code: "HOBO_HOSTING_UNKNOWN",
			message: "unknown hosting deployment or subcommand",
			remediation: [
				"hobo deploy hosting-status|hosting-resume|hosting-cancel|hosting-resume-mutation <deployment-id>",
			],
		};
	return {
		ok: true,
		status: "ok",
		code: "HOBO_HOSTING_STATUS",
		message: HostingTransitionPhase[state.phase],
		data: {
			deploymentId,
			transitionId: state.plan?.transitionId,
			phase: HostingTransitionPhase[state.phase],
			version: state.version,
			reservationId: state.reservationId,
			nextObservationAtMs: state.operation?.nextObservationAtMs,
			blockedReason: state.blockedReason,
		},
	};
}

function validEnrollment(args: readonly string[]) {
	return (
		(args.length === 1 || args.length === 2) &&
		(args[0] === "restore" || checkHash(args[0]).ok) &&
		(args.length === 1 || checkHash(args[1]).ok)
	);
}

export function createDeployCommand(
	deps: DeployCommandDeps = {},
): CommandModule {
	return {
		run: async ({ args, flags, context }) => {
			if (args[0]?.startsWith("hosting-")) return hostingSubcommand(deps, args);
			const f = cdFlagsOf(flags);
			if (args.length === 0 || args[0] === "help" || f.help === true)
				return {
					ok: true,
					status: "ok",
					code: "HOBO_DEPLOY_HELP",
					message: [
						"hobo deploy <subcommand> [--format json|text] [--simulate]",
						...cdDeployUsage(),
					].join("\n"),
					remediation: [...cdDeployUsage()],
					data: { command: "deploy", subcommands: [...cdDeployUsage()] },
				};
			const env = deps.env ?? process.env;
			const simulate = isSimulate(f);
			const format = parseCdFormat(f);
			const cwd = (isJsonString(f.cwd) && f.cwd) || context.cwd;
			const match = matchCdSubcommand(args);
			const enroll = match?.name === "camp enroll";
			const inspect = match?.name === "camp show" && match.rest.length > 1;
			const topologyFiles = cdTopologyFiles(args, f, env);
			if (
				(enroll || inspect) &&
				((enroll ? !validEnrollment(match.rest) : match.rest.length !== 3) ||
					deps.remoteOwner ||
					!format.ok ||
					simulate ||
					env.HOBO_AGENT_ID ||
					f.yard !== undefined ||
					topologyFiles.length ||
					env.HOBO_CD_APPLICATION_TARGETS ||
					env.HOBO_CD_KUBE_FLEET)
			)
				return cdUsage({
					code: "HOBO_DEPLOY_USAGE",
					subcommand: match.name,
					message:
						"Use the local owner host without simulation, agents or topology overrides.",
					usage: [
						enroll
							? "hobo deploy camp enroll <release-id|restore> [<review-digest>]"
							: "hobo deploy camp show <camp> <release-id> <member>",
					],
				});
			const opened = await (deps.openCd ?? openDefaultCdHost)({
				simulate,
				cwd,
				env,
				home: deps.hoboHome ?? defaultHoboHome(env),
				topologyFiles,
				...(deps.credentialsFor !== undefined
					? { credentials: deps.credentialsFor(cwd) }
					: undefined),
			});
			if (!opened.ok)
				return cdRefused({
					reasons: opened.reasons,
					subcommand: enroll || inspect ? match.name : args.join(" "),
					format: format.ok ? format.format : "text",
				});
			try {
				return await runCdDeploySubcommand(opened.value.host, args, f);
			} finally {
				await opened.value.close();
			}
		},
	};
}
