import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CommandResult, CommandRunInput } from "@hobo/commands";
import { help, inspectSourceCommand } from "@hobo/commands/inspect-source";
import { createCommandShell } from "@hobo/commands/shell";
import { isJsonObject } from "./json.js";
import { inspectStaticSite, UnsafeStaticSite } from "./static-site.js";

const localHelp =
	"For a prebuilt folder with index.html, run hobo inspect source --cwd ./dist, then hobo up --cwd ./dist. Run hobo down --cwd ./dist to stop.";
const bindleHelp =
	"In the trusted Bindle folder, run hobo up --what-if, then hobo up. Check hosting with hobo doctor.";
const packageSteps = [
	"hobo deploy camp list --yard ./yard.ts",
	"hobo deploy freight record --file freight.json --yard ./yard.ts",
	"hobo deploy promote <freight> --camp <camp> --yard ./yard.ts",
];
const packageHelp = `Choose a registered Camp, record the pinned package and promote the same Freight using your trusted Yard module.\n${packageSteps.join("\n")}`;

export async function inspectDeliverySource(
	input: CommandRunInput,
): Promise<CommandResult> {
	const { cwd } = input.context;
	const direct =
		input.args.length === 1 && !existsSync(join(cwd, "hobo.import.json"));
	try {
		const site = direct ? await inspectStaticSite(cwd) : undefined;
		const result = await inspectSourceCommand(
			site ? { ...input, args: [...input.args, "root=."] } : input,
		);
		if (direct && !result.ok && existsSync(join(cwd, "hobo.bindle.json"))) {
			return {
				...result,
				remediation: [bindleHelp],
			};
		}
		if (!result.ok || !isJsonObject(result.data?.settings)) return result;
		const { kind } = result.data.settings;
		if (site && kind === "static")
			return {
				...result,
				message: `Ready to serve ${site.summary.files} files (${site.summary.bytes} bytes). From that folder run hobo up --what-if to preview or hobo up for a local URL. Run hobo down to stop.`,
				data: {
					...result.data,
					staticSite: site.summary,
					nextSteps: ["hobo up --what-if", "hobo up", "hobo down"],
				},
			};
		if (kind === "image")
			return {
				...result,
				message: `${result.message} ${packageHelp}`,
				data: { ...result.data, nextSteps: packageSteps },
			};
		return result;
	} catch (error) {
		if (error instanceof UnsafeStaticSite) return error.refusal();
		throw error;
	}
}

export function runSourceInspection(
	argv: readonly string[],
): ReturnType<ReturnType<typeof createCommandShell>["run"]> {
	return createCommandShell({
		commands: {
			inspect: {
				run: inspectDeliverySource,
				help: [help, localHelp, bindleHelp, packageHelp, ""].join("\n"),
			},
		},
		contextFactory: async ({ cwd }) => ({
			cwd,
			projectDir: null,
			identity: null,
			clients: { runtime: "offline", readApi: "offline" },
		}),
	}).run(argv);
}
