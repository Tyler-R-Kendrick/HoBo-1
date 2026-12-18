import "@hobo-labs/platform-sdk/storage/sqlite/install";
import { join, resolve } from "node:path";
import { applyEgressToProcess } from "@hobo/ci";
import type { parseArgv } from "@hobo/commands/argv";
import type { HoboCli } from "@hobo/commands/shell";
import { createCommandShell } from "@hobo/commands/shell";
import {
	ensureHoboHome,
	HoboHomeUnavailable,
	prepareHoboHome,
} from "@hobo/core/hobo-home";
import { openBrowser } from "../ci-github-connect.js";
import type { DefaultYardRuntimeOptions } from "../compose.js";
import { runsAVerb, workingDirOf } from "../credentials-opensesame.js";
import { launchDevInDevenv } from "../dev-devenv.js";
import { operationalSession } from "../operational-session.js";
import { removeOwnedDirsOnSignals } from "../owned-temp-dir.js";
import { ciUsesYard, loadOwnerKeys } from "../owner-keys.js";
import {
	createRelayOwnerSessions,
	type RelayConfirmation,
	relayCredentialsOnDemand,
	relayOnlyOwnerSession,
} from "../relay-owner-session.js";

const relaySessions = createRelayOwnerSessions({
	fetch,
	sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
	now: Date.now,
});

async function presentRelayConfirmation(confirmation: RelayConfirmation) {
	process.stderr.write(
		`hobo: open ${confirmation.verificationUri}, sign in as the owner of HoBo's GitHub App installation, and enter the code ${confirmation.userCode}\n`,
	);
	if (process.stderr.isTTY) openBrowser(confirmation.verificationUri);
}

function relayOwnerSessionFor() {
	const session = relaySessions.held();
	if (!session) return undefined;
	const origin = session.origin;
	return relayOnlyOwnerSession({
		sessions: relaySessions,
		credentials: relayCredentialsOnDemand({
			sessions: relaySessions,
			origin,
			present: presentRelayConfirmation,
		}),
	});
}

async function registerTypeScriptBindleSources(): Promise<void> {
	await import("../typescript-loader.js");
}

function writeResult(result: Awaited<ReturnType<HoboCli["run"]>>): number {
	if (result.stdout) process.stdout.write(result.stdout);
	if (result.stderr) process.stderr.write(result.stderr);
	return result.exitCode;
}

export async function runComposed(
	argv: readonly string[],
	args: readonly string[],
	parsed: ReturnType<typeof parseArgv> | undefined,
	options: DefaultYardRuntimeOptions,
): Promise<number> {
	try {
		return await runNamingHome(argv, args, parsed, options);
	} catch (error) {
		if (!(error instanceof HoboHomeUnavailable)) throw error;
		process.stderr.write(`hobo: ${error.message}\n`);
		return 1;
	}
}

async function runNamingHome(
	argv: readonly string[],
	args: readonly string[],
	parsed: ReturnType<typeof parseArgv> | undefined,
	options: DefaultYardRuntimeOptions,
): Promise<number> {
	const admission = await operationalSession({
		argv,
		request: parsed,
		env: process.env,
		sessions: relaySessions,
		present: presentRelayConfirmation,
		fetch,
	});
	if (admission === "denied") {
		const message =
			"A verified HoBo session is required. Retry interactively or configure workload sign-in for CI.";
		if (parsed?.flags.json || (!parsed && args.includes("--json")))
			process.stdout.write(
				`${JSON.stringify({
					ok: false,
					status: "error",
					code: "HOBO_SESSION_REQUIRED",
					message,
				})}\n`,
			);
		else process.stderr.write(`hobo: ${message} (HOBO_SESSION_REQUIRED)\n`);
		return 1;
	}
	const relayOwnerSession =
		admission === "relay" && (parsed?.verb === "ci" || parsed?.verb === "cd")
			? relayOwnerSessionFor()
			: undefined;
	if (!parsed) {
		const { runFleetCli } = await import("../fleet-cli.js");
		return runFleetCli(args.slice(1));
	}
	const { verb, help } = parsed;
	if (verb === "login" && parsed.flags.logout) {
		const { createBrokerAwareLoginCommand } = await import(
			"../login-command.js"
		);
		return writeResult(
			await createCommandShell({
				commands: {
					login: createBrokerAwareLoginCommand({
						relay: { sessions: relaySessions },
					}),
				},
			}).run(args),
		);
	}
	const subcommand = parsed.args[0] ?? "";
	if (!help && verb === "dev" && parsed.flags.devenv)
		return launchDevInDevenv(
			parsed.cwd,
			parsed.flags.devenvProfile ?? undefined,
			args,
		);
	if (!help) await registerTypeScriptBindleSources();
	const keys = await loadOwnerKeys({
		env: process.env,
		cwd: workingDirOf(args, process.cwd()),
		verb,
		subcommand,
		help,
	});
	if (keys.kind === "refused") {
		process.stderr.write(`hobo: ${keys.message} (${keys.code})\n`);
		return 1;
	}
	if (verb === "ci" && !ciUsesYard(subcommand)) {
		const { createCiCommand } = await import("../ci-command.js");
		return writeResult(
			await createCommandShell({
				commands: {
					ci: createCiCommand(
						relayOwnerSession !== undefined
							? {
									ownerCredentials: relayOwnerSession.credentials,
									ownerEntries: relayOwnerSession.entries,
								}
							: {},
					),
				},
			}).run(args),
		);
	}
	removeOwnedDirsOnSignals();
	applyEgressToProcess(process.env);
	if (verb === "doctor") {
		const { createDoctorCommand } = await import("../doctor-command.js");
		return writeResult(
			await createCommandShell({
				commands: {
					doctor: createDoctorCommand({ direct: { env: process.env, fetch } }),
				},
			}).run(args),
		);
	}
	if (verb === "deploy") {
		const { createDeployCommand } = await import("../deploy-command.js");
		const cli = createCommandShell({
			commands: { deploy: createDeployCommand() },
		});
		return writeResult(await cli.run(args));
	}
	const [
		{ createCloudflareProvider },
		{ createBareMetalProvider },
		{ createComposedHoboCli },
		{
			bootstrapDefaultProviders,
			createDefaultYardRuntime,
			toRegistrableProvider,
		},
	] = await Promise.all([
		import("@hobo/cloud-cloudflare"),
		import("../local-provider.js"),
		import("../cli.js"),
		import("../compose.js"),
	]);
	const home = runsAVerb(args) ? prepareHoboHome(process.env) : undefined;
	const namedHome = parsed.flags.home;
	if (home !== undefined && namedHome !== null && namedHome.length > 0)
		ensureHoboHome(resolve(namedHome));
	const runtime = createDefaultYardRuntime({
		...(home === undefined ? undefined : { dataDir: join(home, "runtime") }),
		...options,
		projectDir: workingDirOf(args, process.cwd()),
	});
	await bootstrapDefaultProviders(runtime, [
		toRegistrableProvider(createCloudflareProvider()),
		createBareMetalProvider(),
	]);
	const cli = createComposedHoboCli({
		yardRuntime: runtime,
		requireRealExecution: true,
		relaySessions,
		...(relayOwnerSession !== undefined
			? { ownerSession: relayOwnerSession }
			: undefined),
	});
	return writeResult(await cli.run(args));
}
