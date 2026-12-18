import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { parseLockfile } from "../lib/pnpm-lockfile.mts";

const projects = {
	lint: ["@biomejs/biome", "@oxlint/plugins", "oxlint"],
	examples: ["oxc-transform"],
};

export function toolProject(source: string, name: keyof typeof projects) {
	const tools = projects[name];
	const lock = parseLockfile(source);
	const root = new Map(lock.importers.get(".")?.deps);
	const devDependencies: Record<string, string> = {};
	const entries: string[] = [];
	for (const name of tools) {
		const version = root.get(name);
		if (
			!version ||
			!/^\d+\.\d+\.\d+$/u.test(version) ||
			!lock.packages.has(`${name}@${version}`) ||
			!lock.snapshots.has(`${name}@${version}`)
		) {
			throw new Error(`Expected a locked registry version of ${name}`);
		}
		devDependencies[name] = version;
		entries.push(
			`      '${name}':\n        specifier: ${version}\n        version: ${version}`,
		);
	}
	const packages = source.indexOf("\npackages:\n");
	if (!source.startsWith("lockfileVersion: '9.0'\n") || packages < 0)
		throw new Error("Unsupported pnpm lockfile format");
	return {
		manifest: JSON.stringify({ private: true, devDependencies }),
		lockfile: `lockfileVersion: '9.0'\nimporters:\n  .:\n    devDependencies:\n${entries.join("\n")}${source.slice(packages)}`,
	};
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const name = process.argv[2];
	if (name !== "lint" && name !== "examples")
		throw new Error("Specify lint or examples");
	const project = toolProject(readFileSync("pnpm-lock.yaml", "utf8"), name);
	const dir = `.tmp/${name}-tools`;
	mkdirSync(dir, { recursive: true });
	writeFileSync(`${dir}/package.json`, project.manifest);
	writeFileSync(`${dir}/pnpm-lock.yaml`, project.lockfile);
}
