import assert from "node:assert/strict";
import { preview } from "astro";
import { chromium, type Page, type Route } from "playwright";
import { verifyButtons } from "./buttons-verify-dist.mts";

async function verifyBrowserRetry(page: Page, directory: string) {
	const index = "**/HoBo/apps/trials.json";
	const refuseOnce = (route: Route) => route.abort();
	await page.route(index, refuseOnce, { times: 1 });
	await page.goto(`${directory}hello-world/`);
	await page
		.getByRole("button", { name: "Start Personal greeting" })
		.press("Enter");
	await page.getByText(/Retry here to check the same app again/).waitFor();
	assert.equal(await page.locator("#trial").isVisible(), false);
	await page
		.getByRole("button", { name: "Retry browser trial" })
		.press("Enter");
	await page.getByText("Running in this tab.").waitFor();
	assert(await page.locator("#trial").isVisible());
	await page.getByRole("button", { name: "Reset and close" }).press("Enter");
	assert.equal(await page.locator("#trial").isVisible(), false);
}

async function verifySelfHost(page: Page, directory: string) {
	await page.getByRole("link", { name: "Explore Nod" }).press("Enter");
	await page.waitForURL(`${directory}nod/`);
	await page.getByRole("heading", { name: "Nod", exact: true }).waitFor();
	assert(await page.getByText(/Managed hosting is unavailable/).isVisible());
	assert(await page.getByText(/Reference only/).isVisible());
	assert(await page.getByText(/Make that fifteen minutes/).isVisible());
	assert.equal(await page.locator("form, input, select, iframe").count(), 0);
	const source = page.getByRole("link", { name: "Review the Nod source" });
	assert(await source.isVisible());
	await page.getByText("Sign-in and generated settings").press("Enter");
	assert(
		await page.getByText(/Enter the access token in Nod itself/).isVisible(),
	);
	const sharing = page.getByText("Sharing and permissions");
	await sharing.press("Enter");
	assert(await page.getByText(/Privacy & data/).isVisible());
	assert(await page.getByText(/n8n and Composio/).isVisible());
	await sharing.press("Enter");
	assert(await sharing.evaluate((node) => document.activeElement === node));
	await page.getByText("Storage and access").press("Enter");
	assert(
		await page.getByText(/Closing the tab leaves the app running/).isVisible(),
	);
	await page.getByText("Model costs and privacy").press("Enter");
	assert(
		await page.getByText(/price, quota, region and data policy/).isVisible(),
	);
	await page.getByText("Version and technical details").press("Enter");
	const entry = page.getByRole("link", { name: /n8n-io\/nod/ });
	const pin = (await entry.getAttribute("href"))?.split("/").at(-1);
	assert(pin && /^[a-f0-9]{40}$/.test(pin));
	assert.equal(
		await source.getAttribute("href"),
		`https://github.com/n8n-io/nod/tree/${pin}`,
	);
	assert((await entry.textContent())?.endsWith(pin.slice(0, 9)));
	assert(
		await page.evaluate(
			() => document.documentElement.scrollWidth <= innerWidth,
		),
	);
	await page.goto(
		`${directory}nod/?address=https://unverified.example&ready=true`,
	);
	assert.equal(
		await page
			.getByRole("link", { name: /Open my Nod|Review hosting/ })
			.count(),
		0,
	);
	assert.equal(await page.locator('a[href*="unverified.example"]').count(), 0);
	await page
		.getByRole("link", { name: /account-free browser example/ })
		.press("Enter");
	await page.waitForURL(`${directory}?trial=yes`);
	await page.getByRole("form").waitFor();
	assert.equal(
		await page.getByRole("link", { name: "Nod", exact: true }).count(),
		0,
	);
}

