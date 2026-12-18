import type { TrustedVault } from "@hobo/core";
import type { CliContext, CommandResult } from "./envelope.js";
import type { CliFlags } from "./parse.js";

export interface CommandRunInput {
	readonly context: CliContext;
	readonly flags: Readonly<CliFlags>;
	readonly args: readonly string[];
	readonly verb: string;
	readonly emitProgress: (message: string) => void;
}

export interface PrepareInput {
	readonly action: "up";
	readonly projectDir: string;
	readonly cwd: string;
	readonly whatIf: boolean;
	readonly yes: boolean;
	readonly handOff?: boolean;
	readonly run: CommandRunInput;
}

export type PrepareOutcome =
	| {
			readonly kind: "ready";
			readonly steps: readonly PreparedStep[];
			readonly credentials?: TrustedVault;
	  }
	| { readonly kind: "refused"; readonly result: CommandResult };

export interface PreparedStep {
	readonly id: string;
	readonly outcome: "created" | "unchanged" | "would-create";
	readonly detail: string;
}
