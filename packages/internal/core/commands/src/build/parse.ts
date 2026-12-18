import {
	type BuildRequest,
	DEFAULT_SOURCE_DATE_EPOCH,
	normalizeTargetRuntime,
	parseBuildSourceDateEpoch,
} from "@hobo/app-build";
import type { CliContext, CliFlags } from "@hobo/cli-shell";

export function parseBuildRequestFromInvocation(
	context: CliContext,
	flags: CliFlags,
	env: NodeJS.ProcessEnv,
): BuildRequest {
	const runtime = flags.runtime ?? flags.target ?? env.HOBO_RUNTIME ?? "auto";
	return {
		json: flags.json,
		projectRoot: context.projectDir ?? context.cwd,
		targetRuntime: normalizeTargetRuntime(runtime),
		sourceDateEpoch: parseBuildSourceDateEpoch(
			env.SOURCE_DATE_EPOCH ?? DEFAULT_SOURCE_DATE_EPOCH,
		),
	};
}
