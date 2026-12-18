import type { CommandResult, CommandRunInput } from "@hobo/commands";
import {
	type ResourceCommandHost,
	resourceCommands,
} from "@hobo-labs/platform-sdk/operators";
import { isJsonObject, parseJsonValue } from "./json.js";

export type OperationsHost = ResourceCommandHost;
export type OperationsSession =
	| OperationsHost
	| { resolve: () => Promise<OperationsHost | undefined> };

function result(data: {
	readonly status: string;
	readonly reason?: string;
}): CommandResult {
	const status = data.status;
	const ok = !["failed", "denied", "refused", "unavailable"].includes(status);
	return {
		ok,
		status,
		code: `HOBO_OPERATION_${status.toUpperCase()}`,
		message: `Deployment operation · ${data.reason ?? status}`,
		data: { ...data },
	};
}

export async function operate(
	args: readonly string[],
	host: OperationsSession | undefined,
	flags: CommandRunInput["flags"],
) {
	const source = args[1];
	const override = Object.entries(flags).some(([name, value]) => {
		if (name === "subcommandOptions")
			return Object.keys(flags.subcommandOptions ?? {}).length !== 0;
		if (["json", "quiet", "verbose", "cwd"].includes(name)) return false;
		return value !== undefined && value !== null && value !== false;
	});
	if (
		args.length !== 2 ||
		!source ||
		Buffer.byteLength(source) > 32768 ||
		override
	)
		return result({ status: "refused", reason: "invalid" });
	if (!host) return result({ status: "refused", reason: "unsupported" });
	const input = parseJsonValue(source);
	if (!isJsonObject(input))
		return result({ status: "refused", reason: "invalid" });
	try {
		const resolved = "resolve" in host ? await host.resolve() : host;
		if (!resolved)
			return result({ status: "denied", reason: "resource_access" });
		return result(await resourceCommands(resolved)(input));
	} catch {
		return result({ status: "denied", reason: "resource_access" });
	}
}
