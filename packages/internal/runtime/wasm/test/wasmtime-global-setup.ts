import { homedir, userInfo } from "node:os";
import { isAbsolute, join } from "node:path";

export const TEST_TOOLS_HOME_ENV = "HOBO_TEST_TOOLS_HOME";

function accountHome(): string {
	try {
		return userInfo().homedir;
	} catch {
		return homedir();
	}
}

export function testToolsHome(
	env: NodeJS.ProcessEnv = process.env,
	account: () => string = accountHome,
): string {
	const named = env[TEST_TOOLS_HOME_ENV]?.trim();
	if (named) return named;
	const xdg = env.XDG_CACHE_HOME?.trim();
	const cache = xdg && isAbsolute(xdg) ? xdg : join(account(), ".cache");
	return join(cache, "hobo-test-tools");
}

export default async function setup(): Promise<void> {
	if (process.env.HOBO_WASMTIME_BIN) return;
	try {
		const { ensureWasmtimeBinary } = await import("../src/sandbox.js");
		const wasmtime = await ensureWasmtimeBinary({
			hoboHome: testToolsHome(),
		});
		process.env.HOBO_WASMTIME_BIN = wasmtime.binPath;
	} catch (error) {
		console.warn(
			`wasmtime global setup: warm cache unavailable (${String(error)}); tests will resolve wasmtime individually`,
		);
	}
}
