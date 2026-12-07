import type { CollectionTarget } from "@hobo/bindles";
import { type DeviceClock, prepareVercelConnection } from "@hobo/cd";
import {
	hoboToolsDir,
	infisicalOwnerSession,
	machineRunner,
	type OwnerChannel,
	prepareGithubConnection,
	whichOnPath,
} from "@hobo/ci";
import { AWS_REGION_JURISDICTIONS, createAwsProvider } from "@hobo/cloud-aws";
import { createAzureProvider } from "@hobo/cloud-azure";
import { createDigitalOceanProvider } from "@hobo/cloud-digitalocean";
import { createGcpProvider, GCP_REGION_JURISDICTIONS } from "@hobo/cloud-gcp";
import { createHetznerProvider } from "@hobo/cloud-hetzner";
import { createHostingerProvider } from "@hobo/cloud-hostinger";
import { createKubernetesProvider } from "@hobo/cloud-kubernetes";
import { createLakebedProvider } from "@hobo/cloud-lakebed";
import {
	type CommandModule,
	createBuildCommand,
	createCollectCommand,
	createDevCommand,
	createDownCommand,
	createHoboCli,
	createLifecycleFamilyCommand,
	createPlanCommand,
	type DevRuntime,
	type HoboCli,
	type YardRuntime,
} from "@hobo/commands";
import type { SharedHostingBudgetAuthority } from "@hobo/control-plane";
import {
	REGION_JURISDICTIONS,
	type RegionJurisdictionCatalog,
	withRegionJurisdictions,
} from "@hobo/core";
import { createBlacksmithCatalogEntry } from "@hobo/runners-blacksmith";
import { createDepotCatalogEntry } from "@hobo/runners-depot";
import { createGithubRunnerCatalogEntry } from "@hobo/runners-github";
import { createAccessCommand } from "./access-command.js";
import {
	createAddCommand,
	installableProvidersFor,
	registerInstallable,
} from "./add-command.js";
import { createAttestCommand } from "./attest-command.js";
import { createAuthMdIdentityCommand } from "./auth-md-command.js";
import { normalizeComponentHostKind } from "./bare-metal-yard.js";
import { createBrokerCommand } from "./broker-command.js";
import { createBrokerAwareUpCommand } from "./broker-up-command.js";
import { createCanDeployCommand } from "./can-deploy-command.js";
import { defaultJournalProvisioners } from "./cd-journal-provisioners.js";
import {
	cdPlacementRuntime,
	createCdPlanCommand,
	createCdVercelUpCommand,
	retainPreparedOnDown,
} from "./cd-placement.js";
import { createCiCommand } from "./ci-command.js";
import { openBrowser } from "./ci-github-connect.js";
import { secretStoreOwnershipVerifier } from "./ci-secret-store.js";
import {
	createCiRelayPlanCommand,
	createCiRelayUpCommand,
} from "./ci-up-relay.js";
import { createClaimCommand } from "./claim-command.js";
import {
	createDefaultYardRuntime,
	deployEnvironment,
	resolveProjectCollectionTarget,
	resolveProjectDevRuntime,
	toRegistrableProvider,
} from "./compose.js";
import { createConnectionCommand } from "./connection-command.js";
import { createDeployCommand } from "./deploy-command.js";
import { createDerivativeCommand } from "./derivative-command.js";
import { createDoctorCommand } from "./doctor-command.js";
import { createDriftCommand } from "./drift-command.js";
import { createEraseCommand } from "./erase-command.js";
import { resolveCdProject, resolveCiProject } from "./family-projects.js";
import { createFeatureCommand } from "./feature-command.js";
import { createFleetCommand } from "./fleet-command.js";
import { createFleetRuntime } from "./fleet-runtime.js";
import { createGenerateCommand } from "./generate-command.js";
import type { createProductionHostingExecution } from "./hosting-execution.js";
import { createIdentityCommand } from "./identity-command.js";
import { createImportCommand } from "./import-command.js";
import { createIncidentCommand } from "./incident-command.js";
import { createInspectCommand } from "./inspect-command.js";
import { isJsonString } from "./json.js";
import { createLocalDeploymentDownCommand } from "./local-deployment.js";
import { createLocalProvider } from "./local-provider.js";
import { createBrokerAwareLoginCommand } from "./login-command.js";
import { createLogsCommand } from "./logs-command.js";
import { createMessagingCommand } from "./messaging-command.js";
import { createOfferCommand } from "./offer-command.js";
import type { OwnerStoreSessions } from "./owner-store-session.js";
import { createProviderCeremonyUp } from "./provider-ceremony.js";
import { createRecipesCommand } from "./recipes-command.js";
import { createRegistryCommand } from "./registry-command.js";
import type { RelayOwnerSessions } from "./relay-owner-session.js";
import { createReplayCommand } from "./replay-command.js";
import { createRunbookCommand } from "./runbook-command.js";
import {
	createCloudNativeRuntimeCatalogEntry,
	createLocalRuntimeCatalogEntry,
	createOciRuntimeCatalogEntry,
	createWasmRuntimeCatalogEntry,
} from "./runtime-catalog.js";
import { createSandboxCommand } from "./sandbox-command.js";
import { createSecretStoreProvider } from "./secret-store-providers.js";
import { createServeControlCommand } from "./serve-control-command.js";
import { createStationCommand } from "./station-command.js";
import { createTrailsCommand } from "./trails-command.js";
import { createVerifyCommand } from "./verify-command.js";
import { serveProjectOnLocalYard } from "./wasm-host.js";
import { createYardCommand } from "./yard-command.js";

