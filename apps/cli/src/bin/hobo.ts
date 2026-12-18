#!/usr/bin/env node
import { parseCliRequest } from "@hobo/commands/argv";
import type { DefaultYardRuntimeOptions } from "../compose.js";
import { localFleetRequest } from "../fleet-local.js";
import { withoutRelayFlag } from "../relay-args.js";

async function main(argv: readonly string[]): Promise<number> {
	if (argv[0] === "cd" && argv[1]) {
		const { isCdReleaseCommand } = await import("../cd-release-command.js");
		if (isCdReleaseCommand(argv[1])) {
			const { runCdReleaseCommand } = await import("../cd-release-cli.js");
			const { exitCode, stdout, stderr } = await runCdReleaseCommand(
				argv.slice(1),
				{ cwd: process.cwd(), env: process.env },
			);
			if (stdout) process.stdout.write(stdout);
			if (stderr) process.stderr.write(stderr);
			return exitCode;
		}
	}
	const args = argv[0] === "cd" ? withoutRelayFlag(argv) : argv;
	const parsed = args[0] === "fleet" ? undefined : parseCliRequest(args);
	if (parsed && "result" in parsed) {
		const { stdout, stderr, exitCode } = parsed.result;
		if (stdout) process.stdout.write(stdout);
		if (stderr) process.stderr.write(stderr);
		return exitCode;
	}
	const request = parsed?.request;
	if (request?.verb === "inspect" && request.args[0] === "source") {
		const { runSourceInspection } = await import("../source-inspection.js");
		const { stdout, stderr, exitCode } = await runSourceInspection(args);
		if (stdout) process.stdout.write(stdout);
		if (stderr) process.stderr.write(stderr);
		return exitCode;
	}
	if (request?.verb === "import" && request.args[0] === "inspect") {
		const { runImportInspection } = await import("../import-inspection.js");
		const { stdout, stderr, exitCode } = await runImportInspection(args);
		if (stdout) process.stdout.write(stdout);
		if (stderr) process.stderr.write(stderr);
		return exitCode;
	}
	if (request?.verb === "ci" && request.help && request.args.length === 0) {
		const { CI_HELP } = await import("../ci-help.js");
		process.stdout.write(CI_HELP);
		return 0;
	}
	const {
		relaunchInputFor,
		relaunchUnderOpenSesame,
		reportingCredentialRefusals,
		runsAVerb,
		wantsOpenSesameRelaunch,
		withoutCredentials,
		workingDirOf,
	} = await import("../credentials-opensesame.js");
	const relaunch =
		!request?.flags.logout &&
		!localFleetRequest(argv) &&
		wantsOpenSesameRelaunch(process.env);
	if (relaunch && runsAVerb(args))
		return relaunchUnderOpenSesame(
			relaunchInputFor(process, workingDirOf(args, process.cwd())),
		);
	const options: DefaultYardRuntimeOptions = relaunch
		? withoutCredentials()
		: {};
	const { runComposed } = await import("./composed.js");
	return reportingCredentialRefusals(() =>
		runComposed(argv, args, request, options),
	);
}

process.exitCode = await main(process.argv.slice(2));
