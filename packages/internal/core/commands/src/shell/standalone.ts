import type { CliContext, CliEnvelope } from "@hobo/cli-shell";
import {
	assertKnownVerb,
	buildEnvelope,
	type CliRunResult,
	type ContextFactory,
	defaultContextFactory,
	type parseArgv,
	parseCliRequest,
	projectScopedVerbs,
	renderError,
	renderSuccess,
	verbHelpText,
} from "@hobo/cli-shell";
import {
	type CommandModule,
	type CommandRegistry,
	createCommandRegistry,
} from "./registry.js";

export interface CommandInvocation {
	readonly verb: string;
	readonly args: readonly string[];
	readonly flags: ReturnType<typeof parseArgv>["flags"];
	readonly context: CliContext;
}

export interface CreateHoboCliOptions {
	readonly commands?: Record<string, CommandModule>;
	readonly contextFactory?: ContextFactory;
	readonly registry?: CommandRegistry;
}

export interface HoboCli {
	readonly run: (
		argv: readonly string[],
		runOptions?: RunOptions,
	) => Promise<CliRunResult>;
	readonly dispatchCommand: (
		invocation: CommandInvocation,
	) => Promise<CliEnvelope>;
}

export interface RunOptions {
	readonly cwd?: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly onProgress?: (message: string) => void;
}

function okText(stdout: string, exitCode = 0): CliRunResult {
	return { exitCode, stdout, stderr: "" };
}

function defaultProgressSink(message: string): void {
	process.stderr.write(`${message}\n`);
}

export { isLifecycleAction } from "../commands/lifecycle-family.js";

export function createCommandShell(options: CreateHoboCliOptions): HoboCli {
	const registry = options.registry ?? createCommandRegistry(options.commands);
	const contextFactory = options.contextFactory ?? defaultContextFactory;

	const dispatchCommand = async (
		invocation: CommandInvocation,
		onProgress: (message: string) => void = defaultProgressSink,
	): Promise<CliEnvelope> => {
		assertKnownVerb(invocation.verb);
		const command = registry.get(invocation.verb);
		const result = await command.run({
			context: invocation.context,
			flags: invocation.flags,
			args: invocation.args,
			verb: invocation.verb,

			emitProgress: (message) => {
				if (invocation.flags.quiet || invocation.flags.json) {
					return;
				}
				onProgress(message);
			},
		});
		return buildEnvelope({
			verb: invocation.verb,
			context: invocation.context,
			result,
		});
	};

	return {
		dispatchCommand,
		async run(argv, runOptions = {}) {
			const parsed = parseCliRequest(
				argv,
				runOptions.cwd === undefined ? {} : { cwd: runOptions.cwd },
			);
			if ("result" in parsed) return parsed.result;
			const { request } = parsed;
			try {
				assertKnownVerb(request.verb);

				if (request.help) {
					return okText(
						registry.get(request.verb).help ??
							verbHelpText(request.verb, {
								implemented: registry.isImplemented(request.verb),
							}),
					);
				}

				const context = await contextFactory({
					cwd: request.cwd,
					env: runOptions.env ?? process.env,
					flags: request.flags,
					verb: request.verb,
					args: request.args,
					requiresProject: projectScopedVerbs.has(request.verb),
				});

				const envelope = await dispatchCommand(
					{
						verb: request.verb,
						args: request.args,
						flags: request.flags,
						context,
					},
					runOptions.onProgress ?? defaultProgressSink,
				);

				return renderSuccess({
					verb: request.verb,
					flags: request.flags,
					context,
					result: envelope,
				});
			} catch (error) {
				return renderError(error, {
					verb: request.verb,
					flags: request.flags,
				});
			}
		},
	};
}
