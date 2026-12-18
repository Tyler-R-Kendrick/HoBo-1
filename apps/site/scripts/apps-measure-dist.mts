import assert from "node:assert/strict";
import { arch, platform } from "node:os";
import { performance } from "node:perf_hooks";
import { preview } from "astro";
import { chromium } from "playwright";

const server = await preview({
	server: { host: "127.0.0.1", port: 0 },
	logLevel: "error",
});
const origin = `http://127.0.0.1:${server.port}`;
try {
	const browser = await chromium.launch({
		executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH,
	});
	try {
		console.log({
			date: new Date().toISOString(),
			platform: platform(),
			arch: arch(),
			chromium: browser.version(),
		});
		for (const width of [390, 1440, 1440]) {
			const page = await browser.newPage({
				viewport: { width, height: 920 },
				reducedMotion: "reduce",
			});
			page.setDefaultTimeout(90000);
			const failures: string[] = [];
			page
				.context()
				.on("serviceworker", () => failures.push("Unexpected service worker"));
			page.on("pageerror", (error) =>
				failures.push(error.message.slice(0, 140)),
			);
			page.on("response", (response) => {
				if (response.status() >= 400) failures.push("request failed");
			});
			await page.route("**/*", (route) => {
				if (
					route.request().method() === "GET" &&
					new URL(route.request().url()).origin === origin
				)
					return route.continue();
				failures.push("external or write request");
				return route.abort();
			});
			const start = performance.now();
			await page.goto(`${origin}/HoBo/apps/`);
			const directoryMs = Math.round(performance.now() - start);
			await page
				.getByRole("link", { name: "To-do list", exact: true })
				.press("Enter");
			const launch = page.getByRole("button", { name: "Start To-do list" });
			await page.locator("button[aria-controls=trial]:enabled").waitFor();
			await launch.press("Enter");
			const frame = page.frameLocator("iframe");
			const field = frame.getByRole("textbox");
			await field.fill("Pack a picnic");
			await field.press("Enter");
			const task = frame.getByRole("checkbox", { name: "Pack a picnic" });
			await task.press("Space");
			assert(await task.isChecked());
			const firstUseMs = Math.round(performance.now() - start);
			await page.screenshot({ type: "jpeg", quality: 82 });
			const reset = page.getByRole("button", { name: "Reset and close" });
			await reset.press("Enter");
			await launch.press("Enter");
			await field.waitFor();
			assert.equal(await frame.getByRole("checkbox").count(), 0);
			await reset.press("Enter");
			const resetMs = Math.round(performance.now() - start);
			assert.deepEqual(failures, []);
			assert.deepEqual(await page.context().storageState({ indexedDB: true }), {
				cookies: [],
				origins: [],
			});
			assert(await page.locator("iframe").isHidden());
			console.log({ width, directoryMs, firstUseMs, resetMs });
			await page.close();
		}
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
