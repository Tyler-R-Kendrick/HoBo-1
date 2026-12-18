import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { constantTimeEqual } from "@hobo/core/constant-time";
import { type Browser, chromium } from "playwright";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) {
	const flag = process.argv[i];
	if (flag) args.set(flag, process.argv[i + 1] ?? "");
}

const DIST = resolve(args.get("--dist") ?? "dist");
const PORT = Number(args.get("--port") ?? 0);
const STRIPPED = process.env.HOBO_PAGES_STRIP_WIT === "1";

interface MimeByExt {
	readonly [ext: string]: string;
}
const TYPES: MimeByExt = {
	".html": "text/html",
	".css": "text/css",
	".js": "text/javascript",
	".mjs": "text/javascript",
	".json": "application/json",
	".wasm": "application/wasm",
	".png": "image/png",
	".svg": "image/svg+xml",
	".woff2": "font/woff2",
	".txt": "text/plain",
	".md": "text/markdown",
};

function serve(dist: string, port: number): Promise<http.Server> {
	const server = http.createServer((req, res) => {
		const url = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/");
		let path = url.startsWith("/HoBo") ? url.slice("/HoBo".length) : url;
		if (path === "" || path.endsWith("/")) path += "index.html";
		let file = join(dist, path);
		if (!existsSync(file) && existsSync(join(dist, path, "index.html")))
			file = join(dist, path, "index.html");
		if (!existsSync(file)) {
			res.writeHead(404, { "content-type": "text/html" });
			res.end(
				existsSync(join(dist, "404.html"))
					? readFileSync(join(dist, "404.html"))
					: "not found",
			);
			return;
		}
		res.writeHead(200, {
			"content-type": TYPES[extname(file)] ?? "application/octet-stream",
		});
		res.end(readFileSync(file));
	});
	return new Promise((ok) =>
		server.listen(port, "127.0.0.1", () => ok(server)),
	);
}

