import { describe, expect, it } from "vitest";
import { launchSteps, readLaunch } from "./first-launch.js";

const digest = `sha256:${"a".repeat(64)}`;
const site = {
	command: "up",
	mode: "local",
	projectDir: "/work/dist",
	contentFingerprint: digest,
	staticSite: { entry: "index.html", files: 2, bytes: 121 },
};
const live = {
	...site,
	bindleName: "site-123",
	deploymentId: "lease",
	providerId: "@hobo/provider-local-host",
	componentHost: "local",
	probe: { status: 200 },
	primaryUrl: "http://127.0.0.1:18999",
};
const base = { ok: true, verb: "up", code: "HOBO_OK" };
const preview = JSON.stringify({
	...base,
	status: "ok",
	data: { ...site, bindle: "site-123", whatIf: true },
});
function start(changes = {}) {
	return JSON.stringify({
		...base,
		status: "deployed",
		data: { ...live, ...changes },
	});
}
describe("first launch", () => {
	it("previews, starts and stops only a dedicated folder", () => {
		expect(
			launchSteps("site", "./docs/dist", true).map((row) => row.line),
		).toEqual([
			"pnpm --silent hobo up --cwd ./docs/dist --what-if --json",
			"pnpm --silent hobo up --cwd ./docs/dist --json",
			"pnpm --silent hobo down --cwd ./docs/dist --json",
		]);
		for (const unsafe of [
			"/",
			".",
			"../parent",
			"./.git",
			"dir/../../home",
			"--simulate",
			"site;echo",
			"site\n",
			"site $(id)",
			"https://host/app",
		]) {
			expect(launchSteps("site", unsafe, false)).toEqual([]);
		}
	});
	it("only offers inspection and preview for other sources", () => {
		expect(
			launchSteps("checkout", "/work/project", false).map((x) => x.line),
		).toEqual(["hobo inspect source --cwd /work/project --json"]);
		expect(launchSteps("release", digest, true).map((x) => x.line)).toEqual([
			`pnpm --silent hobo cd releases show ${digest} --json`,
			`pnpm --silent hobo deploy camp enroll ${digest} --json`,
		]);
		expect(launchSteps("release", digest + " --reviewed", true)).toEqual([]);
	});
	it("pairs local HTTP evidence with the selected directory and exact preview", () => {
		expect(readLaunch(preview, start(), "./dist")).toEqual({
			url: live.primaryUrl,
			files: 2,
			reused: false,
		});
		expect(
			readLaunch(preview, start({ reused: true }), "/work/dist/")?.reused,
		).toBe(true);
		expect(readLaunch(preview, start(), "./other")).toBeUndefined();
		for (const change of [
			{ contentFingerprint: `sha256:${"b".repeat(64)}` },
			{ projectDir: "/other/dist" },
			{ mode: "remote" },
			{ bindleName: "different" },
			{ providerId: "remote" },
			{ probe: { status: 404 } },
			{ staticSite: { ...site.staticSite, files: 3 } },
			...[
				"https://server",
				"http://127.0.0.1:8888@host",
				"http://127.0.0.1:8010/?secret",
				"http://127.0.0.1:99999",
				"http://127.0.0.1:80",
			].map((primaryUrl) => ({ primaryUrl })),
		])
			expect(readLaunch(preview, start(change), "./dist")).toBeUndefined();
		for (const bad of ["{", "null", preview, " ".repeat(17000) + start()])
			expect(readLaunch(preview, bad, "./dist")).toBeUndefined();
	});
});