async function verifyTools(page: Page, base: string) {
	const frame = page.frameLocator("#trial");
	const press = (name: string) =>
		frame.getByRole("button", { name, exact: true }).press("Enter");
	const add = async (value: string) => {
		const field = frame.getByRole("textbox");
		await field.fill(value);
		await field.press("Enter");
	};
	async function start(title: string) {
		await page.goto(`${base}?trial=yes`);
		await page.getByRole("form").waitFor();
		await page.getByRole("link", { name: title, exact: true }).press("Enter");
		await page.locator("button[aria-controls=trial]:enabled").waitFor();
		assert.equal(
			await page.locator("#trial").getAttribute("sandbox"),
			"allow-scripts",
		);
		assert.equal(await page.locator("#trial").getAttribute("src"), null);
		const launch = page.getByRole("button", { name: `Start ${title}` });
		await launch.press("Enter");
		await page.getByText("Running in this tab.").waitFor();
		return async () => {
			assert(
				await frame
					.locator("html")
					.evaluate((root) => root.scrollWidth <= window.innerWidth),
			);
			const close = page.getByRole("button", { name: "Reset and close" });
			await close.press("Enter");
			await launch.press("Enter");
			await page.getByText("Running in this tab.").waitFor();
		};
	}

	const notes = await start("Quick notes");
	await add("   ");
	assert.equal(await frame.getByRole("listitem").count(), 0);
	await add("Blue paint");
	await add("Green tiles");
	const search = frame.getByRole("searchbox");
	await search.fill("TILES");
	assert.equal(await frame.getByRole("listitem").count(), 1);
	await press("Remove Green tiles");
	await frame.getByText("No matching notes.").waitFor();
	await search.clear();
	await frame.getByText("Blue paint", { exact: true }).waitFor();
	await add("<b>sample</b>");
	assert.equal(await frame.locator("#result b").count(), 0);
	await frame.getByText("<b>sample</b>", { exact: true }).waitFor();
	await notes();
	await frame.getByText("Add your first note above.").waitFor();

	const tally = await start("Tally counter");
	const minus = frame.getByRole("button", { name: "Subtract one" });
	assert(await minus.isDisabled());
	for (let i = 0; i < 3; i++) await press("Add one");
	await press("Subtract one");
	await frame.getByText("Total 2", { exact: true }).waitFor();
	await press("Clear total");
	assert(await minus.isDisabled());
	await press("Add one");
	await tally();
	await frame.getByText("Total 0", { exact: true }).waitFor();

	const line = await start("Waitlist");
	const next = frame.getByRole("button", { name: "Call next" });
	assert(await next.isDisabled());
	await add("Ira");
	await add("Jo");
	await next.press("Enter");
	await frame.getByText("Now serving Ira").waitFor();
	assert.deepEqual(await frame.getByRole("listitem").allTextContents(), ["Jo"]);
	await next.press("Enter");
	await frame.getByText("Now serving Jo").waitFor();
	assert(await next.isDisabled());
	await add("Mina");
	await line();
	await frame.getByText("No one is waiting.").waitFor();
	assert.equal(await frame.getByText(/Now serving/).count(), 0);
	await page.getByRole("button", { name: "Reset and close" }).press("Enter");
}

