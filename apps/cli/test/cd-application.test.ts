import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { packageApplication, readApplication } from "../src/cd-application.js";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import { openCdRuntime } from "../src/cd-runtime.js";

it("records portable application bytes through the authorized CLI and refuses incomplete or altered releases", async () => {
	const home = await mkdtemp(join(tmpdir(), "application-test-"));
	const opened = await openCdRuntime({
		env: {},
		home,
		cwd: home,
		simulate: false,
		now: () => Date.UTC(2026, 10, 12),
	});
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	const { host } = opened.value;
	try {
		const path = join(home, "application.json");
		const app = {
			schemaVersion: "hobo.application/v1",
			bindle: "hello",
			version: "1.0.0",
			kind: "static",
			platform: "portable",
			arch: "universal",
			entry: "index.html",
			files: ["index.html", "style.css"],
		};
		const record = () =>
			runCdDeploySubcommand(host, ["freight", "record"], {
				file: path,
				format: "json",
			});
		await writeFile(path, JSON.stringify(app));
		expect((await record()).ok).toBe(false);
		await writeFile(join(home, "index.html"), "hello");
		await writeFile(join(home, "style.css"), "body {}");
		const result = await record();
		expect(result.ok, result.message).toBe(true);
		await writeFile(
			path,
			JSON.stringify({ ...app, files: [...app.files].reverse() }),
		);
		expect((await record()).ok).toBe(true);
		const recorded = await host.cd.freight.list({});
		expect(recorded).toHaveLength(1);
		const manifest = recorded[0]?.manifest;
		if (!manifest) throw new Error("Missing release");
		expect(
			Buffer.from(
				(await readApplication(manifest, host.cd.artifacts)).entry,
			).toString(),
		).toBe("hello");
		await expect(
			readApplication(manifest, { get: async () => Buffer.from("corrupt") }),
		).rejects.toThrow();
		await writeFile(join(home, "index.html"), "next");
		expect((await record()).ok).toBe(true);
		expect(await host.cd.freight.list({})).toHaveLength(2);
		expect(
			Buffer.from(
				(await readApplication(manifest, host.cd.artifacts)).entry,
			).toString(),
		).toBe("hello");
		for (const illegal of [
			"../outside",
			"a\\b",
			"NUL",
			"INDEX.html",
			"index.html/file",
			".env",
			"file.p12",
		]) {
			await expect(
				packageApplication(
					{ ...app, files: [...app.files, illegal] },
					path,
					host.cd,
					host.ctx,
				),
			).rejects.toThrow();
		}
		if (process.platform !== "win32") {
			await symlink("index.html", join(home, "link"));
			await expect(
				packageApplication(
					{ ...app, files: [...app.files, "link"] },
					path,
					host.cd,
					host.ctx,
				),
			).rejects.toThrow();
		}
	} finally {
		await opened.value.close();
		await rm(home, { recursive: true, force: true });
	}
});
