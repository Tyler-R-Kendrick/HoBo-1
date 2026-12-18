import { journey } from "../scripts/github-journey.mts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempDisposable } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright";
import { isJsonObject } from "../../../../apps/cli/dist/json.js";
import type { RelayResult } from "../scripts/adapter.mts";
import { service } from "../scripts/serve.mts";

const host = "fixture--4311--preview.chatgpt.site",
	origin = "https://" + host;
const revision = "c".repeat(40);
const names = [
	"HOBO_CI_GITHUB_APP_ID",
	"HOBO_CI_BOOTSTRAP_ACCOUNT_ID",
	"HOBO_CI_CONFIG_JSON",
];
const title = "CI relay";

const sentinel = "synthetic-value-".repeat(3);
const result = (
	status: RelayResult["status"],
	session: boolean,
	code = "FIXTURE",
): RelayResult => ({ status, session, code, missing: [], invalid: [] });
await using work = await mkdtempDisposable(join(tmpdir(), "interaction-"));
let accessible = false,
	ready = false,
	answers = 0,
	approvals = 0,
	installed = false;
await using http = service({
	github: journey({
		repo: "widget/relay",
		origin,
		revision,
		record: join(work.path, "journal"),
		owner: async () => undefined,
		signal: new AbortController().signal,
		ready: () => false,
	}),
	host,
	revision,
	cwd: work.path,
	record: join(work.path, "journal"),
	inspect: async () => ({
		commit: installed ? revision : "b".repeat(40),
		ready: installed,
		writer: false,
		missing: installed ? [] : names,
		invalid: [],
		verifiedAt: Date.now(),
	}),
	adapter: async ({ mode, request, beforeMutation }) => {
		if (!accessible)
			return result("blocked", false, "HOBO_OWNER_REUSE_UNAVAILABLE");
		if (mode === "probe")
			return ready
				? result("ready", true)
				: {
						...result("blocked", true, "HOBO_CI_RELAY_CONFIG_INCOMPLETE"),
						missing: names,
					};
		const keys = mode === "repair" ? [names[2]] : ["approved"];
		const response = await request?.("elicitation/create", {
			mode: "form",
			requestedSchema: {
				type: "object",
				required: keys,
				properties: Object.fromEntries(
					keys.map((key) => [
						key,
						{ type: key === "approved" ? "boolean" : "string" },
					]),
				),
			},
		});
		assert(
			isJsonObject(response) &&
				response.action === "accept" &&
				isJsonObject(response.content),
		);
		if (mode === "repair") {
			assert.deepEqual(Object.keys(response.content), [names[2]]);
			assert.equal(response.content[names[2]], sentinel);
			beforeMutation?.();
			answers++;
			ready = true;
			return result("repaired", true);
		}
		assert.equal(response.content.approved, true);
		beforeMutation?.();
		approvals++;
		installed = true;
		return result("deployed", true);
	},
});
http.listen(0, "127.0.0.1");
await once(http, "listening");
const address = http.address();
assert(address && typeof address === "object");
const port = address.port;
const browser = await chromium.launch({
	executablePath: "/usr/bin/chromium",
	args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
let dropBefore = true,
	dropAfter = true;
let offline = false,
	leaks = 0,
	replay: Buffer | undefined;
const errors: string[] = [];
const timed: Record<string, number[]> = {};
try {
	const context = await browser.newContext({
		viewport: { width: 390, height: 870 },
		colorScheme: "dark",
	});
	context.setDefaultTimeout(12000);
	context.on("page", (p) => p.on("pageerror", (e) => errors.push(e.name)));
	await context.route("**/*", async (route) => {
		const req = route.request(),
			url = new URL(req.url());
		if (url.origin === "https://chatgpt.com")
			return route.fulfill({
				contentType: "text/html",
				headers: {
					"Permissions-Policy": "clipboard-write=(),clipboard-read=()",
				},
				body:
					'<style>*{margin:0;border:none}iframe{width:100%;height:100vh}</style><iframe sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox" src="' +
					origin +
					'/"></iframe>',
			});
		if (
			url.origin !== origin ||
			url.search ||
			req.postData()?.includes(sentinel)
		) {
			leaks++;
			return route.abort();
		}
		if (offline && url.pathname === "/state") return route.abort();
		const headers: Record<string, string> = {
			host,
			"x-forwarded-proto": "https",
		};
		const h = await req.allHeaders();
		for (const key of [
			"origin",
			"content-type",
			"x-relay-request",
			"sec-fetch-site",
			"sec-fetch-dest",
		])
			if (h[key]) headers[key] = h[key];
		if (req.isNavigationRequest())
			headers["sec-fetch-dest"] = url.pathname === "/" ? "iframe" : "document";
		const body = req.postDataBuffer();
		if (
			dropBefore &&
			url.pathname === "/exchange" &&
			body &&
			JSON.parse(body.toString()).seq === 2
		) {
			dropBefore = false;
			return route.abort();
		}
		if (url.pathname === "/exchange" && body) replay = body;
		const start = performance.now();
		const response = await new Promise<{
			body: Buffer;
			status: number;
			headers: Record<string, string>;
		}>((resolve, reject) => {
			const q = request(
				{
					hostname: "127.0.0.1",
					port,
					path: url.pathname,
					headers,
					method: req.method(),
				},
				(r) => {
					const chunks: Buffer[] = [];
					r.on("data", (x) => chunks.push(x));
					r.on("end", () =>
						resolve({
							status: r.statusCode ?? 0,
							body: Buffer.concat(chunks),
							headers: Object.fromEntries(
								Object.entries(r.headers)
									.filter(
										([k]) =>
											![
												"transfer-encoding",
												"content-length",
												"connection",
												"keep-alive",
												"date",
											].includes(k),
									)
									.map(([k, v]) => [k, String(v)]),
							),
						}),
					);
				},
			);
			q.on("error", reject);
			q.end(body ?? undefined);
		});
		if (response.body.includes(sentinel)) leaks++;
		timed[url.pathname] ??= [];
		timed[url.pathname].push(Math.ceil(performance.now() - start));
		if (
			dropAfter &&
			url.pathname === "/exchange" &&
			body &&
			JSON.parse(body.toString()).seq === 0
		) {
			dropAfter = false;
			return route.abort();
		}
		await route.fulfill(response).catch(() => {});
	});
	const shell = await context.newPage();
	await shell.goto("https://chatgpt.com/");
	const f = shell.frames().find((item) => item.url() === origin + "/");
	assert(f);
	await f.getByText(title, { exact: true }).waitFor();
	await f.getByText("3 settings need attention").waitFor();
	assert(
		!/\bhobo\b/i.test(
			(await f.locator("body").innerText()).replaceAll(
				"hobo-ci.vercel.app",
				"",
			),
		),
	);
	assert.equal(await f.locator("input").count(), 0);
	assert.equal(
		await f
			.getByText(/GitHub App ID|GitHub App client ID|Owner account ID/)
			.count(),
		0,
	);
	assert.equal(
		await f
			.getByRole("link", { name: /View installed Apps/ })
			.getAttribute("href"),
		"https://github.com/organizations/widget/settings/installations",
	);
	const check = f.getByRole("button", { name: "Check installation" });
	await check.focus();
	await check.press("Enter");
	await f
		.getByText(/The saved connection is still unavailable/)
		.waitFor({ timeout: 4000 });
	assert.equal(
		await f
			.getByRole("button", { name: /install app|new app|create|authorize/i })
			.count(),
		0,
	);
	offline = true;
	await f.getByText(/^Reconnecting/).waitFor();
	offline = false;
	await shell.evaluate(() => window.dispatchEvent(new Event("online")));
	await f.getByText("3 settings need attention").waitFor();
	assert.equal(await f.locator("input").count(), 0);
	if (process.argv[2])
		await shell.screenshot({ path: process.argv[2] + "/confirmation.png" });
	const popup = context.waitForEvent("page");
	await f.getByRole("link", { name: "Open in browser" }).click();
	const external = await popup;
	await external.waitForURL(origin + "/open");
	assert.equal(external.url(), origin + "/open");
	await external.getByText("3 settings need attention").waitFor();
	await shell.bringToFront();
	accessible = true;
	await f.getByRole("button", { name: "Retry recovery" }).click();
	await f.getByText("Private form ready").waitFor();
	const code = await f.getByLabel("Pairing code").inputValue();
	await f.getByRole("button", { name: "Copy code" }).click();
	await external.bringToFront();
	await external.getByLabel("Pairing code").waitFor();
	assert(!(await external.content()).includes(code));
	await external.getByLabel("Pairing code").press("Control+v");
	assert(
		(await external.getByLabel("Pairing code").inputValue()) === code,
		"clipboard paste",
	);
	await external.getByLabel("Pairing code").press("Enter");
	await external.getByText("Complete the missing settings").waitFor();
	assert.equal(await external.locator("input").count(), 1);
	await external.locator("input[type=password]").fill(sentinel);
	const stored = await external.evaluate(() =>
		JSON.stringify([localStorage, sessionStorage]),
	);
	assert(!stored.includes(sentinel));
	await external.getByRole("button", { name: "Save securely" }).click();
	await external.getByText("Complete the missing settings").waitFor();
	await external.locator("input[type=password]").fill(sentinel);
	assert.equal(await external.locator("input").count(), 1);
	await external.getByRole("button", { name: "Save securely" }).click();
	assert(!dropBefore && !dropAfter);

	await f.waitForFunction(
		(previous) =>
			document.querySelector<HTMLInputElement>(".copy input")?.value !==
			previous,
		code,
	);
	await f.getByRole("button", { name: "Continue here" }).waitFor();
	await shell.bringToFront();
	await f.getByRole("button", { name: "Continue here" }).click();
	await f.getByText("Review release").waitFor({ timeout: 5000 });
	await f.getByRole("button", { name: "Approve release" }).click();
	await f.getByText("Relay is ready").waitFor();
	assert.equal(answers, 1);
	assert.equal(approvals, 1);
	assert.equal(leaks, 0);
	assert.deepEqual(errors, []);
	assert(replay);
	for (const [access, status] of [
		[origin, 410],
		["https://invalid.example", 403],
	] as const) {
		const q: Response = await fetch("http://127.0.0.1:" + port + "/exchange", {
			method: "POST",
			headers: {
				"X-Forwarded-Host": host,
				origin: access,
				"content-type": "application/json",
				"X-Relay-Request": "external",
			},
			body: replay.toString(),
		});
		assert.equal(q.status, status);
	}
	assert.equal((await fetch("http://127.0.0.1:" + port + "/open")).status, 421);
	console.log({
		answers,
		approvals,
		leaks,
		errors,
		timingMs: Object.entries(timed).map(([key, list]) => [
			key,
			list.length,
			Math.max(...list),
		]),
	});
} finally {
	await browser.close();
}
