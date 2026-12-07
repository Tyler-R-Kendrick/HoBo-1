import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	importStoreSdk,
	ONE_PASSWORD_SDK_PLUGIN,
	storeSdkPluginDir,
} from "../src/store-sdk-plugins.js";

const homes: string[] = [];

afterEach(() => {
	for (const home of homes.splice(0))
		rmSync(home, { recursive: true, force: true });
});

function hoboHome(): string {
	const home = mkdtempSync(join(tmpdir(), "store-sdk-plugins-"));
	homes.push(home);
	return home;
}

describe("importStoreSdk", () => {
	it("loads the SDK from its plugin under HOBO_HOME", async () => {
		const home = hoboHome();
		const pkg = join(
			storeSdkPluginDir(ONE_PASSWORD_SDK_PLUGIN, { HOBO_HOME: home }),
			"node_modules",
			"@1password",
			"sdk",
		);
		mkdirSync(pkg, { recursive: true });
		writeFileSync(
			join(pkg, "package.json"),
			'{"name":"@1password/sdk","main":"./index.js"}',
		);
		writeFileSync(join(pkg, "index.js"), 'exports.source = "plugin";\n');
		const sdk = await importStoreSdk<{ source: string }>(
			ONE_PASSWORD_SDK_PLUGIN,
			"@1password/sdk",
			async () => ({ source: "package" }),
			{ HOBO_HOME: home },
		);
		expect(sdk.source).toBe("plugin");
	});

	it("falls back to the installed package without the plugin", async () => {
		const sdk = await importStoreSdk<{ source: string }>(
			ONE_PASSWORD_SDK_PLUGIN,
			"@1password/sdk",
			async () => ({ source: "package" }),
			{ HOBO_HOME: hoboHome() },
		);
		expect(sdk.source).toBe("package");
	});
});
