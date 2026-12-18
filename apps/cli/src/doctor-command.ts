import type { CommandModule } from "@hobo/commands";
import {
	createContractAssertedDualFixtures,
	dualVerifyClaims,
	evaluateCanMigrate,
} from "@hobo/identity-core";
import { createStationClient, listStationIds } from "@hobo-labs/platform-sdk";
import {
	createContractAssertedTrailFixtures,
	evaluateCanTrail,
	goldenIdentityHandsOff,
	identityContinuousTrail,
} from "@hobo-labs/sdk/trails";
import { buildAlchemyAuthDoctorSection } from "./alchemy-auth-bootstrap.js";
import { defaultHoboHome } from "./bare-metal-yard.js";
import { buildBindingDeliveryDoctorSection } from "./binding-delivery-doctor.js";
import { deployEnvironment } from "./compose.js";
import {
	type DeployTargetDescription,
	describeDeployTarget,
} from "./deploy-preflight.js";
import { assistDoctor, type DoctorHost } from "./doctor-assistance.js";
import { loadHoboProfile } from "./hobo-profile.js";
import { isJsonString } from "./json.js";
import { buildLocalHostingDoctorSection } from "./local-hosting-doctor.js";
import { buildMessagingDoctorSection } from "./messaging-doctor.js";
import type { OwnerSessionStatus } from "./owner-store-session.js";
import {
	buildToolchainDoctorSection,
	type ToolchainDoctorSection,
} from "./toolchain-doctor.js";

interface StationDoctorReport {
	present: boolean;
	stationId?: string;
	bootstrapActive?: boolean;
	activeRailHash?: string;
	connectionCount?: number;
	doctorFlag?: string;
	stationIds?: readonly string[];
	remediation?: string;
}

export interface DoctorCommandDeps {
	readonly doctorHost?: DoctorHost;
	readonly direct?: { env: NodeJS.ProcessEnv; fetch: typeof fetch };
	// Explicit environment snapshot for tests or an embedding host. Without one,
	// use the same filtered process environment as the composed deploy path.
	readonly env?: Record<string, string | undefined>;
	readonly ownerSession?: (
		cwd: string,
		family: "ci" | "cd",
	) => OwnerSessionStatus;
	readonly toolchain?: (projectDir: string) => ToolchainDoctorSection;
}

function ownerStoreSummary(family: "CI" | "CD", connected: boolean): string {
	return `${family} owner store ${connected ? "connected" : "disconnected"}.`;
}

// Turn the deploy-target description into operator-facing remediation lines.
// Plain ambient tokens are ignored by the composed deploy path; recommend an
// approved credential source instead of claiming an environment token works.
function remediationFor(target: DeployTargetDescription): string[] {
	if (target.live) return [];
	return target.activate.map((option) => {
		if (option.backend === "vercel" && option.missing.includes("VERCEL_TOKEN"))
			return "Configure an approved Vercel credential source; plain VERCEL_TOKEN in the process environment is ignored.";
		if (
			option.backend === "cloudflare" &&
			option.missing.includes("CLOUDFLARE_API_TOKEN")
		) {
			const account = option.missing.includes("CLOUDFLARE_ACCOUNT_ID")
				? " Set CLOUDFLARE_ACCOUNT_ID for cloudflare."
				: "";
			return `Configure an approved Cloudflare credential source; plain CLOUDFLARE_API_TOKEN in the process environment is ignored.${account}`;
		}
		return `Set ${option.missing.join(" + ")} to deploy for real via ${option.backend}.`;
	});
}

