import type { CommandResult, CommandRunInput } from "@hobo/cli-shell";
import { CANONICAL_VERBS, UsageError, verbNames } from "@hobo/cli-shell";
import { stubResult } from "../cloud/stub.js";

export type { CommandRunInput } from "@hobo/cli-shell";

export interface CommandModule {
	readonly help?: string;
	readonly run: (input: CommandRunInput) => Promise<CommandResult>;

	readonly implemented?: boolean;
}

export interface CommandRegistry {
	readonly get: (verb: string) => CommandModule;
	readonly listVerbs: () => readonly string[];
	readonly isImplemented: (verb: string) => boolean;
}

export function createCommandRegistry(
	overrides: Record<string, CommandModule> = {},
): CommandRegistry {
	const registry = new Map<string, CommandModule>();
	for (const verb of CANONICAL_VERBS) {
		registry.set(verb.name, stubCommand(verb.name));
	}

	for (const [name, command] of Object.entries(overrides)) {
		if (!verbNames.has(name)) {
			throw new UsageError(`Cannot register unknown HoBo verb "${name}".`, [
				"Register only verbs from docs/reference/cli-verbs.md.",
			]);
		}
		registry.set(name, command);
	}

	return {
		get(verb: string) {
			const command = registry.get(verb);
			if (!command) {
				throw new UsageError(`Cannot dispatch unknown HoBo verb "${verb}".`);
			}
			return command;
		},
		listVerbs() {
			return CANONICAL_VERBS.map((verb) => verb.name);
		},
		isImplemented(verb: string) {
			return registry.get(verb)?.implemented !== false;
		},
	};
}

function stubCommand(verb: string): CommandModule {
	return {
		implemented: false,
		run: async () => stubResult(verb),
	};
}
