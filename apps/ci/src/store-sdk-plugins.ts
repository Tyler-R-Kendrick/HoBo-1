import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";

export const ONE_PASSWORD_SDK_PLUGIN = "secret-store-1password";
export const BITWARDEN_SDK_PLUGIN = "secret-store-bitwarden";

export function storeSdkPluginDir(
	plugin: string,
	env: NodeJS.ProcessEnv = process.env,
): string {
	const home = env.HOBO_HOME ? env.HOBO_HOME : join(homedir(), ".hobo");
	return join(home, "plugins", plugin);
}

export async function importStoreSdk<T>(
	plugin: string,
	specifier: string,
	importPackage: () => Promise<T>,
	env: NodeJS.ProcessEnv = process.env,
): Promise<T> {
	const dir = storeSdkPluginDir(plugin, env);
	if (!existsSync(join(dir, "node_modules", specifier, "package.json")))
		return importPackage();
	return createRequire(join(dir, "package.json"))(specifier) as T;
}

export const loadOnePasswordSdk = (): Promise<
	typeof import("@1password/sdk")
> =>
	importStoreSdk(
		ONE_PASSWORD_SDK_PLUGIN,
		"@1password/sdk",
		() => import("@1password/sdk"),
	);

export const loadBitwardenSdk = (): Promise<
	typeof import("@bitwarden/sdk-napi")
> =>
	importStoreSdk(
		BITWARDEN_SDK_PLUGIN,
		"@bitwarden/sdk-napi",
		() => import("@bitwarden/sdk-napi"),
	);
