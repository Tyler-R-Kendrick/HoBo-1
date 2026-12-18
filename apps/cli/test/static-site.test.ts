import { execFile } from "node:child_process";
import {
	link,
	mkdir,
	mkdtemp,
	readdir,
	rm,
	symlink,
	truncate,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createCommandShell } from "@hobo/commands/shell";
import { expect, it, type TestContext } from "vitest";
import { createBrokerAwareUpCommand } from "../src/broker-up-command.js";
import { isJsonObject, isJsonString, parseJsonObject } from "../src/json.js";
import { readLocalDeployment } from "../src/local-deployment.js";
import { runSourceInspection } from "../src/source-inspection.js";
import { inspectStaticSite, UnsafeStaticSite } from "../src/static-site.js";

const exec = promisify(execFile);
const bin = fileURLToPath(new URL("../dist/bin/hobo.js", import.meta.url));
const page =
	"<!doctype html><title>Welcome ☀</title><script src='/app.js'></script>";
const script = "throw new Error('browser asset was executed on the host')";
const icon = Buffer.from([137, 80, 78, 71, 0, 240, 190]);

async function fixture({ onTestFinished }: TestContext) {
	const root = await mkdtemp(join(tmpdir(), "hobo-static-"));
	onTestFinished(() => rm(root, { recursive: true, force: true }));
	const site = join(root, "dist");
	const home = join(root, "home");
	await mkdir(join(site, "assets"), { recursive: true });
	await writeFile(join(site, "index.html"), page);
	await writeFile(join(site, "app.js"), script);
	await writeFile(join(site, "assets", "logo.png"), icon);
	const env = {
		PATH: process.env.PATH,
		HOME: root,
		HOBO_HOME: home,
		HOBO_PORTLESS: "0",
	};
	const run = async (...args: string[]) => {
		const { stdout } = await exec(
			process.execPath,
			[bin, ...args, "--cwd", "./dist", "--json"],
			{ cwd: root, env, timeout: 180_000 },
		);
		return parseJsonObject(stdout);
	};
	return { root, site, home, run, env };
}

it("inspects and previews browser assets, places the same bytes on a fresh Yard, reuses and replaces the lease, then stops", async (context) => {
	const { root, site, run } = await fixture(context);
	await mkdir(join(root, "src"));
	await writeFile(join(root, "src", "bindle.mjs"), script);
	const staticSite = {
		entry: "index.html",
		files: 3,
		bytes: Buffer.byteLength(page) + Buffer.byteLength(script) + icon.length,
	};
	expect(await run("inspect", "source")).toMatchObject({
		ok: true,
		data: { staticSite, settings: { kind: "static", build: [] } },
		context: { projectDir: null, clients: { runtime: "offline" } },
	});
	expect(await run("doctor")).toMatchObject({ ok: true });
	const preview = await run("up", "--what-if");
	expect(preview).toMatchObject({
		ok: true,
		data: { mode: "local", whatIf: true, staticSite },
	});
	expect(await readdir(site)).not.toContain(".hobo");
	if (!isJsonObject(preview.data)) throw new Error("Missing preview");
	try {
		const up = await run("up");
		expect(up).toMatchObject({
			status: "deployed",
			data: {
				mode: "local",
				staticSite,
				reused: false,
				probe: { status: 200 },
				componentHost: "local",
				contentFingerprint: preview.data.contentFingerprint,
			},
		});
		const receipt = await readLocalDeployment(site);
		if (!receipt) throw new Error("Missing local deployment receipt");
		expect(up).toMatchObject({
			data: {
				primaryUrl: receipt.primaryUrl,
				deploymentId: receipt.leaseId,
				providerId: receipt.providerId,
				campId: receipt.campId,
				brokerId: receipt.brokerId,
				contentFingerprint: receipt.contentFingerprint,
			},
		});
		const url = receipt.primaryUrl;
		expect(new URL(url).hostname).toBe("127.0.0.1");
		expect(await (await fetch(url)).text()).toBe(page);
		const module = await fetch(`${url}/app.js?v=42`);
		expect(module.headers.get("content-type")).toContain("javascript");
		expect(await module.text()).toBe(script);
		expect(
			Buffer.from(await (await fetch(`${url}/assets/logo.png`)).arrayBuffer()),
		).toEqual(icon);
		for (const path of [
			".hobo/local-deployment.token",
			"%2ehobo/local-deployment.json",
			"%2fetc%2fpasswd",
			"missing",
		]) {
			expect((await fetch(`${url}/${path}`)).status).toBe(404);
		}
		expect((await fetch(url, { method: "HEAD" })).status).toBe(200);
		expect((await fetch(url, { method: "POST" })).status).toBe(405);
		expect(await run("up")).toMatchObject({
			data: { reused: true, deploymentId: receipt.leaseId, primaryUrl: url },
		});
		await writeFile(join(site, "index.html"), "Changed");
		expect(await (await fetch(url)).text()).toBe(page);
		const replacement = await run("up");
		expect(replacement).toMatchObject({
			data: { reused: false, probe: { status: 200 } },
		});
		const data = replacement.data;
		if (!isJsonObject(data) || !isJsonString(data.primaryUrl))
			throw new Error("Missing replacement");
		expect(data.contentFingerprint).not.toBe(receipt.contentFingerprint);
		expect(await (await fetch(data.primaryUrl)).text()).toBe("Changed");
		expect(await run("down")).toMatchObject({
			status: "destroyed",
			data: { deploymentId: data.deploymentId },
		});
		expect(await readLocalDeployment(site)).toBeUndefined();
		await expect(fetch(data.primaryUrl)).rejects.toThrow();
	} finally {
		if (await readLocalDeployment(site)) await run("down");
	}
}, 450_000);