const failures: string[] = [];
function check(label: string, ok: boolean, detail?: string): void {
	console.log(`${ok ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failures.push(label);
}

async function verifyTrials(browser: Browser, width: number) {
	const page = await browser.newPage({ viewport: { width, height: 844 } });
	page.setDefaultTimeout(180_000);
	await page.addInitScript(() => {
		window.addEventListener("message", (event) => {
			if (event.data?.source === "hobo-tasks")
				throw new Error("A temporary task left the trial frame");
		});
		Object.defineProperty(window, "localStorage", {
			get() {
				throw new DOMException("Storage is blocked", "SecurityError");
			},
		});
	});
	const unexpected: string[] = [];
	page.on("pageerror", (error) => unexpected.push(error.message));
	await page.route("**/*", async (route) => {
		const request = route.request();
		const url = new URL(request.url());
		if (url.protocol === "blob:") return route.continue();
		if (
			url.origin !== origin ||
			request.method() !== "GET" ||
			!url.pathname.startsWith("/HoBo/") ||
			!existsSync(join(DIST, url.pathname.slice("/HoBo/".length)))
		) {
			unexpected.push(url.pathname);
			return route.abort();
		}
		return route.continue();
	});
	await page.goto(`${origin}/HoBo/examples/`);
	await page.locator(".guide-layout[aria-busy=false]").waitFor();
	await page.locator('[data-trial="hello-world"] button:enabled').waitFor();
	check(
		"trial: temporary data policy is visible",
		await page
			.getByText("Runs in this tab. Reset or reload to clear.")
			.isVisible(),
	);
	const greeting = page.locator('[data-trial="hello-world"]');
	await greeting
		.getByRole("button", { name: "Try Hello World" })
		.press("Enter");
	const hello = greeting.frameLocator("iframe");
	await hello.getByText("Hello World!", { exact: true }).waitFor();
	check(
		`trial: one action greets at ${width}px without a destination`,
		(await page
			.locator("[data-story] [data-target][aria-pressed=true]")
			.count()) === 0 &&
			!(await page
				.locator("#console")
				.evaluate((node) => node.hasAttribute("open"))),
	);
	await page.keyboard.press("Tab");
	check(
		"trial: tab moves from launch into the greeting",
		await hello
			.getByRole("textbox")
			.evaluate((field) => field.matches(":focus")),
	);
	await page.keyboard.type("Bo");
	await page.keyboard.press("Enter");
	await hello.getByText("Hello, Bo!", { exact: true }).waitFor();

	const list = page.locator('[data-trial="todo-api"]');
	const launch = list.getByRole("button");
	await page.route(
		"**/examples/index.json",
		async (route) => {
			const response = await route.fetch();
			const rows = await response.json();
			await route.fulfill({ response, json: [...rows, ...rows] });
		},
		{ times: 1 },
	);
	await launch.press("Enter");
	await list.getByText("This app is unavailable in the browser.").waitFor();
	check(
		"trial: ambiguous catalog cannot launch",
		await list.locator("iframe").isHidden(),
	);
	await page.route("**/*.wasm", (route) => route.fulfill({ status: 404 }), {
		times: 1,
	});
	await launch.press("Enter");
	await list
		.getByText("The app couldn’t start. Check your connection and try again.")
		.waitFor();
	await list.getByRole("button", { name: "Try again" }).waitFor();
	check(
		"trial: missing WebAssembly keeps focus on retry",
		await launch.evaluate((button) => button.matches(":focus")),
	);
	await page.keyboard.press("Enter");
	const tasks = list.frameLocator("iframe");
	await tasks.getByText("Add your first task above.").waitFor();
	await page.keyboard.press("Tab");
	const taskName = `Pack the tent ${"x".repeat(80)}`;
	await page.keyboard.insertText(taskName);
	await page.keyboard.press("Enter");
	const task = tasks.getByRole("checkbox", { name: taskName });
	await task.waitFor();
	await task.press("Space");
	check("trial: keyboard adds and completes a task", await task.isChecked());
	check(
		"trial: completed task keeps keyboard focus",
		await task.evaluate((box) => box.matches(":focus")),
	);
	await page.keyboard.press("Space");
	check(
		"trial: same key reopens the task without refocusing",
		!(await task.isChecked()),
	);
	await page.keyboard.press("Space");
	check("trial: same key completes the task again", await task.isChecked());
	{
		const fits = await Promise.all(
			page
				.frames()
				.map((frame) =>
					frame.evaluate(
						() => document.documentElement.scrollWidth <= innerWidth,
					),
				),
		);
		check(`trial: page and both apps fit at ${width}px`, fits.every(Boolean));
	}
	const connections = page.locator("[data-open-connections]");
	await connections.press("Enter");
	const panel = page.locator("[data-connections]");
	await panel.waitFor();
	check(
		"trial: GitHub setup stays separate from owner sign-in",
		(await panel.locator("[data-link-github]").isVisible()) &&
			(await panel.locator("[data-vault]").isHidden()),
	);
	await page.keyboard.press("Escape");
	await panel.waitFor({ state: "hidden" });
	check(
		"trial: closing connections restores focus and preserves both apps",
		(await connections.evaluate((button) => button.matches(":focus"))) &&
			(await task.isChecked()) &&
			(await hello.getByText("Hello, Bo!", { exact: true }).isVisible()),
	);
	await list.getByRole("button", { name: "Reset list" }).press("Enter");
	await list.getByText("Reset complete.").waitFor();
	await tasks.getByText("Add your first task above.").waitFor();
	check(
		"trial: reset keeps focus, clears tasks and keeps the greeting",
		(await launch.evaluate((button) => button.matches(":focus"))) &&
			(await task.count()) === 0 &&
			(await hello.getByText("Hello, Bo!", { exact: true }).isVisible()),
	);
	await greeting.getByRole("button", { name: "Reset greeting" }).press("Enter");
	await greeting.getByText("Reset complete.").waitFor();
	await hello.getByText("Hello World!", { exact: true }).waitFor();
	check(
		"trial: no unexpected requests or page errors",
		unexpected.length === 0,
		unexpected.join(", "),
	);
	await page.close();
}

if (!existsSync(DIST)) {
	console.error(`dist not found at ${DIST} — run the site build first`);
	process.exit(1);
}

const server = await serve(DIST, PORT);
const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

const catalogRes = await fetch(`${origin}/HoBo/examples/index.json`);
check("catalog: /HoBo/examples/index.json responds", catalogRes.ok);
const catalog = (await catalogRes.json()) as readonly {
	id: string;
	source: string;
	deployKind: string;
}[];
for (const id of ["hello-world", "todo-api"]) {
	const entries = catalog.filter((entry) => entry.id === id);
	check(
		`catalog: ${id} ships once as a browser app`,
		entries.length === 1 && entries[0]?.deployKind === "browser-wit",
	);
}
check(
	"catalog: hello-world ships real Bindle source",
	catalog.some(
		(entry) =>
			entry.id === "hello-world" && entry.source.includes("@hobo/bindles"),
	),
);

const manifestRes = await fetch(
	`${origin}/HoBo/examples/runtime/manifest.json`,
);
if (STRIPPED) {
	console.log(
		"· runtime: HOBO_PAGES_STRIP_WIT=1 — skipping runtime + browser flow",
	);
} else {
	check("runtime: manifest.json ships", manifestRes.ok);
	if (manifestRes.ok) {
		const manifest = (await manifestRes.json()) as {
			assets: readonly string[];
			assetDigests: Record<string, string>;
		};
		const priorFailures = failures.length;
		for (const asset of manifest.assets) {
			const res = await fetch(`${origin}/HoBo/examples/runtime/${asset}`, {
				method: "HEAD",
			});
			if (!res.ok)
				check(`runtime: asset ${asset} ships`, false, `HTTP ${res.status}`);
		}
		check(
			"runtime: all manifest assets ship",
			manifest.assets.length > 0 && failures.length === priorFailures,
		);
	}

	let browser: Browser | null = null;
	try {
		const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
		browser = await chromium.launch(executablePath ? { executablePath } : {});
		const page = await browser.newPage();
		page.setDefaultTimeout(180_000);
		const pageErrors: string[] = [];
		const unexpectedRequests: string[] = [];
		await page.route("**/*", async (route) => {
			const request = route.request();
			const url = new URL(request.url());
			if (
				[
					"https://openrouter.ai/api/v1/models",
					"https://ai-gateway.vercel.sh/v1/models",
				].includes(url.href) &&
				request.method() === "GET" &&
				!request.headers().authorization &&
				!request.headers()["x-api-key"]
			) {
				const router = url.hostname === "openrouter.ai";
				const ids = router
					? ["google/gemma-4-31b-it:free", "meta-llama/llama-3.3-70b-instruct"]
					: ["meta/llama-3.3-70b"];
				const data = ids.map((id) => ({
					id,
					name: id.includes("llama") ? "Llama 3.3" : "Gemma 4",
					type: "language",
					modalities: { input: ["text"], output: ["text"] },
					architecture: {
						input_modalities: ["text"],
						output_modalities: ["text"],
					},
					supported_parameters: ["max_tokens"],
					pricing: router
						? id.endsWith(":free")
							? { prompt: "0", completion: "0" }
							: { prompt: "0.0000006", completion: "0.0000008" }
						: { input: "0.0000007", output: "0.0000007" },
				}));
				await route.fulfill({ json: { data } });
				return;
			}
			if (
				url.pathname.includes("/api/") ||
				(url.origin !== origin &&
					["fetch", "xhr"].includes(request.resourceType()))
			) {
				unexpectedRequests.push(url.pathname);
				await route.abort();
				return;
			}
			await route.continue();
		});
		page.on("response", (response) => {
			if (response.status() === 404)
				unexpectedRequests.push(new URL(response.url()).pathname);
		});
		page.on("pageerror", (error) => pageErrors.push(error.message));
		await page.goto(`${origin}/HoBo/examples/`, { waitUntil: "networkidle" });

		const run = page.locator("[data-run]");
		const pickTarget = (id: string) =>
			page.locator("[data-story]:visible [data-target=" + id + "]");
		for (const id of ["todo", "hello", "agent", "workerd", "native"]) {
			await page.goto(origin + "/HoBo/examples/?demo=" + id + "#" + id);
			await page.locator(".guide-layout[aria-busy=false]").waitFor();
			check(
				"guide: " + id + " waits for a destination",
				!(await run.isVisible()) &&
					!(await page.locator("[data-preview]").isVisible()) &&
					!(await page
						.locator("[data-story]:visible [data-target][aria-pressed=true]")
						.count()),
			);
			await page.locator("[data-open-connections]").click();
			check(
				"guide: " +
					id +
					" shares GitHub setup and keeps owner sign-in off Pages",
				(await page.locator("[data-link-github]").isVisible()) &&
					!(await page.locator("[data-vault]").isVisible()) &&
					new URL(
						await page
							.locator("[data-desktop-link]")
							.evaluate((a) => (a as HTMLAnchorElement).href),
					).hash ===
						"#" + id,
			);
			await page.keyboard.press("Escape");
			await pickTarget("cloudflare").click();
			if (id !== "workerd") await pickTarget("netlify").click();
			const handoff = new URL(
				await page
					.locator("[data-live-link]")
					.evaluate((a) => (a as HTMLAnchorElement).href),
			);
			check(
				"guide: " + id + " hands off the selected clouds only",
				handoff.hash === "#" + id &&
					handoff.searchParams.get("publish") ===
						(id === "workerd" ? "cloudflare" : "cloudflare,netlify") &&
					(id !== "workerd" || !(await pickTarget("netlify").count())),
			);
			await pickTarget("browser").click();
		}
		const node = (name: string) =>
			page.locator("[data-story]:visible [data-node=" + name + "]:visible");
		async function swap(id: string) {
			await node("source").click({ timeout: 5000 });
			await page.locator("[data-pick=" + id + "]").click({ timeout: 5000 });
		}
		await page.setViewportSize({ width: 850, height: 900 });
		check(
			"guide: only the source node opens the app catalog",
			(await page.locator(".guide-menu").count()) === 1 &&
				!(await page.locator("[data-pick]:visible").count()),
		);
		await node("source").click();
		check(
			"guide: eight visible descriptions in one app picker",
			(await page.locator(".catalog-copy span:visible").count()) === 8 &&
				(await node("source").isVisible()),
		);
		await page.keyboard.press("Escape");
		const editor = page.locator("[data-routing]");
		const rule = (id: string) =>
			editor
				.locator('[name=rule][value="' + id + '"]')
				.check({ timeout: 5000 });
		const amount = (value: string) =>
			editor.locator('[data-amount="' + value + '"]').click({ timeout: 5000 });
		const apply = () =>
			editor.locator("[type=submit]").click({ timeout: 5000 });
		await pickTarget("cloudflare").click();
		await pickTarget("netlify").click();
		await node("route").click();
		await rule("single");
		await page.keyboard.press("Escape");
		check(
			"guide: cancelling leaves both cloud selections untouched",
			(await page
				.locator("[data-story]:visible [data-target][aria-pressed=true]")
				.count()) === 2,
		);
		await node("route").click();
		await rule("single");
		await apply();
		await pickTarget("netlify").click();
		check(
			"guide: one-cloud rule replaces the previous cloud in the handoff",
			(await pickTarget("cloudflare").getAttribute("aria-pressed")) ===
				"false" &&
				new URL(
					(await page.locator("[data-live-link]").getAttribute("href")) ?? "",
				).searchParams.get("publish") === "netlify",
		);
		await node("route").click();
		await rule("all");
		await apply();
		await pickTarget("cloudflare").click();
		await swap("hello");
		check(
			"guide: swap preserves supported clouds without a deployment",
			(await page
				.locator("[data-story=hello] [data-target][aria-pressed=true]")
				.count()) === 2 && !(await run.isVisible()),
		);
		await node("route").click();
		await rule("private");
		check(
			"guide: app routes have a fixed free budget",
			(await editor.locator("[data-no-cost]").isVisible()) &&
				!(await editor.locator("[data-cost-options]").isVisible()),
		);
		await apply();
		check(
			"guide: private mode blocks cloud publishing",
			(await pickTarget("netlify").isDisabled()) &&
				(await pickTarget("cloudflare").isDisabled()) &&
				!(await page.locator("[data-connect]").isVisible()),
		);
		check(
			"guide: a private policy does not select a destination",
			!(await run.isVisible()),
		);
		await pickTarget("browser").click();
		await run.click();
		const greeting = page.frameLocator("[data-app=hello] iframe");
		await greeting.getByRole("textbox").fill("Ada", { timeout: 10000 });
		await greeting.getByRole("button", { name: "Greet" }).click();
		await greeting
			.getByText("Hello, Ada!", { exact: true })
			.waitFor({ timeout: 5000 });
		check(
			"guide: private greeting runs without a publish action",
			!(await page.locator("[data-publish-next]").isVisible()),
		);
		await run.click();
		for (const [id, selector] of [
			["ci", "[data-target=github]"],
			["gateway", "[data-provider=openai]"],
			["sandbox", "[data-target=boat]"],
			["workerd", "[data-target=cloudflare]"],
			["agent", "[data-target=netlify]"],
			["native", "[data-target=browser]"],
			["todo", "[data-target=browser]"],
		]) {
			await swap(id);
			check(
				"guide: source switches to " + id + " and its own destinations",
				(await page
					.locator("[data-story=" + id + "] " + selector)
					.isVisible()) &&
					(await node("route").isVisible()) &&
					!(await page.locator("[data-preview]").isVisible()),
			);
		}
		await page.setViewportSize({ width: 1280, height: 720 });
		await swap("todo");
		await pickTarget("browser").click();
		await run.click();
		const app = page.frameLocator("[data-preview] iframe");
		const input = app.getByRole("textbox", { name: "New task" });
		await input.fill("Try HoBo");
		await input.press("Enter");
		await app.getByText("Saved on this device").waitFor();
		const task = app.getByRole("checkbox", { name: "Try HoBo" });
		await task.press("Space");
		check(
			"guide: keyboard focus follows the saved task",
			await task.evaluate((box) => box.matches(":focus")),
		);
		check(
			"guide: task added and completed in the running app",
			await task.isChecked(),
		);

		await app.getByText("Saved on this device").waitFor();
		await page.reload();
		await pickTarget("browser").click();
		await run.click();
		await task.waitFor();
		check(
			"guide: restored the checked item after a reload",
			await task.isChecked(),
		);
		await page.locator("[data-publish-next]").click();
		check(
			"guide: cloud handoff returns to destination selection",
			await pickTarget("cloudflare").isVisible(),
		);
		await swap("native");
		await pickTarget("browser").click();
		let resume!: () => void;
		const hold = new Promise<void>((resolve) => {
			resume = resolve;
		});
		await page.route(
			"**/browser/native.js",
			async (route) => {
				await hold;
				await route.continue();
			},
			{ times: 1 },
		);
		await run.click();
		await page.locator("[data-app=native][aria-busy=true]").waitFor();
		const bootPosition = await run.boundingBox();
		resume();
		const canvas = page.locator("[data-screen] canvas");
		await canvas.waitFor({ timeout: 30000 });
		const readyPosition = await run.boundingBox();
		check(
			"guide: no control movement when the Linux frame arrives",
			Boolean(
				bootPosition &&
					readyPosition &&
					Math.abs(bootPosition.y - readyPosition.y) < 1 &&
					Math.abs(bootPosition.x - readyPosition.x) < 1,
			),
		);
		for (const key of ["1", "2", "3"]) await canvas.press(key);
		await page.waitForFunction(
			() => {
				const canvas = document.querySelector<HTMLCanvasElement>(
					"[data-screen] canvas",
				);
				const pixel = canvas
					?.getContext("2d")
					?.getImageData(78, 114, 1, 1).data;
				return pixel?.[0] === 255 && pixel[1] === 206 && pixel[2] === 86;
			},
			undefined,
			{ timeout: 10000 },
		);
		check("guide: native app lights the tent after keyboard input", true);
		await run.click();
		const positions = (selector: string) =>
			page.locator(selector).evaluateAll((items) =>
				JSON.stringify([
					window.scrollX,
					window.scrollY,
					...items.map((el) => {
						const { x, y, width, height } = el.getBoundingClientRect();
						return [x, y, width, height];
					}),
				]),
			);
		const anchors =
			"[data-story=gateway] [data-node], [data-model-id], [data-settings-open], [data-run]";
		const providers = page.locator("[data-provider=openrouter]");
		const winner = page.locator("[data-model-winner]");
		let showPrices!: () => void;
		const prices = new Promise<void>((resolve) => {
			showPrices = resolve;
		});
		await page.route("https://openrouter.ai/api/v1/models", async (route) => {
			await prices;
			await route.fallback();
		});
		await page.setViewportSize({ width: 390, height: 844 });
		await swap("gateway");
		await providers.evaluate((el) => el.scrollIntoView({ block: "center" }));
		const waiting = await positions(anchors);
		await providers.click();
		const filter =
			"[data-policy] header, #provider-secret, [data-find-model], [data-policy] [data-done]";
		const loading = await positions(filter);
		showPrices();
		await page
			.locator("[data-model-options] input:checked")
			.waitFor({ timeout: 5000 });
		check(
			"guide: late prices keep mobile provider controls and the route in place",
			loading === (await positions(filter)) &&
				waiting === (await positions(anchors)),
		);
		await page.keyboard.press("Escape");
		check(
			"guide: closing mobile filters preserves scroll and run position",
			waiting === (await positions(anchors)),
		);
		await page.setViewportSize({ width: 1280, height: 720 });
		check(
			"guide: four providers with native Anthropic as the first choice",
			(await page.locator("[data-provider]").count()) === 4 &&
				((await winner.textContent()) ?? "").includes("Anthropic"),
		);
		await node("route").evaluate((el) =>
			el.scrollIntoView({ block: "center" }),
		);
		const stage = await positions(anchors);
		await node("route").click();
		const controls =
			"[data-routing] header, [data-routing] footer button, [data-amount], [name=rule]";
		const original = await positions(controls);
		await editor.locator("[data-custom]").click();
		await editor.locator("[name=amount]").fill("0.01");
		check(
			"guide: editing the budget keeps the diagram and controls in place",
			stage === (await positions(anchors)) &&
				original === (await positions(controls)),
		);
		await rule("only");
		await amount("0");
		check(
			"guide: price preview can block a locked model without changing the current plan",
			(
				(await editor.locator("[data-prediction]").textContent()) ?? ""
			).includes("No eligible") &&
				((await winner.textContent()) ?? "").includes("Anthropic"),
		);
		await amount("0.05");
		check(
			"guide: changing the rule and estimate keeps the actions in place",
			original === (await positions(controls)),
		);
		await apply();
		await providers.evaluate((el) => el.scrollIntoView({ block: "center" }));
		const beforeFilter = await positions(anchors);
		await providers.click();
		check(
			"guide: opening the provider filter leaves the page in place",
			beforeFilter === (await positions(anchors)),
		);
		await page.locator("[data-find-model]").fill("llama");
		await page.locator("[data-model-options] input").check();
		await page.locator("[data-policy] [data-done]").click();
		check(
			"guide: search selects an actual catalog model and restores focus",
			beforeFilter === (await positions(anchors)) &&
				(await providers.evaluate((el) => document.activeElement === el)) &&
				((await winner.textContent()) ?? "").includes("OpenRouter · Llama"),
		);
		await page.locator('[data-price="0"]').click();
		check(
			"guide: locked paid model cannot exceed a free budget",
			((await winner.textContent()) ?? "").includes("No route"),
		);
		await page.locator('[data-price="0.5"]').click();
		check(
			"guide: static visitors can price a request without a key",
			(await run.isVisible()) &&
				((await run.textContent()) ?? "").includes("Add API key"),
		);
		const examples = [
			[
				"anthropic",
				"claude-sonnet-5-5",
				"https://api.anthropic.com/v1/messages",
			],
			["openai", "gpt-4.1-nano", "https://api.openai.com/v1/chat/completions"],
			[
				"openrouter",
				"meta-llama/llama-3.3-70b-instruct",
				"https://openrouter.ai/api/v1/chat/completions",
			],
			[
				"vercel",
				"meta/llama-3.3-70b",
				"https://ai-gateway.vercel.sh/v1/chat/completions",
			],
		] as const;
		for (const [tag, model, endpoint] of examples) {
			let sent = false;
			await page.route(endpoint, async (route) => {
				const request = route.request();
				const native = tag === "anthropic";
				sent =
					request.method() === "POST" &&
					request.postDataJSON().model === model &&
					(native
						? constantTimeEqual(
								request.headers()["x-api-key"],
								tag + "-example",
							) &&
							request.headers()["anthropic-dangerous-direct-browser-access"] ===
								"true"
						: constantTimeEqual(
								request.headers().authorization,
								"Bearer " + tag + "-example",
							));
				await route.fulfill({
					json: native
						? {
								model,
								content: [{ type: "text", text: "Tokyo" }],
								usage: { input_tokens: 20, output_tokens: 2 },
							}
						: {
								model,
								choices: [{ message: { content: "Tokyo" } }],
								usage: { prompt_tokens: 20, completion_tokens: 2 },
							},
				});
			});
			const provider = page.locator("[data-provider=" + tag + "]");
			await provider.click();
			await page
				.locator('[name=gateway-model][value="' + model + '"]')
				.check({ timeout: 5000 });
			await page.locator("#provider-secret").fill(tag + "-example");
			await page.locator("[data-policy] [data-done]").click();
			await run.click();
			await page
				.locator("[data-guide][data-state=done] [data-output]")
				.waitFor({ timeout: 6000 });
			check(
				"guide: " + tag + " sends only the selected model and clears the key",
				sent &&
					((await page.locator("[data-output]").textContent()) ?? "").includes(
						"Tokyo",
					) &&
					(await provider.getAttribute("data-routed")) !== null &&
					((await run.textContent()) ?? "").includes("Add API key"),
			);
		}
		await page.locator("[data-settings-open]").click();
		await page
			.locator('[data-story="gateway"] [data-host="cloudflare"]')
			.click();
		await page.locator("[data-runtime] [data-done]").click();
		await swap("ci");
		const ci = page.locator("[data-story=ci]");
		check(
			"guide: GitHub setup runs on this site with no local test or companion",
			!(await ci.locator("[data-place]").count()) &&
				!(await page.locator("[data-connect]").isVisible()) &&
				((await run.textContent()) ?? "").includes("Connect GitHub"),
		);
		for (const [limit, runner] of [
			["2", "blacksmith"],
			["0", "github"],
		]) {
			if (limit === "2") {
				await ci.locator("[data-target=blacksmith]").click();
				check(
					"guide: runner setup is separate from routing",
					(await page.locator("[data-runner-fields]").isVisible()) &&
						!(await editor.isVisible()),
				);
				await page.keyboard.press("Escape");
				await node("route").click();
				await amount("2");
				await rule("price");
				check(
					"guide: lowest price selects GitHub even when Blacksmith fits",
					(
						(await editor.locator("[data-prediction]").textContent()) ?? ""
					).includes("GitHub"),
				);
				await rule("preferred");
				await apply();
			} else await ci.locator('[data-limit="' + limit + '"]').click();
			check(
				"guide: " +
					limit +
					" cents routes to " +
					runner +
					" without a dispatch",
				(await ci
					.locator("[data-quoted][data-target=" + runner + "]")
					.isVisible()) &&
					((await ci.locator("[data-winner]").textContent()) ?? "").includes(
						"estimated",
					),
			);
		}
		const registration = page.context().waitForEvent("request", {
			predicate: (req) =>
				req.url().startsWith("https://github.com/settings/apps/new?") &&
				req.method() === "POST",
			timeout: 10000,
		});
		await page
			.context()
			.route(
				"https://github.com/**",
				(route) => route.fulfill({ contentType: "text/html", body: "" }),
				{ times: 1 },
			);
		await run.click();
		const form = new URLSearchParams((await registration).postData() ?? "");
		const manifest = JSON.parse(form.get("manifest") ?? "{}");
		const callback = origin + "/HoBo/examples/github/";
		check(
			"guide: both GitHub steps return to the current site",
			manifest.redirect_url === callback &&
				manifest.setup_url === callback &&
				(await fetch(callback)).ok,
		);
		await page.locator("[data-cancel]").click();
		await page
			.locator("[data-guide][data-state=error]")
			.waitFor({ timeout: 10000 });
		check(
			"guide: registration can be cancelled without sending a test",
			await run.isEnabled(),
		);
		await swap("gateway");
		check(
			"guide: hosted gateway requires the companion on Pages",
			(await page.locator("[data-connect]").isVisible()) &&
				!(await run.isVisible()),
		);
		await swap("sandbox");
		const sandbox = page.locator("[data-story=sandbox]");
		const providerList = await sandbox
			.locator("[data-target]")
			.evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-target")));
		check(
			"guide: sandbox starts at provider comparison",
			providerList.join(",") === "agent37,boat,e2b" &&
				(await sandbox
					.locator("[data-target=agent37][data-quoted]")
					.isVisible()),
		);
		const keys = page.locator("[data-destination]");
		for (const provider of providerList) {
			await sandbox.locator("[data-target=" + provider + "]").click();
			check(
				"guide: " +
					provider +
					" opens provider setup without collecting credentials on Pages",
				(await keys.locator("[data-key-link]").isVisible()) &&
					!(await keys.locator("[name=sandbox-key]").isVisible()) &&
					!(await editor.isVisible()),
			);
			if (provider === "agent37")
				await keys.locator("[name=include-provider]").uncheck();
			await keys.locator("[data-save]").click();
		}
		check(
			"guide: disabling Agent 37 changes the quote to Boat",
			await sandbox.locator("[data-target=boat][data-quoted]").isVisible(),
		);
		await page.locator("[data-check-code]").click();
		await page.locator("[data-guide][data-state=done] [data-output]").waitFor();
		check(
			"guide: Linux checks the calculation without claiming a remote run",
			((await page.locator("[data-output]").textContent()) ?? "").includes(
				"$39",
			) && !(await sandbox.locator("[data-routed]").count()),
		);
		await node("route").click();
		await rule("vm");
		await amount("0.02");
		check(
			"guide: no eligible VM at 0.02 cents",
			(
				(await editor.locator("[data-prediction]").textContent()) ?? ""
			).includes("No route"),
		);
		await editor.locator("[data-custom]").click();
		await editor.locator("[name=amount]").fill("0.03");
		await apply();
		check(
			"guide: exact fractional budget highlights Boat",
			await page.locator("[data-target=boat][data-quoted]").isVisible(),
		);
		await run.click();
		check(
			"guide: sandbox setup hands off to the companion",
			await page.locator("[data-connect]").isVisible(),
		);
		const setup = new URL(
			await page
				.locator("[data-live-link]")
				.evaluate((el) => el.getAttribute("href") ?? ""),
		);
		check(
			"guide: selecting virtual machines updates the setup link and eligible services",
			setup.searchParams.get("boxLimit") === "0.03" &&
				setup.searchParams.get("isolation") === "vm" &&
				setup.searchParams.get("omit") === "agent37" &&
				(await page
					.locator("[data-target=agent37][data-excluded]")
					.isVisible()) &&
				(await page
					.locator("[data-target=boat]:not([data-excluded])")
					.isVisible()),
		);
		await page.keyboard.press("Escape");
		await swap("todo");
		await pickTarget("netlify").click();
		check(
			"guide: Pages transfers only the selected cloud to the companion",
			!(await run.isVisible()) &&
				(await page.locator("[data-live-link]").getAttribute("href"))?.includes(
					"publish=netlify",
				) === true,
		);

		await page.locator("#console > summary").click();
		const deployStations = page.locator("[data-deploy-stations]");
		await deployStations.waitFor({ state: "visible" });
		await page.waitForFunction(
			() =>
				!document.querySelector<HTMLButtonElement>("[data-deploy-stations]")
					?.disabled,
		);
		const selected = page.locator("[data-yard-select] option:checked");
		check(
			"pool: Local only starts with Browser WASM alone",
			(await selected.count()) === 1 &&
				(await selected.first().getAttribute("value")) === "browser-wasm",
		);
		await deployStations.click();
		await page.waitForFunction(() => {
			const state = document.querySelector("[data-deploy-state]")?.textContent;
			return state === "stations-ready" || state === "failed";
		});
		const poolState = await page.locator("[data-deploy-state]").textContent();
		const terminal =
			(await page.locator("[data-terminal]").textContent()) ?? "";
		check(
			"pool: stations provision on a static host",
			poolState === "stations-ready",
			terminal.split("\n").slice(-3).join(" · "),
		);
		check(
			"pool: browser-wasm station hosts in-page",
			terminal.includes("in-page browser Environment Station") ||
				terminal.includes("local station ready"),
		);

		const appChoice = page.locator("[data-app-select]");
		const terms = page.locator("[data-terms-fold]");
		for (const app of ["todo-api", "hello-world"]) {
			await appChoice.selectOption(app);
			const disclosure = (await terms.textContent()) ?? "";
			check(
				`ship: ${app} discloses local browser terms`,
				(await terms.isVisible()) &&
					(await page.locator("[data-pool-claim-url]").isHidden()) &&
					(await page.locator("[data-pool-claim-note]").isHidden()) &&
					(await page.locator("[data-claim-codes]").isHidden()) &&
					disclosure.includes("Browser WASM") &&
					disclosure.includes("0 claim actions") &&
					disclosure.includes("no sponsor") &&
					disclosure.includes("Current preview") &&
					!/Prisma|Vercel|deadline|48h/iu.test(disclosure),
			);
		}

		const deployApps = page.locator("[data-deploy-apps]");
		await page.waitForFunction(
			() =>
				!document.querySelector<HTMLButtonElement>("[data-deploy-apps]")
					?.disabled,
		);
		const deployApp = async () => {
			await deployApps.click();
			await page.waitForFunction(() => {
				const state = document.querySelector(
					"[data-deploy-state]",
				)?.textContent;
				return state === "live" || state === "failed";
			});
		};
		const hosts = page.locator("[data-host-frame]");
		await page.route("**/*.wasm", (route) => route.fulfill({ status: 503 }), {
			times: 1,
		});
		await deployApp();
		check(
			"ship: a failed runtime download leaves no host frame",
			(await page.locator("[data-deploy-state]").textContent()) === "failed" &&
				(await page.locator("[data-terminal]").textContent())?.includes(
					"503",
				) === true &&
				(await hosts.count()) === 0,
		);
		await deployApp();
		const shipState = await page.locator("[data-deploy-state]").textContent();
		const shipTerminal =
			(await page.locator("[data-terminal]").textContent()) ?? "";
		check(
			"ship: retry starts one live hello-world WIT component on the static artifact",
			shipState === "live" && (await hosts.count()) === 1,
			shipTerminal.split("\n").slice(-3).join(" · "),
		);
		check(
			"pool and ship: no provider requests, bridge probes or 404s",
			unexpectedRequests.length === 0,
			unexpectedRequests.join(", "),
		);
		const limited = await browser.newPage({
			viewport: { width: 390, height: 844 },
		});
		await limited.addInitScript(() => {
			Reflect.deleteProperty(WebAssembly, "Suspending");
			Object.defineProperty(navigator, "storage", {
				value: {
					getDirectory: async () => {
						throw new DOMException("Storage unavailable", "SecurityError");
					},
				},
			});
		});
		await limited.goto(origin + "/HoBo/examples/#native");
		await limited.locator(".guide-layout[aria-busy=false]").waitFor();
		const desktop = await limited
			.locator("[data-pick]")
			.evaluateAll((buttons) =>
				buttons.map((b) => b.getAttribute("data-pick")),
			);
		check(
			"guide: unsupported previews are omitted, remote apps remain available",
			desktop.join(",") === "todo,hello,ci,gateway,sandbox,workerd,native" &&
				!(await limited
					.locator(
						"[data-story=native] [data-target=browser],[data-story=workerd] [data-target=browser]",
					)
					.count()) &&
				!(await limited.locator(".guide-menu select").count()),
		);
		check(
			"guide: cloud rendering works without a Linux guest",
			(await limited
				.locator("[data-story=native] [data-target=cloudflare]")
				.isVisible()) && !(await limited.locator("[data-run]").isVisible()),
		);
		check(
			"guide: only route connectors change when a preview is unavailable",
			(await limited
				.locator("[data-story=native] .route-lines [data-path]")
				.count()) === 2 &&
				(await limited
					.locator("[data-story=native] .route-document svg path")
					.isVisible()),
		);
		await limited.locator("[data-story=native] [data-node=source]").click();
		check(
			"guide: mobile shows descriptions for every supported Bindle",
			(await limited.locator(".catalog-copy span:visible").count()) ===
				desktop.length,
		);
		await limited.locator("[data-pick=workerd]").click();
		check(
			"guide: shared booking remains visible with one supported cloud",
			(await limited
				.locator("[data-story=workerd] .route-document svg path")
				.isVisible()) &&
				(await limited
					.locator("[data-story=workerd] [data-target=cloudflare]")
					.isVisible()),
		);
		await limited.goto(origin + "/HoBo/examples/?copies=single#workerd");
		await limited.locator("[data-story=workerd] [data-node=route]").click();
		check(
			"guide: a single-cloud app ignores a stale copy rule and opens settings",
			await limited.locator("[data-routing] [value=all]:checked").isVisible(),
		);
		await limited.goto(origin + "/HoBo/examples/#agent");
		await limited.waitForURL("**/#todo");
		check(
			"guide: unavailable app link opens a supported app",
			await limited.locator("[data-story=todo]").isVisible(),
		);
		await limited.locator("[data-story=todo] [data-node=source]").click();
		await limited.locator("[data-pick=gateway]").click();
		await limited.locator("[data-settings-open]").click();
		await limited.locator("[name=models]").selectOption("device");
		await limited.locator("[data-runtime] [data-done]").click();
		check(
			"guide: local model has only the verified CPU route",
			(await limited.locator("[data-local-model]").isVisible()) &&
				!(await limited.getByText("WebGPU", { exact: true }).count()),
		);
		await limited.close();
		check(
			"page: no uncaught errors",
			pageErrors.length === 0,
			pageErrors.slice(0, 3).join(" · "),
		);
		for (const width of [390, 1440]) await verifyTrials(browser, width);
	} finally {
		await browser?.close();
	}
}

server.close();
if (failures.length > 0) {
	console.error(
		`\n${failures.length} check(s) failed — do not publish this dist.`,
	);
	process.exit(1);
}
console.log("\ndist verified: the Examples console works as deployed.");
