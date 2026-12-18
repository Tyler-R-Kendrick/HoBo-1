import {
	inspectSource,
	sourceImportExample,
} from "@hobo/app-loader/inspection";
import type { CommandResult, CommandRunInput } from "@hobo/cli-shell";
import { createCommandShell } from "./standalone.js";

const usage =
	"hobo inspect source --cwd ./checkout [root=apps/web] [kind=node] [manager=pnpm] [output=dist] [environment=staging] [port=4500] [--json]";
export const help = [
	usage,
	"Or supply image=registry.example/team/service@sha256:<64 hex> port=8080 instead of a project root.",
	"Project settings are applied from detection, hobo.import.json defaults, the selected environment and invocation options, in order.",
	`Example hobo.import.json  ${JSON.stringify(sourceImportExample)}`,
	"With environment=staging the port becomes 4100. Add port=4500 to select 4500. Replace invalid port=70000 with a port from 1 to 65535.",
	"Folder reviews require a trusted builder to pin the checkout before building. No source code is executed.\n",
].join("\n");

const fields = new Set([
	"root",
	"image",
	"kind",
	"port",
	"environment",
	"output",
	"manager",
]);
export async function inspectSourceCommand({
	context,
	args,
	emitProgress,
}: CommandRunInput): Promise<CommandResult> {
	const options = new Map<string, string>();
	for (const pair of args.slice(1)) {
		const split = pair.indexOf("=");
		const key = pair.slice(0, split);
		const value = pair.slice(split + 1);
		if (
			split < 1 ||
			!value ||
			!fields.has(key) ||
			options.has(key) ||
			(key === "port" &&
				(!/^[0-9]{1,5}$/u.test(value) ||
					Number(value) < 1 ||
					Number(value) > 65535))
		)
			return {
				ok: false,
				status: "refused",
				code: "HOBO_CLI_USAGE",
				message: help,
			};
		options.set(key, value);
	}
	const request = { settings: {} };
	for (const [key, value] of options) {
		if (["root", "image", "environment"].includes(key))
			Object.assign(request, { [key]: value });
		else
			Object.assign(request.settings, {
				[key]: key === "port" ? Number(value) : value,
			});
	}
	const result = await inspectSource(context.cwd, request);
	if (!result.ok)
		return {
			ok: false,
			status: "refused",
			code: "HOBO_CLI_USAGE",
			message: result.reason,
			remediation: [usage],
		};
	for (const [key, from] of Object.entries(result.origin)) {
		const setting = Object.entries(result.settings).find(
			([field]) => field === key,
		)?.[1];
		emitProgress(`${key} = ${JSON.stringify(setting)} (${from})`);
	}
	const ready = result.missing.length === 0;
	return {
		ok: ready,
		status: ready ? "review" : "incomplete",
		code: ready ? "HOBO_OK" : "HOBO_SOURCE_INCOMPLETE",
		message: `Source review ${result.planDigest}${result.requiresSnapshot ? " — a trusted builder must pin the checkout before execution." : ""}`,
		remediation: result.missing,
		data: result,
	};
}

export async function runSourceInspection(argv: readonly string[]) {
	const command = createCommandShell({
		commands: { inspect: { run: inspectSourceCommand, help } },
		contextFactory: async ({ cwd }) => ({
			cwd,
			projectDir: null,
			identity: null,
			clients: { runtime: "offline", readApi: "offline" },
		}),
	});
	return command.run(argv);
}