it("never starts or tears down the parent of an empty export", async (context) => {
	const { site, root, env } = await fixture(context);
	await writeFile(join(root, "bindle.ts"), script);
	await rm(site, { recursive: true });
	await mkdir(site);
	for (const verb of ["up", "down"]) {
		await expect(
			exec(
				process.execPath,
				[bin, verb, "--cwd", "./dist", "--what-if", "--json"],
				{ cwd: root, env, timeout: 120000 },
			),
		).rejects.toMatchObject({
			stdout: expect.stringContaining("HOBO_STATIC_SITE_UNSAFE"),
		});
	}
	expect(await readdir(root)).not.toContain(".hobo");
}, 260000);

it("keeps source, private files, links and oversized output out of the approved snapshot", async (context) => {
	const { site, root, env } = await fixture(context);
	const command = createCommandShell({
		commands: { up: createBrokerAwareUpCommand({ env }) },
	});
	const args = ["--cwd", site, "--json"];
	const secret = join(root, "private");
	await writeFile(secret, "hidden sentinel");
	for (const path of [
		".env.local",
		".git",
		"assets/.npmrc",
		"src",
		"node_modules",
		"server.js",
		"package.json",
		"hobo.bindle.json",
		"entry.js.map",
		"secret.key",
		"assets/credentials.js",
		"assets/leak.js",
		"assets/hard.html",
		"big.png",
	]) {
		const file = join(site, path);
		if (path.endsWith("leak.js")) await symlink(secret, file);
		else if (path.endsWith("hard.html")) await link(secret, file);
		else if ([".git", "node_modules", "src"].includes(path)) await mkdir(file);
		else await writeFile(file, "hidden sentinel");
		if (path === "big.png") await truncate(file, 16 * 1024 * 1024 + 1);
		for (const result of [
			await runSourceInspection(["inspect", "source", ...args]),
			await command.run(["up", ...args]),
		]) {
			expect(result.exitCode).toBe(1);
			expect(parseJsonObject(result.stdout)).toMatchObject({
				code: "HOBO_STATIC_SITE_UNSAFE",
				ok: false,
			});
			expect(result.stdout + result.stderr).not.toContain("hidden sentinel");
		}
		await rm(file, { recursive: true, force: true });
	}
	await symlink(root, join(site, ".hobo"));
	await expect(inspectStaticSite(site)).rejects.toThrow(UnsafeStaticSite);
	expect(await readdir(root)).not.toContain("home");
});

it("refuses remote placement and financial fallback before starting local hosting", async (context) => {
	const { site, env } = await fixture(context);
	const command = createCommandShell({
		commands: { up: createBrokerAwareUpCommand({ env }) },
	});
	const invoke = async (...args: string[]) =>
		parseJsonObject(
			(await command.run(["up", "--cwd", site, "--json", ...args])).stdout,
		);
	expect(await invoke("--broker", "https://example.invalid")).toMatchObject({
		ok: false,
		code: "HOBO_STATIC_SITE_LOCAL_ONLY",
	});
	expect(await invoke("--budget-id", "budget")).toMatchObject({
		ok: false,
		code: "HOBO_HOSTING_AUTHORITY_REQUIRED",
	});
	expect(await readdir(site)).not.toContain(".hobo");
});

it("distinguishes the existing Bindle and pinned registry handoffs", async (context) => {
	const { root } = await fixture(context);
	const inspect = (...args: string[]) =>
		runSourceInspection([
			"inspect",
			"source",
			"--cwd",
			root,
			"--json",
			...args,
		]);
	const image = await inspect(
		`image=registry.example/team/app@sha256:${"a".repeat(64)}`,
		"port=8080",
	);
	expect(parseJsonObject(image.stdout)).toMatchObject({
		ok: true,
		data: {
			nextSteps: expect.arrayContaining([
				expect.stringContaining("hobo deploy promote"),
			]),
		},
		message: expect.stringContaining("hobo deploy camp list --yard"),
	});
	await writeFile(join(root, "hobo.bindle.json"), "{}");
	const bindle = await inspect();
	expect(parseJsonObject(bindle.stdout)).toMatchObject({
		ok: false,
		remediation: [expect.stringContaining("hobo up --what-if")],
	});
});
