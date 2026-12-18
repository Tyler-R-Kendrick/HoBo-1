import { mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";

export const HOBO_HOME_DIRNAME = ".hobo";

export type HoboHomeEnv = Readonly<Record<string, string | undefined>>;

export type AccountHome = () => string;

export class HoboHomeUnavailable extends Error {
	readonly code = "HOBO_HOME_UNAVAILABLE";

	constructor(
		reason: string,
		options: { readonly cause?: unknown; readonly remedy?: string } = {},
	) {
		super(
			`cannot use a HoBo home: ${reason}; ${options.remedy ?? "set HOBO_HOME or HOME"}`,
			options.cause === undefined ? undefined : { cause: options.cause },
		);
		this.name = "HoboHomeUnavailable";
	}
}

export function resolveHoboHome(
	env: HoboHomeEnv = process.env,
	account: AccountHome = homedir,
): string {
	const explicit = env.HOBO_HOME?.trim();
	if (explicit === undefined || explicit.length === 0)
		return join(userHome(env, account, undefined), HOBO_HOME_DIRNAME);
	const tilde =
		explicit === "~" ||
		explicit.startsWith("~/") ||
		explicit.startsWith(`~${sep}`);
	if (tilde) return join(userHome(env, account, explicit), explicit.slice(1));
	if (!isAbsolute(explicit))
		throw new HoboHomeUnavailable(
			`HOBO_HOME must be an absolute path (got ${JSON.stringify(explicit)})`,
			{ remedy: "set HOBO_HOME to an absolute path, or unset it" },
		);
	return explicit;
}

function userHome(
	env: HoboHomeEnv,
	account: AccountHome,
	tilde: string | undefined,
): string {
	const variable = process.platform === "win32" ? "USERPROFILE" : "HOME";
	const named = env[variable]?.trim();
	if (named !== undefined && named.length > 0)
		return absoluteUserHome(named, variable, variable);
	let home: string;
	try {
		home = account();
	} catch (error) {
		if (tilde === undefined)
			throw new HoboHomeUnavailable(
				`HOBO_HOME and ${variable} are unset and this account has no home directory`,
				{ cause: error, remedy: `set HOBO_HOME or ${variable}` },
			);
		throw new HoboHomeUnavailable(
			`HOBO_HOME is ${JSON.stringify(tilde)}, but ${variable} is unset and this account has no home directory for ~ to stand for`,
			{
				cause: error,
				remedy: `set HOBO_HOME to an absolute path, or set ${variable}`,
			},
		);
	}
	return absoluteUserHome(home, "the account's home directory", variable);
}

function absoluteUserHome(
	value: string,
	source: string,
	variable: string,
): string {
	if (isAbsolute(value)) return value;
	throw new HoboHomeUnavailable(
		`${source} must be an absolute path (got ${JSON.stringify(value)})`,
		{ remedy: `set HOBO_HOME to an absolute path, or set ${variable} to one` },
	);
}

function createOwnerOnly(home: string): void {
	try {
		mkdirSync(home, { mode: 0o700 });
	} catch (error) {
		const exists =
			error instanceof Error && "code" in error && error.code === "EEXIST";
		if (!exists || !statSync(home).isDirectory()) throw error;
	}
}

export function ensureHoboHome(home: string): string {
	try {
		mkdirSync(dirname(home), { recursive: true });
		createOwnerOnly(home);
	} catch (error) {
		const code =
			error instanceof Error && "code" in error ? String(error.code) : "";
		throw new HoboHomeUnavailable(
			`cannot create ${home} (${code || String(error)})`,
			{ cause: error, remedy: "set HOBO_HOME to a directory you can write" },
		);
	}
	return home;
}

export function prepareHoboHome(
	env: HoboHomeEnv = process.env,
	account: AccountHome = homedir,
): string {
	return ensureHoboHome(resolveHoboHome(env, account));
}
