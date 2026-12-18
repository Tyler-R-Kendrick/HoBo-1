import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
	fingerprintLocalDeployment,
	materializeLocalDeploymentSnapshot,
} from "../src/local-deployment-fingerprint.js";

it("fingerprints authored code and raw packaged artifacts while ignoring private state and temporary files", async () => {
	const project = await mkdtemp(join(tmpdir(), "hobo-deploy-inputs-"));
	const home = join(project, "configured-home");
	try {
		await mkdir(join(project, "src"));
		await writeFile(join(project, "src/app.ts"), "export const version = 1;");
		await expect(fingerprintLocalDeployment(project, project)).rejects.toThrow(
			"HOBO_HOME must be separate",
		);
		const initial = await fingerprintLocalDeployment(project, home);
		for (const path of [
			".git/index",
			"node_modules/dependency/index.js",
			".hobo/local-deployment.json",
			".hobo/local-deployment-events/events.sqlite",
			"configured-home/yard.json",
			"debug.log",
			"src/app.ts.swp",
			"editor.tmp",
			".hobo-codegen-stage/generated.ts",
		]) {
			const file = join(project, path);
			await mkdir(join(file, ".."), { recursive: true });
			await writeFile(file, "private or temporary state");
		}
		expect(await fingerprintLocalDeployment(project, home)).toBe(initial);
		const source = join(project, "src/app.ts");
		if (process.platform !== "win32") {
			const initialMode = (await stat(source)).mode & 0o777;
			await chmod(source, initialMode & ~0o222);
			expect(await fingerprintLocalDeployment(project, home)).toBe(initial);
			await chmod(source, (initialMode & ~0o222) | 0o100);
			expect(await fingerprintLocalDeployment(project, home)).not.toBe(initial);
			await chmod(source, initialMode);
		}
		await writeFile(source, "export const version = 2;");
		const changedSource = await fingerprintLocalDeployment(project, home);
		expect(changedSource).not.toBe(initial);
		await mkdir(join(project, ".hobo/build/assets"), { recursive: true });
		const asset = join(project, ".hobo/build/assets/binary.tmp");
		await writeFile(asset, new Uint8Array([0, 255, 128, 1]));
		const packaged = await fingerprintLocalDeployment(project, home);
		expect(packaged).not.toBe(changedSource);
		await writeFile(asset, new Uint8Array([0, 254, 128, 1]));
		expect(await fingerprintLocalDeployment(project, home)).not.toBe(packaged);
	} finally {
		await rm(project, { recursive: true, force: true });
	}
});

it("carries a tsconfig extends chain from outside the project into the approved snapshot", async () => {
	const workspace = await mkdtemp(join(tmpdir(), "hobo-deploy-extends-"));
	const project = join(workspace, "examples/app");
	const home = join(workspace, "home");
	try {
		await mkdir(join(project, "src"), { recursive: true });
		await writeFile(join(project, "src/app.ts"), "export const ok = 1;");
		await writeFile(
			join(project, "tsconfig.json"),
			'{ "extends": "../../tsconfig.base.json", "compilerOptions": { "rootDir": "." } }',
		);
		await writeFile(
			join(workspace, "tsconfig.base.json"),
			'{ "extends": "./tsconfig.strict.json", "compilerOptions": { "target": "es2022" } }',
		);
		await writeFile(
			join(workspace, "tsconfig.strict.json"),
			'{ "compilerOptions": { "strict": true } }',
		);
		const approved = await fingerprintLocalDeployment(project, home);
		const snapshot = await materializeLocalDeploymentSnapshot(
			project,
			home,
			approved,
		);
		const config = JSON.parse(
			await readFile(join(snapshot, "tsconfig.json"), "utf8"),
		);
		expect(config.extends).toMatch(/^\.\/\.hobo-extends\/[a-f0-9]{32}\.json$/u);
		const base = JSON.parse(
			await readFile(join(snapshot, config.extends), "utf8"),
		);
		expect(base.compilerOptions).toEqual({ target: "es2022" });
		const strict = JSON.parse(
			await readFile(join(snapshot, ".hobo-extends", base.extends), "utf8"),
		);
		expect(strict.compilerOptions).toEqual({ strict: true });
		expect(await fingerprintLocalDeployment(snapshot, home)).toBe(approved);

		await writeFile(
			join(workspace, "tsconfig.strict.json"),
			'{ "compilerOptions": { "strict": false } }',
		);
		expect(await fingerprintLocalDeployment(project, home)).not.toBe(approved);
		await writeFile(
			join(workspace, "tsconfig.strict.json"),
			'{ "compilerOptions": { "paths": { "x": ["./x"] } } }',
		);
		await expect(fingerprintLocalDeployment(project, home)).rejects.toThrow(
			"sets a path option",
		);
	} finally {
		await rm(workspace, { recursive: true, force: true });
	}
});
