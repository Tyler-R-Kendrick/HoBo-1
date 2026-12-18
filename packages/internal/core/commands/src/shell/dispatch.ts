import type { CliEnvelope, CliRunResult } from "@hobo/cli-shell";
import { createBuildCommand } from "../commands/build.js";
import { createCodegenCommand } from "../commands/codegen.js";
import { createCollectCommand } from "../commands/collect.js";
import { createDevCommand } from "../commands/dev.js";
import { createDownCommand } from "../commands/down.js";
import { createLoginCommand } from "../commands/login.js";
import { createNewCommand } from "../commands/new.js";
import { createPlanCommand } from "../commands/plan.js";
import { createStubCommand } from "../commands/stub.js";
import { createUpCommand } from "../commands/up.js";
import { createCommandRegistry } from "./registry.js";
import {
	type CommandInvocation,
	type CreateHoboCliOptions,
	createCommandShell,
	type HoboCli,
	type RunOptions,
} from "./standalone.js";

export type {
	CommandInvocation,
	CreateHoboCliOptions,
	HoboCli,
	RunOptions,
} from "./standalone.js";

export function createHoboCli(options: CreateHoboCliOptions = {}): HoboCli {
	const registry =
		options.registry ??
		createCommandRegistry({
			new: createNewCommand(),
			build: createBuildCommand(),
			codegen: createCodegenCommand(),
			collect: createCollectCommand(),
			dev: createDevCommand(),
			stub: createStubCommand(),
			login: createLoginCommand(),
			plan: createPlanCommand(),
			up: createUpCommand(),
			down: createDownCommand(),
			...options.commands,
		});
	return createCommandShell({ ...options, registry });
}

export async function runHobo(
	argv: readonly string[],
	options: RunOptions = {},
): Promise<CliRunResult> {
	return createHoboCli().run(argv, options);
}

export async function dispatchCommand(
	invocation: CommandInvocation,
	options: CreateHoboCliOptions = {},
): Promise<CliEnvelope> {
	return createHoboCli(options).dispatchCommand(invocation);
}
