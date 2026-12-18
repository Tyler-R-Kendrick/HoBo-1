import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import {
	CD_DEPLOY_ENVIRONMENT,
	CD_PLACEMENT_YARDS,
	CD_STORE_COORDINATES_HANDOFF,
	cdConfigYard,
	cdJournalYard,
} from "@hobo/cd";
import {
	type CommandModule,
	type CommandResult,
	createLifecycleFamilyCommand,
	type YardRuntime,
} from "@hobo/commands";
import {
	createInProcessExecutor,
	createRegistryFromProviders,
	type Executor,
	type IacProgram,
	type IacProvider,
	type PlannerRegistry,
} from "@hobo/control-plane";
import type { TrustedVault } from "@hobo-labs/core";
import type { Yard } from "@hobo-labs/platform-sdk/orchestration";
import { relayServiceOf } from "@hobo-labs/platform-sdk/providers/vercel";
import type { ParsedCdVercelRevision } from "./_generated/cue/hobo/parse.js";
import { splitCdStagedOptions } from "./cd-staged-selection.js";
import {
	type CdPrebuiltDelivery,
	type CdPrebuiltDeps,
	createCdPrebuiltProvider,
} from "./cd-staged-vercel.js";
import { relayYardRegistryProvider } from "./ci-relay-delivery.js";
import {
	loadRelayJoinedYards,
	loadRelayYard,
	RelayPlacementRefusal,
	resolveRelayPlacement,
} from "./ci-relay-yard.js";

export {
	type CdPrebuiltDelivery,
	type CdPrebuiltDeps,
	CdPrebuiltRefusal,
	createCdPrebuiltProvider,
} from "./cd-staged-vercel.js";

// `hobo cd plan|up` place the CD project with this machine's providers plus
// the Yards `hobo cd up` makes for it (`@hobo/hobo-cd` `placement.ts`): the
// journal's fleet and the owner's config service. Neither is registered here,
// so a plan without them rejects `cd-journal` and `cd-config`.

export function withYardOfferings(
	base: PlannerRegistry,
	yards: readonly Yard[],
): PlannerRegistry {
	const extra = createRegistryFromProviders(
		yards.map((yard) => relayYardRegistryProvider(yard)),
	);
	return {
		get catalogHash() {
			return createHash("sha256")
				.update(base.catalogHash)
				.update("\0")
				.update(extra.catalogHash)
				.digest("hex");
		},
		definitions: () => [...base.definitions(), ...extra.definitions()],
		providers: () => [...new Set([...base.providers(), ...extra.providers()])],
		...(base.refresh !== undefined
			? { refresh: () => base.refresh?.() ?? Promise.resolve() }
			: undefined),
		...(base.held !== undefined
			? { held: () => base.held?.() ?? [] }
			: undefined),
	};
}

export function cdPlacementRuntime<R extends YardRuntime>(runtime: R): R {
	return {
		...runtime,
		registry: withYardOfferings(runtime.registry, CD_PLACEMENT_YARDS),
	};
}

const PREPARED_RESOURCES: ReadonlyMap<string, string> = new Map([
	[`yard:${cdJournalYard.name}`, "cd-journal"],
	[`yard:${cdConfigYard.name}`, "cd-config"],
]);

export function routePreparedPlacements(next: IacProvider): IacProvider {
	const prepared = (program: IacProgram) => {
		const resource = PREPARED_RESOURCES.get(program.provider);
		if (resource === undefined) return false;
		if (program.resourceId !== resource)
			throw new Error(
				`${program.resourceId} was not prepared for ${program.provider}`,
			);
		return true;
	};
	const outputs = (program: IacProgram) => ({
		provider: program.provider,
		realizedBy: "prepare",
	});
	return {
		id: next.id,
		preview: async (program) =>
			prepared(program)
				? {
						summary: `${program.resourceId} on ${program.provider}: made by hobo cd up's prepare step`,
						changes: 0,
					}
				: next.preview(program),
		apply: async (program) =>
			prepared(program) ? outputs(program) : next.apply(program),
		destroy: async (program) => {
			if (!prepared(program)) await next.destroy(program);
		},
		refresh: async (program) =>
			prepared(program)
				? { drift: false, observed: outputs(program) }
				: next.refresh(program),
	};
}

