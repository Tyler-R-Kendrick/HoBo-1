import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runCdDeploySubcommand } from "../src/cd-deploy.js";
import { installMachine } from "../src/cd-machine.js";
import { openCdRuntime } from "../src/cd-runtime.js";

it("promotes, reconciles and reads a real retained static application through a configured Camp", async () => {
	const home = await mkdtemp(join(tmpdir(), "cd-machine-"));
	const root = join(home, "installed");
	await mkdir(root);
	const camp = "east/shop";
	const file = join(home, "targets.json");
	const topology = join(home, "topology.json");
	await writeFile(
		topology,
		JSON.stringify({
			camps: [
				{
					campId: camp,
					yardId: "east",
					provider: "hobo-application",
					envType: "staging",
				},
			],
		}),
	);
	const opened = await openCdRuntime({
		env: { HOBO_CD_APPLICATION_TARGETS: file },
		home,
		cwd: home,
		simulate: false,
		topologyFiles: [topology],
	});
	if (!opened.ok) throw new Error(JSON.stringify(opened.reasons));
	const { host, cd, ctx } = opened.value;
	try {
		await writeFile(
			join(home, "app.json"),
			JSON.stringify({
				schemaVersion: "hobo.application/v1",
				bindle: "shop",
				kind: "static",
				arch: "universal",
				platform: "portable",
				entry: "index.html",
				version: "1",
				files: ["index.html"],
			}),
		);
		await writeFile(join(home, "index.html"), "hello");
		const result = await runCdDeploySubcommand(host, ["freight", "record"], {
			file: "app.json",
			format: "json",
		});
		expect(result.ok, result.message).toBe(true);
		const [first] = await cd.freight.list({});
		if (!first) throw new Error("No release");
		const allow = async (bind: string) =>
			writeFile(
				file,
				JSON.stringify([
					{
						tenant: ctx.tenant,
						camp,
						bindle: bind,
						allowed: [first.freightId],
						delivery: { type: "machine", root },
					},
				]),
			);
		await allow("different");
		const promote = await runCdDeploySubcommand(
			host,
			["promote", first.alias],
			{ camp, format: "json" },
		);
		expect(promote.ok, JSON.stringify(promote)).toBe(true);
		const tick = async () => {
			await cd.promotions.tick(ctx);
			await cd.rollouts.tick(ctx);
		};
		await tick();
		const reconcile = () =>
			runCdDeploySubcommand(host, ["reconcile"], { camp, format: "json" });
		expect(JSON.stringify(await reconcile())).toContain("BLOCKED");
		await expect(readFile(join(root, "active.json"))).rejects.toThrow();
		await allow("shop");
		const out = await reconcile();
		expect(out.ok, JSON.stringify(out)).toBe(true);
		expect(JSON.stringify(out)).toContain("CONVERGED");
		expect(
			await readFile(
				join(root, first.freightId.slice(7), "index.html"),
				"utf8",
			),
		).toBe("hello");
		expect(await readFile(join(root, "active.json"), "utf8")).toContain(
			first.freightId,
		);
	} finally {
		await opened.value.close();
		await rm(home, { recursive: true, force: true });
	}
});
it("checks service readiness, rolls back an unhealthy version and fences stale writers", async () => {
	const root = await mkdtemp(join(tmpdir(), "cd-activate-"));
	const changes: string[] = [];
	let fail = false;
	const service = {
		async change(name: string, action: string) {
			changes.push(name + action);
			if (fail) {
				fail = false;
				throw new Error("restart failed");
			}
		},
		async healthy() {
			return true;
		},
	};
	const target = {
		type: "machine" as const,
		root,
		service: { name: "shop", port: 8010 },
	};
	const entry = Buffer.from("a");
	const app = {
		spec: {
			schemaVersion: "hobo.application/v1" as const,
			bindle: "shop",
			kind: "service" as const,
			platform: "portable" as const,
			arch: "universal" as const,
			entry: "app.js",
			version: "1",
			files: ["app.js"],
		},
		files: new Map([["app.js", entry]]),
		entry,
	};
	const release = {
		app,
		owner: "one",
		freight: `sha256:${"a".repeat(64)}`,
		fence: 2n,
		write: true,
		signal: new AbortController().signal,
	};
	try {
		expect(
			await installMachine(target, { ...release, write: false }, service),
		).toBe(false);
		expect(await installMachine(target, release, service)).toBe(true);
		expect(await installMachine(target, release, service)).toBe(true);
		expect(changes).toHaveLength(1);
		fail = true;
		await expect(
			installMachine(
				target,
				{ ...release, freight: `sha256:${"b".repeat(64)}`, fence: 3n },
				service,
			),
		).rejects.toThrow();
		expect(changes).toHaveLength(3);
		expect(await readFile(join(root, "active.json"), "utf8")).toContain(
			release.freight,
		);
		await expect(installMachine(target, release, service)).rejects.toThrow(
			/Stale/,
		);
		await expect(
			installMachine(target, { ...release, owner: "two", fence: 4n }, service),
		).rejects.toThrow();
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
