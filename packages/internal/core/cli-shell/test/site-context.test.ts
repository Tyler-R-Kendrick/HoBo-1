import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	defaultContextFactory,
	NoBindleError,
	parseArgv,
	verbHelpText,
} from "../src/index.js";

let root: string;
let site: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "hobo-folder-"));
	site = join(root, "dist");
	await mkdir(site);
	await writeFile(join(site, "index.html"), "<h1>Hello</h1>");
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

function context(cwd: string, verb: string) {
	const { flags } = parseArgv([verb], { cwd });
	return defaultContextFactory({
		cwd,
		verb,
		env: {},
		flags,
		args: [],
		requiresProject: true,
	});
}

it("starts from the specified site even when a parent declares an app", async () => {
	await writeFile(join(root, "bindle.ts"), "");
	expect((await context(site, "up")).projectDir).toBe(site);
	expect((await context(site, "build")).projectDir).toBe(root);
});

it("does not treat a static page as a project marker for descendants or other commands", async () => {
	const assets = join(site, "assets");
	await mkdir(assets);
	await expect(context(assets, "up")).rejects.toBeInstanceOf(NoBindleError);
	await expect(context(site, "dev")).rejects.toBeInstanceOf(NoBindleError);
});

it("explains the local review and cleanup sequence", () => {
	const help = verbHelpText("up");
	for (const line of [
		"index.html",
		"hobo up --cwd ./dist --what-if",
		"hobo up --cwd ./dist",
		"hobo down --cwd ./dist",
	])
		expect(help).toContain(line);
});
