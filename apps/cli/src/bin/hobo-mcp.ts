#!/usr/bin/env node
import "@hobo-labs/platform-sdk/storage/sqlite/install";
import { OPENSESAME_CREDENTIALS } from "@hobo/mcp/handshake";
import { launchHoboMcp } from "@hobo/mcp/launch";

async function main(): Promise<number> {
	if (process.env.HOBO_CREDENTIALS === OPENSESAME_CREDENTIALS)
		return (await import("../mcp-serve.js")).runHoboMcp();
	return launchHoboMcp(import.meta.url, () => import("../mcp-serve.js"));
}

process.exitCode = await main();
