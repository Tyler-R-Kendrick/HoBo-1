import {
	parseProjectName,
	parseStarterSelector,
	scaffoldHoboProject,
} from "@hobo/app-scaffold";
import { UsageError } from "@hobo/cli-shell";
import type { CommandModule } from "../shell/registry.js";

export function createNewCommand(): CommandModule {
	return {
		run: async ({ context, flags, args }) => {
			const rawName = args[0];
			if (rawName === undefined) {
				throw new UsageError(
					"Invalid project name: provide a directory name for hobo new.",
					["Run `hobo new <name> [-t <starter-id>]`."],
				);
			}
			if (args.length > 1) {
				throw new UsageError(
					`Unexpected argument "${args[1]}". hobo new accepts exactly one project name.`,
					["Pass only the project directory name after `hobo new`."],
				);
			}

			const name = parseProjectName(rawName);
			const template = parseStarterSelector(
				flags.template ?? "starter.cli.api",
			);
			const result = await scaffoldHoboProject({
				cwd: context.cwd,
				name,
				template,
				force: flags.force,
			});

			return {
				ok: true,
				status: "ok",
				code: "HOBO_OK",
				message: `Created HoBo project ${name}`,
				data: {
					name,
					template: result.template,
					projectDir: result.projectDir,
					createdFiles: result.createdFiles,
					nextSteps: result.nextSteps,
					offline: result.offline,
				},
			};
		},
	};
}