async function verify(page: Page, origin: string) {
	page.setDefaultTimeout(90000);
	const unexpected: string[] = [];
	const errors: string[] = [];
	page.on("pageerror", (error) => errors.push(error.message));
	await page.route("**/*", (route) => {
		const url = new URL(route.request().url());
		if (url.origin === origin && route.request().method() === "GET")
			return route.continue();
		unexpected.push(url.origin);
		return route.abort();
	});
	await page.addInitScript(() => {
		window.addEventListener("message", (event) => {
			if (event.data?.source === "hobo-tasks")
				throw new Error("A temporary task left the trial frame");
		});
	});
	const base = `${origin}/HoBo/apps/`;
	await page.clock.setFixedTime(new Date("2026-12-16T12:00:00Z"));
	for (const width of [390, 1440]) {
		await page.setViewportSize({ width, height: 930 });
		await page.goto(`${origin}/HoBo/guide/getting-started/`);
		await page
			.getByRole("link", { name: "Prepare your first deployment" })
			.press("Enter");
		await page.waitForURL(`${origin}/HoBo/launch/`);
		await page.locator("#steps li").first().waitFor();
		await page.getByRole("button", { name: "Compare reports" }).press("Enter");
		await page.getByText(/Couldn’t match a successful local start/).waitFor();
		assert.deepEqual(unexpected, []);
		await page.goto(`${origin}/HoBo/examples/`);
		const feature = page.getByRole("link", { name: "Explore Nod" });
		assert.equal(await feature.getAttribute("href"), "/HoBo/apps/nod/");
		assert(
			await page.getByRole("button", { name: "Try the list" }).isVisible(),
		);
		assert(
			await page.getByRole("button", { name: "Try Hello World" }).isVisible(),
		);
		assert.equal(await page.locator("[data-trial] iframe[src]").count(), 0);
		await verifySelfHost(page, base);
		await verifyBrowserRetry(page, base);
		await verifyTools(page, base);
		await page.goto(base);
		assert.equal(
			await page.locator("article[data-app]").first().getAttribute("data-app"),
			"nod",
		);
		const form = page.getByRole("form");
		await form.waitFor();
		const count = await page.evaluate(async () => {
			const response = await fetch("/HoBo/apps/index.json");
			return (await response.json()).apps.length;
		});
		assert.equal(await page.locator("article[data-app]").count(), count);
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		);
		const search = page.getByRole("searchbox");
		await search.fill("no matches in this set");
		await search.press("Enter");
		await page.getByRole("button", { name: "Show all apps" }).press("Enter");
		await page.getByRole("checkbox").press("Space");
		await page.waitForURL("**/?trial=yes");
		assert.equal(
			await page.getByRole("link", { name: "Nod", exact: true }).count(),
			0,
		);
		await page.goBack();
		await page.getByRole("link", { name: "Nod", exact: true }).waitFor();
		await page.goForward();
		assert(await page.getByRole("checkbox").isChecked());
		await page
			.getByRole("link", { name: "To-do list", exact: true })
			.press("Enter");
		const start = page.getByRole("button", { name: "Start To-do list" });
		await page.locator("button[aria-controls=trial]:enabled").waitFor();
		await start.press("Enter");
		const list = page.frameLocator("iframe");
		const box = list.getByRole("textbox");
		await box.fill("Pack the tent");
		await box.press("Enter");
		const task = list.getByRole("checkbox", { name: "Pack the tent" });
		await task.press("Space");
		assert(await task.isChecked());
		await page.getByRole("button", { name: "Reset and close" }).press("Enter");
		await start.press("Enter");
		await box.waitFor();
		assert.equal(await list.getByRole("checkbox").count(), 0);
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		);
		console.log(
			width,
			"px · Self-hosting guide, filters, privacy, notes, tally, waitlist, tasks and reset passed",
		);
	}
	await page.addInitScript(() => {
		if (location.pathname.endsWith("/apps/tally/"))
			Object.defineProperty(globalThis, "WebAssembly", { value: undefined });
	});
	await page.goto(`${base}tally/`);
	await page
		.getByText(/browser with WebAssembly on a secure connection/)
		.waitFor();
	assert(await page.locator("button[aria-controls=trial]").isDisabled());
	assert.equal(await page.locator("#trial").getAttribute("src"), null);
	await verifyButtons(page, origin);
	await page.goto(`${base}hello-world/`);
	await page.locator("button[aria-controls=trial]:enabled").waitFor();
	const greeting = page.getByRole("button", {
		name: "Start Personal greeting",
	});
	await greeting.press("Enter");
	const trial = page.frameLocator("iframe");
	const name = trial.getByRole("textbox");
	await name.fill("Mina");
	await name.press("Enter");
	await trial.getByRole("status").filter({ hasText: "Mina" }).waitFor();
	await page.getByRole("button", { name: "Reset and close" }).press("Enter");
	await greeting.press("Enter");
	await name.waitFor();
	assert.equal(await name.inputValue(), "");
	assert.equal(await trial.getByText(/Mina/).count(), 0);
	await page.getByRole("button", { name: "Reset and close" }).press("Enter");
	await page.route(
		"**/examples/runtime/manifest.json",
		async (route) => {
			const response = await route.fetch();
			const manifest = await response.json();
			await route.fulfill({
				response,
				json: Object.fromEntries([
					...Object.entries(manifest),
					["sourceDigest", `sha256:${"0".repeat(64)}`],
				]),
			});
		},
		{ times: 1 },
	);
	await greeting.press("Enter");
	await page.getByText(/Couldn’t verify/).waitFor();
	assert(await page.locator("iframe").isHidden());
	console.log(
		"Greeting and reset passed. Source drift refused. Temporary tasks stayed in the frame.",
	);
	await page.route("**/apps/trials.json", (route) =>
		route.fulfill({ json: [] }),
	);
	await page.goto(`${base}hello-world/`);
	await page.locator("button[aria-controls=trial]:enabled").waitFor();
	await page
		.getByRole("button", { name: "Start Personal greeting" })
		.press("Enter");
	await page.getByText(/Couldn’t verify/).waitFor();
	assert(await page.locator("iframe").isHidden());
	await page.clock.setFixedTime(new Date("2100-01-01T00:00:00Z"));
	await page.reload();
	await page.getByText(/needs a new check/).waitFor();
	assert(
		await page
			.getByRole("button", { name: "Start Personal greeting" })
			.isDisabled(),
	);
	for (const width of [390, 1440]) {
		await page.setViewportSize({ width, height: 930 });
		await page.goto(`${origin}/HoBo/guide/setup-evidence/`);
		await page.getByRole("heading", { name: "What setup takes" }).waitFor();
		assert(await page.locator("[data-claims]").isHidden());
		assert(await page.locator("[data-withheld]").isVisible());
		await page.getByText("Check the source and repeat the test").press("Enter");
		await page.getByText(/different app revision/).waitFor();
		assert(
			await page.evaluate(
				() => document.documentElement.scrollWidth <= innerWidth,
			),
		);
		console.log(width, "px · setup evidence and expired claim check passed");
	}
	assert.deepEqual(errors, []);
	assert.deepEqual(unexpected, []);
	console.log(
		"Stale or changed versions stayed closed. No external requests or writes.",
	);
}
const server = await preview({
	server: { host: "127.0.0.1", port: 0 },
	logLevel: "error",
});
try {
	const browser = await chromium.launch({
		executablePath: process.env.PLAYWRIGHT_CHROMIUM_PATH,
	});
	try {
		await verify(await browser.newPage(), `http://127.0.0.1:${server.port}`);
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}
