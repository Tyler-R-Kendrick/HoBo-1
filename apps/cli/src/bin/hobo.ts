#!/usr/bin/env node
import { join } from "node:path";
import { applyEgressToProcess } from "@hobo/ci";

import { register } from "tsx/esm/api";
import { defaultHoboHome } from "../bare-metal-yard.js";

register();

import { createCloudflareProvider } from "@hobo/cloud-cloudflare";
import { createHoboCli, type HoboCli, parseArgv } from "@hobo/commands";
import { createCiCommand } from "../ci-command.js";
import { openBrowser } from "../ci-github-connect.js";
import { createComposedHoboCli } from "../cli.js";
import {
	bootstrapDefaultProviders,
	createDefaultYardRuntime,
	type DefaultYardRuntimeOptions,
	toRegistrableProvider,
} from "../compose.js";
import {
	relaunchInputFor,
	relaunchUnderOpenSesame,
	reportingCredentialRefusals,
	runsAVerb,
	wantsOpenSesameRelaunch,
	withoutCredentials,
	workingDirOf,
} from "../credentials-opensesame.js";
import { runFleetCli } from "../fleet-cli.js";
import { createBareMetalProvider } from "../local-provider.js";
import { removeOwnedDirsOnSignals } from "../owned-temp-dir.js";
import { ciUsesYard, loadOwnerKeys } from "../owner-keys.js";
import {
	createRelayOwnerSessions,
	parseRelayOrigin,
	type RelayConfirmation,
	relayCredentialsOnDemand,
	relayFlagOf,
	relayOnlyOwnerSession,
	withoutRelayFlag,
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
	openBrowser(confirmation.verificationUri);
}

function relayOwnerSessionFor(argv: readonly string[]) {
	const flag = relayFlagOf(argv);
	if (flag === undefined) return undefined;
	let origin: ReturnType<typeof parseRelayOrigin>;
	try {
		origin = parseRelayOrigin(flag);
	} catch {
		return undefined;
	}
	return relayOnlyOwnerSession({
		sessions: relaySessions,
		credentials: relayCredentialsOnDemand({
			sessions: relaySessions,
			origin,
			present: presentRelayConfirmation,
		}),
	});
}

const argv = process.argv.slice(2);
const args = argv[0] === "cd" ? withoutRelayFlag(argv) : argv;
const relayOwnerSession =
	argv[0] === "ci" || argv[0] === "cd" ? relayOwnerSessionFor(argv) : undefined;

function writeResult(result: Awaited<ReturnType<HoboCli["run"]>>): number {
	if (result.stdout) process.stdout.write(result.stdout);
	if (result.stderr) process.stderr.write(result.stderr);
	return result.exitCode;
}

async function runComposed(
	options: DefaultYardRuntimeOptions = {},
): Promise<number> {
	if (args[0] === "fleet") return runFleetCli(args.slice(1));

	let verb: string | null;
	let subcommand: string;
	let help: boolean;
	try {
		const parsed = parseArgv(args);
		verb = parsed.verb;
		subcommand = parsed.args[0] ?? "";
		help = parsed.help;
	} catch {
		return writeResult(await createHoboCli().run(args));
	}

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

	if (verb === "ci" && !ciUsesYard(subcommand))
		return writeResult(
			await createHoboCli({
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

	removeOwnedDirsOnSignals();

	applyEgressToProcess(process.env);
	const runtime = createDefaultYardRuntime({
		dataDir: join(defaultHoboHome(), "runtime"),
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
	const result = await cli.run(args);

	if (result.stdout) {
		process.stdout.write(result.stdout);
	}
	if (result.stderr) {
		process.stderr.write(result.stderr);
	}
	return result.exitCode;
}

process.exitCode = !wantsOpenSesameRelaunch(process.env)
	? await reportingCredentialRefusals(() => runComposed())
	: runsAVerb(args)
		? await relaunchUnderOpenSesame(
				relaunchInputFor(process, workingDirOf(args, process.cwd())),
			)
		: await reportingCredentialRefusals(() =>
				runComposed(withoutCredentials()),
			);
