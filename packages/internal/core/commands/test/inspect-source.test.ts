import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runSourceInspection } from "../src/shell/inspect-source.js";

it("inspects an unlinked checkout using the published example and no runtime", async () => {
	const cwd = mkdtempSync(join(tmpdir(), "hobo-inspect-"));
	try {
		const run = (...args: string[]) =>
			runSourceInspection([
				"inspect",
				"source",
				"--cwd",
				cwd,
				"--json",
				...args,
			]);
		const { stdout } = await runSourceInspection([
			"inspect",
			"source",
			"--help",
		]);
		const example = stdout
			.split("\n")
			.find((row) => row.startsWith("Example hobo.import.json  "))
			?.split("  ")[1];
		if (!example) throw new Error("Missing import example");
		writeFileSync(join(cwd, "hobo.import.json"), example);
		writeFileSync(join(cwd, "index.html"), "Hello");
		const first = await run("environment=staging");
		expect(first.exitCode).toBe(0);
		expect(JSON.parse(first.stdout)).toMatchObject({
			context: { projectDir: null, identity: null },
			data: {
				settings: { port: 4100 },
				requiresSnapshot: true,
				buildRequest: null,
				origin: { port: "hobo.import.json/staging" },
			},
		});
		const selected = await run("environment=staging", "port=4500");
		expect(JSON.parse(selected.stdout)).toMatchObject({
			data: { settings: { port: 4500 }, origin: { port: "invocation" } },
		});
		for (const option of [
			"port=70000",
			"unknown=value",
			"image=registry.example/image:latest",
			"root=../",
		]) {
			const refused = await run(option);
			expect(refused.exitCode).not.toBe(0);
			expect(refused.stdout + refused.stderr).toContain("HOBO_CLI_USAGE");
		}
		expect((await run("port=4000", "port=4500")).exitCode).not.toBe(0);
		expect(readdirSync(cwd).sort()).toEqual(["hobo.import.json", "index.html"]);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