export function retainPreparedOnDown(next: Executor): Executor {
	const unexpected = async () => {
		throw new Error("resource was not prepared by hobo cd up");
	};
	const retained = createInProcessExecutor({
		iac: routePreparedPlacements({
			id: "cd-prepared-retention",
			preview: unexpected,
			apply: unexpected,
			destroy: unexpected,
			refresh: unexpected,
		}),
	});
	return {
		...next,
		run: (program, credential, options) =>
			program.action === "destroy" && PREPARED_RESOURCES.has(program.provider)
				? retained.run(program, credential, options)
				: next.run(program, credential, options),
	};
}

export function cdVercelDirFor(projectDir: string): string | undefined {
	for (const candidate of [
		projectDir,
		path.join(
			projectDir,
			"..",
			"..",
			"packages",
			"internal",
			"providers",
			"cd",
			"vercel",
		),
	])
		if (existsSync(path.join(candidate, "deploy", "yard.ts")))
			return path.resolve(candidate);
	return undefined;
}

export async function loadCdYards(
	dir: string,
): Promise<readonly Yard[] | undefined> {
	const yard = await loadRelayYard(dir);
	if (yard === undefined) return undefined;
	return [yard, ...(await loadRelayJoinedYards(dir, yard, "cdJunction"))];
}

export function yardsRegistry(yards: readonly Yard[]): PlannerRegistry {
	return createRegistryFromProviders(
		yards.map((yard) => relayYardRegistryProvider(yard)),
	);
}

function projectOf(input: Parameters<CommandModule["run"]>[0]): string {
	return input.context.projectDir ?? input.flags.cwd ?? input.context.cwd;
}

export function createCdPlanCommand<R extends YardRuntime>(
	runtime: R,
	planWith: (runtime: R) => CommandModule,
): CommandModule {
	return {
		implemented: true,
		async run(input) {
			const dir = cdVercelDirFor(projectOf(input));
			const yards = dir === undefined ? undefined : await loadCdYards(dir);
			if (yards === undefined)
				return planWith(cdPlacementRuntime(runtime)).run(input);
			input.emitProgress(
				`placing on CD's Yards: ${yards.map((yard) => yard.name).join(", ")}`,
			);
			return planWith({ ...runtime, registry: yardsRegistry(yards) }).run(
				input,
			);
		},
	};
}

function refusedUp(
	code: string,
	message: string,
	remediation: readonly string[],
): CommandResult {
	return {
		ok: false,
		status: "rejected",
		code,
		message,
		remediation,
		data: { command: "cd" },
	};
}

export const CD_UP_REFUSAL = Object.freeze({
	storeSessionRequired: "HOBO_CD_UP_STORE_SESSION_REQUIRED",
	buildRequired: "BUILD_REQUIRED",
	noDeployable: "HOBO_CD_UP_NO_DEPLOYABLE",
} as const);

function missingRevision(): CommandResult {
	return refusedUp(
		CD_UP_REFUSAL.buildRequired,
		"CD needs a completed production build staged upstream. A source checkout or preview cannot be promoted.",
		[
			"Supply --staged-deployment dpl_ID --staged-project prj_ID --staged-team team_ID --staged-sha SHA --from dpl_PREVIOUS (or --from none for the first deployment).",
		],
	);
}

type CdLifecycleSpec = Parameters<typeof createLifecycleFamilyCommand>[0];

export function createCdLifecycleCommand(
	spec: Omit<CdLifecycleSpec, "upWith"> & {
		prepare: NonNullable<CdLifecycleSpec["prepare"]>;
		upUnavailable?: () => CommandResult | undefined;
		upWith: (
			credentials: TrustedVault,
			revision: ParsedCdVercelRevision | undefined,
		) => CommandModule;
	},
): CommandModule {
	return {
		implemented: true,
		async run(input) {
			const selection = splitCdStagedOptions(input.args);
			if (!selection) return missingRevision();
			const { args, revision } = selection;
			return createLifecycleFamilyCommand({
				...spec,
				prepare: async (input) => {
					if (!input.whatIf) {
						const unavailable = spec.upUnavailable?.();
						if (unavailable) return { kind: "refused", result: unavailable };
						if (!revision && !input.handOff)
							return { kind: "refused", result: missingRevision() };
					}
					return spec.prepare(input);
				},
				upWith: (credentials) => spec.upWith(credentials, revision),
			}).run({ ...input, args });
		},
	};
}