export { removeOwnedDirsOnSignals } from "./owned-temp-dir.js";

export interface ComposedHoboCliOptions {
	readonly regionJurisdictions?: RegionJurisdictionCatalog;

	readonly ownerChannel?: OwnerChannel;
	readonly ownerSession?: Pick<
		OwnerStoreSessions,
		"credentials" | "status" | "entries" | "agentVault"
	>;
	readonly relaySessions?: RelayOwnerSessions;

	readonly clock?: DeviceClock;

	readonly hosting?: {
		readonly budgetId: string;
		readonly authority: SharedHostingBudgetAuthority;
		readonly supervisor: ReturnType<typeof createProductionHostingExecution>;
	};

	readonly yardRuntime?: YardRuntime;

	readonly requireRealExecution?: boolean;

	readonly authMdFetch?: typeof fetch;

	readonly devRuntime?: DevRuntime;

	readonly collectionTarget?: CollectionTarget;
}

registerInstallable("aws", () => toRegistrableProvider(createAwsProvider()));
registerInstallable("azure", () =>
	toRegistrableProvider(createAzureProvider()),
);
registerInstallable("gcp", () => toRegistrableProvider(createGcpProvider()));
registerInstallable("digitalocean", () =>
	toRegistrableProvider(createDigitalOceanProvider()),
);

registerInstallable("hetzner", () =>
	toRegistrableProvider(createHetznerProvider()),
);
registerInstallable("hostinger", () =>
	toRegistrableProvider(createHostingerProvider()),
);

registerInstallable("kubernetes", () =>
	toRegistrableProvider(createKubernetesProvider()),
);

registerInstallable(
	"lakebed",
	() => toRegistrableProvider(createLakebedProvider()),
	{ defaultHold: true },
);

registerInstallable("runner-github", () => createGithubRunnerCatalogEntry());

registerInstallable("runner-blacksmith", () => createBlacksmithCatalogEntry());

registerInstallable("runner-depot", () => createDepotCatalogEntry());

registerInstallable("infisical", () => createSecretStoreProvider("infisical"));
registerInstallable("bitwarden", () => createSecretStoreProvider("bitwarden"));
registerInstallable("1password", () => createSecretStoreProvider("1password"));

registerInstallable("local", () => createLocalProvider());

registerInstallable("runtime-local", () => createLocalRuntimeCatalogEntry());
registerInstallable("runtime-wasm", () => createWasmRuntimeCatalogEntry());
registerInstallable("runtime-oci", () => createOciRuntimeCatalogEntry());
registerInstallable("runtime-cloud-native", () =>
	createCloudNativeRuntimeCatalogEntry(),
);

