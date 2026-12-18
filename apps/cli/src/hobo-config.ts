import { readFile } from "node:fs/promises";
import path from "node:path";
import { fromJsonString } from "@bufbuild/protobuf";
import { HoboConfigSchema } from "./_generated/hobo_config_pb.js";

export const HOBO_CONFIG_PATH = ".hobo/hobo.json";

export type HoboRelays = Readonly<{
	hobo: string;
	ci: string;
	cd: string;
}>;

export class HoboConfigError extends Error {
	readonly code = "HOBO_CONFIG_INVALID";
	constructor(message: string) {
		super(message);
		this.name = "HoboConfigError";
	}
}

const ORIGIN =
	/^https:\/\/[a-z0-9.-]+(:(?:6553[0-5]|655[0-2]\d|65[0-4]\d{2}|6[0-4]\d{3}|[1-5]\d{4}|[1-9]\d{0,3}))?$/u;

function relayOrigin(field: string, value: string): string {
	if (!ORIGIN.test(value))
		throw new HoboConfigError(
			`${HOBO_CONFIG_PATH} ${field} must be a bare https origin`,
		);
	return new URL(value).origin;
}

export function parseHoboConfig(text: string): HoboRelays {
	let config: ReturnType<typeof fromJsonString<typeof HoboConfigSchema>>;
	try {
		config = fromJsonString(HoboConfigSchema, text, {
			ignoreUnknownFields: false,
		});
	} catch (error) {
		throw new HoboConfigError(
			`${HOBO_CONFIG_PATH} is not a HoBo config: ${error instanceof Error ? error.message : "unreadable"}`,
		);
	}
	const relay = config.relay;
	if (relay === undefined)
		throw new HoboConfigError(`${HOBO_CONFIG_PATH} names no relay`);
	const origin = relayOrigin("relay.origin", relay.origin);
	return {
		hobo: origin,
		ci: relay.ci === "" ? origin : relayOrigin("relay.ci", relay.ci),
		cd: relay.cd === "" ? origin : relayOrigin("relay.cd", relay.cd),
	};
}

export async function loadHoboRelays(
	repositoryRoot: string,
): Promise<HoboRelays> {
	return parseHoboConfig(
		await readFile(path.join(repositoryRoot, HOBO_CONFIG_PATH), "utf8"),
	);
}

export async function loadOptionalHoboRelays(
	repositoryRoot: string,
): Promise<HoboRelays | undefined> {
	try {
		return await loadHoboRelays(repositoryRoot);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return undefined;
		throw error;
	}
}

export function relayMcpEndpoint(relays: HoboRelays): string {
	return `${relays.hobo}/mcp`;
}