export type CdVercelUpDeps<R extends YardRuntime> = Readonly<{
	credentials: TrustedVault;
	runtime: R;
	upWith: (runtime: R) => CommandModule;
	revision?: ParsedCdVercelRevision | undefined;
	prebuiltProvider?: (delivery: CdPrebuiltDelivery) => IacProvider;
	prebuilt?: CdPrebuiltDeps;
}>;

export function createCdVercelUpCommand<R extends YardRuntime>(
	deps: CdVercelUpDeps<R>,
): CommandModule {
	return {
		implemented: true,
		async run(input) {
			const dir = cdVercelDirFor(projectOf(input));
			const yards = dir === undefined ? undefined : await loadCdYards(dir);
			if (dir === undefined || yards === undefined)
				return refusedUp(
					CD_UP_REFUSAL.noDeployable,
					"HoBo.CD requires its Vercel placement Yard (deploy/yard.ts).",
					["Select the installed CD project and its Vercel Yard."],
				);
			const [cdYard, ...joined] = yards;
			if (cdYard === undefined)
				return refusedUp("HOBO_CD_UP_NO_YARD", "CD declares no Yard.", []);
			const service = relayServiceOf(cdYard);
			if (service === undefined)
				return refusedUp(
					"HOBO_CD_UP_YARD_PROVIDER",
					`Yard ${cdYard.name} does not supply the Vercel deployment client required for this CD project.`,
					[],
				);
			let placement: ReturnType<typeof resolveRelayPlacement>;
			try {
				placement = resolveRelayPlacement(
					cdYard,
					CD_DEPLOY_ENVIRONMENT,
					joined,
				);
			} catch (error) {
				if (error instanceof RelayPlacementRefusal)
					return refusedUp(error.code, error.message, []);
				throw error;
			}
			const [org, repo] = (placement.repository ?? "").split("/");
			if (
				placement.project === undefined ||
				org === undefined ||
				repo === undefined ||
				org === "" ||
				repo === ""
			)
				return refusedUp(
					"HOBO_CD_UP_NO_PROJECT",
					`CD's Yard ${placement.yard} names no Vercel project and repository to deploy.`,
					[
						"Declare project and repository in the Yard's properties (packages/internal/providers/cd/vercel/deploy/yard.ts).",
					],
				);
			const coordinates = deps.credentials.reveal(CD_STORE_COORDINATES_HANDOFF);
			if (coordinates === undefined)
				return refusedUp(
					CD_UP_REFUSAL.storeSessionRequired,
					"HoBo.CD requires an owner session to verify the staged store binding and never sets the coordinates as Vercel variables.",
					[
						"Run hobo cd up --hand-off with the owner's store session (HoBo MCP's choose_secret_store) on an Infisical store the run can sign in to.",
					],
				);
			const revision = deps.revision;
			if (!revision) return missingRevision();
			const teamId = deps.credentials.reveal("VERCEL_TEAM_ID");
			const token = deps.credentials.reveal("VERCEL_TOKEN");
			if (!teamId || teamId !== revision.teamId || !token)
				return refusedUp(
					"WRONG_TARGET",
					"The owner session does not match the selected Vercel team.",
					[],
				);
			const provider = (
				deps.prebuiltProvider ??
				((delivery: CdPrebuiltDelivery) =>
					createCdPrebuiltProvider(
						delivery,
						deps.prebuilt,
						service.createClient,
					))
			)({
				token,
				teamId,
				project: placement.project,
				revision,
				bindingDigest: createHash("sha256").update(coordinates).digest("hex"),
				store: deps.runtime.store,
				emit: input.emitProgress,
			});
			input.emitProgress(
				`Selected staged production deployment ${revision.deploymentId} on ${placement.project}`,
			);
			return deps
				.upWith({
					...deps.runtime,
					registry: yardsRegistry(yards),
					executor: createInProcessExecutor({
						iac: routePreparedPlacements(provider),
					}),
				})
				.run(input);
		},
	};
}