export function ownerForFamily(
	owner: OwnerChannel | undefined,
	family: "ci" | "cd",
	cwd: string,
): OwnerChannel | undefined {
	if (!owner) return undefined;
	if (owner.bindScope) return owner.bindScope(family, cwd);
	const scoped = owner.forScope?.(family, cwd) ?? owner;
	return {
		...scoped,
		...(owner.vaultFor ? { vault: owner.vaultFor(family, cwd) } : undefined),
		...(owner.storeSettingsFor
			? { storeSettings: owner.storeSettingsFor(family, cwd) }
			: undefined),
	};
}

export function createComposedHoboCli(
	options: ComposedHoboCliOptions = {},
): HoboCli {
	const baseRuntime = options.yardRuntime ?? createDefaultYardRuntime();
	const runtime: YardRuntime = options.hosting
		? {
				...baseRuntime,
				hostingBudgetAuthority: options.hosting.authority,
				defaultHostingBudgetId: options.hosting.budgetId,
				hostingBudgetRequired: true,
				hostingExecution: options.hosting.supervisor.execution,
			}
		: baseRuntime;
	const explicitFixture =
		options.yardRuntime !== undefined && options.requireRealExecution !== true;
	const deployEnv = deployEnvironment();
	const cloudConfigured =
		options.hosting !== undefined ||
		deployEnv.HOBO_PULUMI_LIVE === "1" ||
		Boolean(
			(deployEnv.CLOUDFLARE_API_TOKEN && deployEnv.CLOUDFLARE_ACCOUNT_ID) ||
				deployEnv.VERCEL_TOKEN,
		);
	const deployRuntime =
		explicitFixture || cloudConfigured || runtime.deployment.kind === "cd"
			? runtime
			: undefined;

	const sandbox = createSandboxCommand();

	const add = createAddCommand({ runtime });

	const up = createProviderCeremonyUp(
		createBrokerAwareUpCommand({
			...(deployRuntime ? { runtime: deployRuntime } : undefined),
			persistentLocal: !explicitFixture,
			authMdFetch: options.authMdFetch ?? fetch,
		}),
		{ add, candidates: installableProvidersFor },
	);
	const down = createLocalDeploymentDownCommand(
		runtime.store,
		deployRuntime ? createDownCommand({ runtime: deployRuntime }) : undefined,
	);

	const cdUnavailableResult = (action: "up" | "down") => ({
		ok: false,
		status: "unavailable",
		code: "HOBO_CD_PREPARED_PLACEMENT_UNAVAILABLE",
		message: `hobo cd ${action} cannot safely manage prepared resources with this runtime.`,
		remediation: [
			"Use a runtime that can retain the CD journal and owner store during teardown.",
		],
	});
	const cdUnavailable = (action: "up" | "down"): CommandModule => ({
		implemented: true,
		run: async () => cdUnavailableResult(action),
	});
	const cdDownFallback =
		!deployRuntime ||
		deployRuntime.deployment.kind === "cd" ||
		deployRuntime.hostingExecution
			? cdUnavailable("down")
			: createDownCommand({
					runtime: {
						...cdPlacementRuntime(deployRuntime),
						executor: retainPreparedOnDown(deployRuntime.executor),
					},
				});
	const cdDown = createLocalDeploymentDownCommand(
		runtime.store,
		cdDownFallback,
	);

	const plan = createProviderCeremonyUp(createPlanCommand({ runtime }), {
		add,
		candidates: installableProvidersFor,
		interactive: false,
	});
	const familyOwner = (
		family: "ci" | "cd",
		cwd: string,
	): OwnerChannel | undefined =>
		ownerForFamily(options.ownerChannel, family, cwd);
	const ownerSession = options.ownerSession;
	const ci = createCiCommand({
		runtime,
		ownerFor: (cwd) => familyOwner("ci", cwd),
		ownerInfisicalSessionFor: (cwd) => {
			const ownerChannel = familyOwner("ci", cwd);
			if (!ownerChannel) return undefined;
			return async () => {
				const outcome = await infisicalOwnerSession({
					family: "ci",
					run: machineRunner(),
					which: (bin) => whichOnPath(bin),
					toolsDir: hoboToolsDir(),
					emit: () => undefined,
					interactive: false,
					owner: ownerChannel,
				});
				return outcome.kind === "session"
					? { ok: true, session: outcome.jwt }
					: outcome.kind === "refused"
						? { ok: false, code: outcome.code, message: outcome.message }
						: {
								ok: false,
								code: "HOBO_CI_INFISICAL_SIGN_IN",
								message: "Infisical's sign-in did not complete.",
							};
			};
		},
		...(ownerSession !== undefined
			? {
					ownerCredentials: (cwd: string) =>
						ownerSession.credentials(cwd, "ci"),
					fleetAgentVault: (cwd: string) => ownerSession.agentVault(cwd, "ci"),
					ownerEntries: (cwd: string) => ownerSession.entries(cwd, "ci"),
				}
			: undefined),
	});
	const deploy = createDeployCommand({
		hosting: options.hosting?.supervisor,
		...(options.ownerSession !== undefined
			? { credentialsFor: options.ownerSession.credentials }
			: undefined),
	});

	const cli = createHoboCli({
		commands: {
			ci: createLifecycleFamilyCommand({
				family: "ci",
				resolveProject: resolveCiProject,
				up,
				down,

				prepare: (input) => {
					const ciOwner = familyOwner("ci", input.run.context.cwd);
					return prepareGithubConnection(input, {
						runCommand: machineRunner(),
						cwd: input.run.context.cwd,
						...(ciOwner !== undefined ? { ownerChannel: ciOwner } : undefined),
						...(options.clock !== undefined
							? { now: options.clock.now, sleep: options.clock.sleep }
							: undefined),
						which: (bin) => whichOnPath(bin),
					});
				},

				plan: createCiRelayPlanCommand(runtime, plan),
				upWith: (credentials) => ({
					implemented: true,
					run: (input) => {
						const cdOwner = familyOwner("cd", input.context.cwd);
						const relayUpDeps: Parameters<typeof createCiRelayUpCommand>[2] = {
							...(ownerSession !== undefined
								? {
										owner: {
											credentials: (cwd: string) =>
												ownerSession.credentials(cwd, "ci"),
											entries: (cwd: string) => ownerSession.entries(cwd, "ci"),
										},
									}
								: undefined),
							...(cdOwner?.vault ? { ownerSession: cdOwner.vault } : undefined),
							...(cdOwner?.storeSettings
								? { ownerSettings: cdOwner.storeSettings }
								: undefined),
						};
						return createCiRelayUpCommand(credentials, up, relayUpDeps).run(
							input,
						);
					},
				}),
				status: ci,
				fallback: ci,
			}),

			cd: createLifecycleFamilyCommand({
				family: "cd",
				resolveProject: resolveCdProject,
				up,
				down: cdDown,

				plan: createCdPlanCommand(runtime, (placed) =>
					createProviderCeremonyUp(createPlanCommand({ runtime: placed }), {
						add,
						candidates: installableProvidersFor,
						interactive: false,
					}),
				),

				prepare: (input) => {
					if (
						!input.whatIf &&
						(runtime.deployment.kind === "cd" || runtime.hostingExecution)
					)
						return Promise.resolve({
							kind: "refused" as const,
							result: cdUnavailableResult("up"),
						});
					const cdOwner = familyOwner("cd", input.run.context.cwd);
					return prepareVercelConnection(input, {
						journalProvisioners: defaultJournalProvisioners(),
						runCommand: machineRunner(),
						cwd: input.run.context.cwd,
						...(cdOwner !== undefined ? { ownerChannel: cdOwner } : undefined),
						...(options.clock !== undefined
							? { now: options.clock.now, sleep: options.clock.sleep }
							: undefined),
						which: (bin) => whichOnPath(bin),
					});
				},
				upWith: (credentials) =>
					runtime.deployment.kind === "cd" || runtime.hostingExecution
						? cdUnavailable("up")
						: createCdVercelUpCommand({
								credentials,
								runtime,
								prebuilt: { env: process.env },
								upWith: (placed) =>
									createBrokerAwareUpCommand({
										runtime: placed,
										persistentLocal: !explicitFixture,
										authMdFetch: options.authMdFetch ?? fetch,
									}),
							}),
				fallback: deploy,
			}),
			fleet: createFleetCommand((progress) =>
				createFleetRuntime({ env: process.env, progress }),
			),
			build: createBuildCommand({ requireRealComponentize: true }),

			dev: createDevCommand(
				options.devRuntime !== undefined
					? { runtime: options.devRuntime }
					: {
							resolveRuntime: resolveProjectDevRuntime,
							serveProject: async ({ projectDir, port, emitProgress }) => {
								const hoboHome = process.env.HOBO_HOME;
								const hostEnv = process.env.HOBO_YARD_HOST;
								const serve = await serveProjectOnLocalYard({
									projectDir,
									...(port !== undefined ? { port } : undefined),
									...(isJsonString(hoboHome) && hoboHome.length > 0
										? { hoboHome }
										: undefined),
									...(hostEnv !== undefined
										? { componentHost: normalizeComponentHostKind(hostEnv) }
										: undefined),
									emitProgress,
								});
								return {
									primaryUrl: serve.primaryUrl,
									bindleName: serve.bindleName,
									campId: serve.campId,
									yardName: serve.yard.name,
									providerId: serve.yard.providerId,
									endpoints: serve.endpoints,
									exposedEndpoints: serve.exposedEndpoints,
									serviceDiscovery: serve.serviceDiscovery,
									bindleEnv: serve.bindleEnv,
									...(serve.namedEndpoints !== undefined
										? { namedEndpoints: serve.namedEndpoints }
										: undefined),
									...(serve.primaryNamedUrl !== undefined
										? { primaryNamedUrl: serve.primaryNamedUrl }
										: undefined),
									probe: serve.probe,
									close: serve.close,
									waitUntilStopped: serve.waitUntilStopped,
									componentHost: serve.componentHost,
								};
							},
						},
			),
			collect: createCollectCommand(
				options.collectionTarget !== undefined
					? { target: options.collectionTarget }
					: { resolveTarget: resolveProjectCollectionTarget },
			),
			plan,
			up,

			login: createBrokerAwareLoginCommand({
				fetchImpl: fetch,
				...(options.ownerChannel !== undefined
					? { relay: "owner-channel" as const }
					: options.relaySessions !== undefined
						? { relay: { sessions: options.relaySessions, openBrowser } }
						: undefined),
			}),

			connection: createConnectionCommand(),

			identity: createAuthMdIdentityCommand({
				fallback: createIdentityCommand(),
				fetchImpl: options.authMdFetch ?? fetch,
				store: runtime.store,
			}),

			trails: createTrailsCommand(),

			access: createAccessCommand(),

			feature: createFeatureCommand(),

			deploy,

			incident: createIncidentCommand(),
			down,
			doctor: createDoctorCommand(
				options.ownerSession !== undefined
					? { ownerSession: options.ownerSession.status }
					: {},
			),
			messaging: createMessagingCommand(),
			verify: createVerifyCommand(),
			"can-deploy": createCanDeployCommand(),

			broker: createBrokerCommand({ catalog: runtime.registry }),

			yard: createYardCommand(),

			station: createStationCommand(),

			replay: createReplayCommand(),

			serve: createServeControlCommand(),
			inspect: createInspectCommand({ runtime }),
			drift: createDriftCommand({ runtime }),
			attest: createAttestCommand({ runtime }),
			claim: createClaimCommand({
				runtime,
				fetchImpl: options.authMdFetch ?? fetch,

				verifyOwnership: secretStoreOwnershipVerifier({ env: process.env }),
			}),

			recipes: createRecipesCommand(),
			offer: createOfferCommand({ runtime }),
			registry: createRegistryCommand({ runtime }),
			add,
			import: createImportCommand({ runtime }),
			generate: createGenerateCommand({ runtime }),
			derivative: createDerivativeCommand({ runtime }),
			logs: createLogsCommand(),
			runbook: createRunbookCommand({ runtime }),
			erase: createEraseCommand({ runtime }),
			sandbox,
			test: sandbox,
		},
	});
	const catalog = Object.freeze({
		...REGION_JURISDICTIONS,
		...AWS_REGION_JURISDICTIONS,
		...GCP_REGION_JURISDICTIONS,
		...options.regionJurisdictions,
	});
	return {
		run: (...args) => withRegionJurisdictions(catalog, () => cli.run(...args)),
		dispatchCommand: (...args) =>
			withRegionJurisdictions(catalog, () => cli.dispatchCommand(...args)),
	};
}
