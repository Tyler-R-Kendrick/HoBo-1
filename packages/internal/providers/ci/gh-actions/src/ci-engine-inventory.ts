import { constants } from "node:fs";
import { access, readdir } from "node:fs/promises";
import { join } from "node:path";

export const CI_ENGINE_PACKAGE_IDS: Readonly<Record<string, string>> =
	Object.freeze({
		"gh-actions": "gh-actions",
		vercel: "vercel",
		dagger: "dagger",
		cf: "cf",
		ado: "ado",
	});

export const DEFAULT_CI_ENGINE_ID = "gh-actions";

const engineIdPattern = /^[a-z][a-z0-9-]{0,62}$/;

export function isKnownCiEngineId(value: string): boolean {
	return engineIdPattern.test(value) && knownEngineIds().includes(value);
}

export function knownEngineIds(): readonly string[] {
	return Object.freeze(
		[...new Set(Object.values(CI_ENGINE_PACKAGE_IDS))].sort(),
	);
}

const CI_ENGINE_APPS: Readonly<Record<string, readonly string[]>> =
	Object.freeze({ vercel: ["apps", "relay"] });

async function readable(path: string): Promise<boolean> {
	try {
		await access(path, constants.R_OK);
		return true;
	} catch {
		return false;
	}
}

export async function inventoryCiEnginesFromRepository(
	repositoryRoot: string,
): Promise<readonly string[]> {
	const packagesDir = join(
		repositoryRoot,
		"packages",
		"internal",
		"providers",
		"ci",
	);
	let entries: string[] = [];
	if (await readable(packagesDir)) {
		try {
			entries = await readdir(packagesDir);
		} catch {
			entries = [];
		}
	}
	for (const [engine, path] of Object.entries(CI_ENGINE_APPS))
		if (await readable(join(repositoryRoot, ...path))) entries.push(engine);
	const discovered = entries
		.filter((name) => Object.hasOwn(CI_ENGINE_PACKAGE_IDS, name))
		.map((name) => CI_ENGINE_PACKAGE_IDS[name])
		.filter((id): id is string => id !== undefined);
	const unique = [...new Set(discovered)].sort();
	return unique.length > 0 ? unique : [DEFAULT_CI_ENGINE_ID];
}

export function normalizeCiEngineSelection(input: {
	readonly configured?: readonly string[];
	readonly cli?: readonly string[];
	readonly inventory: readonly string[];
}): readonly string[] {
	const requested =
		input.cli && input.cli.length > 0
			? input.cli
			: input.configured && input.configured.length > 0
				? input.configured
				: input.inventory;
	const allowed = new Set(input.inventory);
	for (const engine of requested) {
		if (!isKnownCiEngineId(engine) || !allowed.has(engine))
			throw new Error(`unknown or unavailable CI engine: ${engine}`);
	}
	return Object.freeze([...requested]);
}