export function createDoctorCommand(
	deps: DoctorCommandDeps = {},
): CommandModule {
	return {
		run: async ({ emitProgress, context, flags }) => {
			const env = deployEnvironment(deps.env);
			const target = describeDeployTarget(env);
			const hoboHome =
				isJsonString(flags.home) && flags.home.length > 0
					? flags.home
					: defaultHoboHome(env);
			const cwd = isJsonString(context.cwd) ? context.cwd : process.cwd();
			const projectDir = isJsonString(context.projectDir)
				? context.projectDir
				: cwd;
			const localHosting = await buildLocalHostingDoctorSection(
				hoboHome,
				env,
				projectDir,
			);
			const hostingSummary = `${localHosting.summary} ${target.summary}`;
			emitProgress(hostingSummary);
			const profile = loadHoboProfile(hoboHome);
			const stationId =
				(isJsonString(env.HOBO_STATION) && env.HOBO_STATION) ||
				profile?.defaultStation?.id;
			let stationReport: StationDoctorReport = {
				present: false,
				remediation:
					"Local hosting bootstraps a Station on the first `hobo up`.",
			};
			if (stationId) {
				try {
					const client = createStationClient({ hoboHome, stationId });
					const occ = client.occupancy();
					if (occ) {
						stationReport = {
							present: true,
							stationId,
							bootstrapActive: occ.bootstrapActive,
							...(occ.activeRailHash !== undefined
								? { activeRailHash: occ.activeRailHash }
								: undefined),
							connectionCount: occ.connectionCount,
							...(occ.bootstrapActive
								? { doctorFlag: "bootstrap-rail-active" }
								: undefined),
						};
					}
				} catch {
					stationReport = {
						present: false,
						stationId,
						remediation: "hobo station init",
					};
				}
			} else {
				const ids = listStationIds(hoboHome);
				if (ids.length > 0) {
					stationReport = {
						present: true,
						stationIds: ids,
						remediation: "set profile.defaultStation or HOBO_STATION",
					};
				}
			}

			const remediation = [
				...localHosting.remediation,
				...remediationFor(target),
			];
			const ci = deps.ownerSession?.(cwd, "ci")?.established ?? false;
			const ownerStoreSession = deps.ownerSession?.(cwd, "cd") ?? {
				established: false,
			};
			const cd = ownerStoreSession.established;
			const summary = deps.ownerSession
				? `${hostingSummary} ${ownerStoreSummary("CI", ci)} ${ownerStoreSummary("CD", cd)}`
				: hostingSummary;
			if (deps.ownerSession && !ci && !cd)
				remediation.push(
					"Connect the owner's secret store with HoBo MCP's choose_secret_store so verbs can use the credentials it holds.",
				);
			if (!stationReport.present && stationId) {
				remediation.push(
					"Run `hobo station init` for Station occupancy setup.",
				);
			} else if (stationReport.bootstrapActive === true) {
				remediation.push(
					"Bootstrap Rail still active — publish/activate a non-bootstrap Rail for production posture.",
				);
			}

			// Continuous identity migration dual fixtures (ADR-0070 extension) —
			// offline dual-consistency oracle; fidelity remains simulated without real IdPs.
			const dual = createContractAssertedDualFixtures({
				tenant:
					(isJsonString(env.HOBO_TENANT) && env.HOBO_TENANT) ||
					profile?.session?.tenant ||
					"local",
			});
			const dualOracle = dualVerifyClaims({
				mapping: dual.mapping,
				sourceClaims: dual.sourceClaims,
				targetClaims: dual.targetClaims,
				tenant: dual.tenant,
			});
			const canMigrate = evaluateCanMigrate({
				sourceAdapter: dual.sourceAdapter,
				targetAdapter: dual.targetAdapter,
				mapping: dual.mapping,
				dualOracleReady: dualOracle.ok,
			});
			const identityMigrationReport = {
				continuousDefault: true,
				bindleConfigRequired: false,
				dualFixtures: {
					label: dual.label,
					fidelity: dual.fidelity,
					principalRef: dual.principalRef,
					dualOracleOk: dualOracle.ok,
				},
				canMigrate: {
					ok: canMigrate.ok,
					summary: canMigrate.summary,
					dimension: "can-migrate" as const,
				},
			};
			if (!dualOracle.ok) {
				remediation.push(
					"Dual identity fixtures oracle failed — continuous migration dual path needs attention.",
				);
			}

			// Trails (continuous migration plane) — identity hands-off + local dual fixtures.
			const trailTenant =
				(isJsonString(env.HOBO_TENANT) && env.HOBO_TENANT) ||
				profile?.session?.tenant ||
				"local";
			const trailFx = createContractAssertedTrailFixtures({
				tenant: trailTenant,
			});
			const identityTrail = identityContinuousTrail();
			const canTrailIdentity = evaluateCanTrail({
				trail: identityTrail,
				dualOracleReady: dualOracle.ok,
				policyAllows: true,
			});
			const canTrailApp = trailFx.runner.plan(trailFx.appTrail);
			const handsOff = goldenIdentityHandsOff({
				bindleConfigRequired: false,
				continuousDefault: true,
			});
			const trailsReport = {
				fidelity: trailFx.fidelity,
				label: trailFx.label,
				identityContinuous: {
					trailId: identityTrail.id,
					bindleConfigRequired: false,
					canTrailOk: canTrailIdentity.ok,
					handsOff: handsOff.ok,
				},
				appSample: {
					trailId: trailFx.appTrail.id,
					canTrailOk: canTrailApp.canTrail.ok,
					identityContinuous: canTrailApp.identityContinuous,
				},
				canTrailDimension: "can-trail" as const,
			};
			if (!canTrailIdentity.ok || !handsOff.ok) {
				remediation.push(
					"Continuous identity Trail hands-off path failed — pure identity continuous must not require Bindle config.",
				);
			}

			// Binding delivery + 12-factor integrity (ADR-0141/0142).
			const bindingDelivery = buildBindingDeliveryDoctorSection(env);
			remediation.push(...bindingDelivery.remediation);

			const messaging = buildMessagingDoctorSection(env);
			remediation.push(...messaging.remediation);

			const toolchain = (
				deps.toolchain ??
				((dir: string) => buildToolchainDoctorSection({ projectDir: dir }))
			)(projectDir);
			remediation.push(...toolchain.remediation);

			const alchemyAuth = buildAlchemyAuthDoctorSection(hoboHome);
			if (alchemyAuth.configured && alchemyAuth.sessionExpired === true) {
				remediation.push(...alchemyAuth.remediation);
			}

			let assistance: Awaited<ReturnType<typeof assistDoctor>> | undefined;
			if (flags.assist || flags.fix) {
				try {
					if (flags.offline) throw Error("Offline only");
					assistance = await assistDoctor({
						home: hoboHome,
						project: projectDir,
						assist: !!flags.assist,
						fix: !!flags.fix,
						...(deps.doctorHost && { host: deps.doctorHost }),
						...(deps.direct && { direct: deps.direct }),
						diagnostics: {
							hosting: localHosting.report.status,
							toolchain: !!toolchain.remediation.length,
							identity: alchemyAuth.sessionExpired === true,
							bindings: !!bindingDelivery.remediation.length,
							messaging: !!messaging.remediation.length,
						},
					});
				} catch {
					return {
						ok: false,
						status: "error",
						code: "HOBO_DOCTOR_UNAVAILABLE",
						message:
							"Doctor assistance could not be verified. Run hobo doctor without options for local diagnostics.",
						remediation: [
							flags.assist
								? "Use an authenticated host with doctor and inference grants."
								: "Sign in with hobo login using the configured OIDC issuer and check profile ownership.",
						],
					};
				}
			}
			return {
				ok: true,
				status: target.live ? "live" : "in-memory",
				code: target.live ? "HOBO_DEPLOY_LIVE" : "HOBO_DEPLOY_MOCKED",
				message: [
					summary,
					assistance?.recommendation,
					assistance?.repair && `Profile permissions: ${assistance.repair}.`,
				]
					.filter(Boolean)
					.join(" "),
				...(remediation.length > 0 ? { remediation } : undefined),
				data: {
					command: "doctor",
					...(assistance && { assistance }),
					backend: target.backend,
					live: target.live,
					activate: target.activate,
					localHosting: localHosting.report,
					station: stationReport,
					identityMigration: identityMigrationReport,
					trails: trailsReport,
					bindingDelivery: bindingDelivery.report,
					messaging: messaging.report,
					toolchain: toolchain.report,
					alchemyAuth,
					ownerStoreSession,
					ownerStoreSessions: {
						ci: { established: ci },
						cd: { established: cd },
					},
				},
			};
		},
	};
}
