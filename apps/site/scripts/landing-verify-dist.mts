import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "playwright";

const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2)
	args.set(process.argv[i], process.argv[i + 1] ?? "");

const DIST = resolve(args.get("--dist") ?? "dist");
const PORT = Number(args.get("--port") ?? 0);
const PHASE_LANES = Number(args.get("--lanes") ?? 8);

const TYPES = new Map([
	[".html", "text/html"],
	[".css", "text/css"],
	[".js", "text/javascript"],
	[".json", "application/json"],
	[".png", "image/png"],
	[".svg", "image/svg+xml"],
	[".webp", "image/webp"],
	[".txt", "text/plain"],
	[".woff2", "font/woff2"],
]);

function serve(dist: string, port: number): Promise<http.Server> {
	const server = http.createServer((req, res) => {
		const url = decodeURIComponent((req.url ?? "/").split("?")[0]);
		let path = url.startsWith("/HoBo") ? url.slice("/HoBo".length) : url;
		if (path === "" || path.endsWith("/")) path += "index.html";
		let file = join(dist, path);
		if (!existsSync(file) && existsSync(join(dist, path, "index.html")))
			file = join(dist, path, "index.html");
		if (!existsSync(file)) {
			res.writeHead(404, { "content-type": "text/plain" });
			res.end("not found");
			return;
		}
		res.writeHead(200, {
			"content-type": TYPES.get(extname(file)) ?? "application/octet-stream",
		});
		res.end(readFileSync(file));
	});
	return new Promise((ok) =>
		server.listen(port, "127.0.0.1", () => ok(server)),
	);
}

const failures: string[] = [];
function check(label: string, ok: boolean, detail = ""): void {
	console.log(
		`${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`,
	);
	if (!ok) failures.push(label);
}

async function swipe(
	page: Page,
	x: number,
	from: number,
	to: number,
): Promise<void> {
	const cdp = await page.context().newCDPSession(page);
	await cdp.send("Input.dispatchTouchEvent", {
		type: "touchStart",
		touchPoints: [{ x, y: from }],
	});
	for (let i = 1; i <= 8; i++) {
		await cdp.send("Input.dispatchTouchEvent", {
			type: "touchMove",
			touchPoints: [{ x, y: from + ((to - from) * i) / 8 }],
		});
		await page.waitForTimeout(16);
	}
	await cdp.send("Input.dispatchTouchEvent", {
		type: "touchEnd",
		touchPoints: [],
	});
	await cdp.detach();
}

async function at(page: Page, step: number) {
	await page.waitForFunction(
		(n) =>
			document.querySelector("#scene")?.getAttribute("data-step") === String(n),
		step,
	);
}
async function checkEnding(page: Page, size: string) {
	const final = await page.evaluate(() => {
		const links = Array.from(
			document.querySelectorAll<HTMLAnchorElement>("#agents .sources a"),
		);
		const targets = document.querySelectorAll("#agents .sources > *");
		const chapters = Array.from(
			document.querySelectorAll("main section.chapter"),
		);
		return {
			sequence: chapters.map((el) => el.id).join(","),
			headings: chapters
				.map((el) => el.querySelector("h2")?.textContent?.trim())
				.join("|"),
			links: links.map((a) => a.href).join(" "),
			visible: Array.from(targets).every((el) => {
				const r = el.getBoundingClientRect();
				return (
					r.width > 0 &&
					r.left >= 0 &&
					r.right <= innerWidth + 1 &&
					r.top >= 0 &&
					r.bottom <= innerHeight + 1 &&
					el.contains(
						document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2),
					)
				);
			}),
			endsAtQuickstart:
				Math.abs(
					(document.querySelector("#agents")?.getBoundingClientRect().bottom ??
						0) - innerHeight,
				) < 2,
			width: document.documentElement.scrollWidth,
			legacy: document.querySelectorAll(
				"main > :not(#trailhead,script,style), .site-footer, .section, .table-wrap, #designs, [data-set], [data-ridge-skin]",
			).length,
		};
	});
	check(
		`${size} only the approved Ridgeline chapters`,
		final.sequence === "sim,codeLab,agents" &&
			final.headings === "Choose a path.|Pack once.|Take it with you." &&
			final.legacy === 0,
	);
	check(
		`${size} page ends at the quickstart links`,
		final.endsAtQuickstart &&
			final.visible &&
			final.width === page.viewportSize()?.width,
	);
	const home = new URL(page.url()).origin;
	check(
		`${size} docs, examples and repository destinations`,
		final.links ===
			`${home}/HoBo/guide/getting-started/ ${home}/HoBo/examples/ https://github.com/Hobo-Labs/HoBo`,
	);
}

async function fitAt(
	page: Page,
	origin: string,
	width: number,
	height: number,
) {
	await page.setViewportSize({ width, height });
	await page.emulateMedia({
		reducedMotion: "reduce",
		colorScheme: width < 700 ? "dark" : "light",
	});
	await page.goto(`${origin}/HoBo/`);
	await page.evaluate(() => document.fonts.ready);
	const size = `${width}×${height}`;
	for (const step of [0, 1, 2, 3]) {
		await page.locator(".stops button").nth(step).click();
		await at(page, step);
		const result = await page.evaluate(() => {
			const rect = (selector: string) =>
				(
					document.querySelector(selector) as HTMLElement
				).getBoundingClientRect();
			const story = rect("#words"),
				sign = rect(".stop:not([inert])"),
				header = rect("#roadbook header"),
				footer = rect("#scene footer");
			const contained = (box: DOMRect) =>
				box.top >= header.bottom - 1 &&
				box.bottom <= footer.top + 1 &&
				box.left >= -1 &&
				box.right <= innerWidth + 1;
			const fits =
				contained(story) &&
				contained(sign) &&
				contained(rect(".bo")) &&
				footer.bottom <= innerHeight + 1 &&
				document.documentElement.scrollWidth === innerWidth;
			const separate = story.right < sign.left || story.bottom < sign.top;
			const visible = Array.from(
				document.querySelectorAll(".stops button,.arrows button"),
			).every((button) => {
				const b = button.getBoundingClientRect();
				return button.contains(
					document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2),
				);
			});
			return { fits, separate, visible, story, sign };
		});
		check(
			`${size} stop ${step} fits with reachable controls`,
			result.fits && result.separate && result.visible,
			result.fits && result.separate && result.visible
				? ""
				: JSON.stringify(result),
		);
	}
	check(
		`${size} respects reduced motion`,
		(await page.locator(".bo.walk,.flight").count()) === 0 &&
			(await page.locator("#motion").isDisabled()),
	);
	await page.locator(".arrows [data-next]").click();
	await at(page, 0);
	await page.keyboard.press("End");
	await page.waitForFunction(
		() =>
			Math.abs(document.documentElement.scrollHeight - innerHeight - scrollY) <
			2,
	);
	await checkEnding(page, size);
}
async function touch(
	browser: Browser,
	origin: string,
	width: number,
	height: number,
) {
	const page = await browser.newPage({
		viewport: { width, height },
		hasTouch: true,
		isMobile: true,
		reducedMotion: "reduce",
	});
	page.setDefaultTimeout(12000);
	try {
		await page.goto(`${origin}/HoBo/`);
		await page.locator("#mobile").tap();
		await page.locator("#menu [data-jump=agents]").tap();
		await page.waitForFunction(() => document.activeElement?.id === "agents");
		check(
			`${width} mobile menu reaches agent instructions`,
			await page
				.locator("#agents")
				.evaluate((el) => el.getBoundingClientRect().top < innerHeight),
		);
		await page.locator("#agents [data-go='0']").tap();
		await page.waitForFunction(() => scrollY === 0);
		await swipe(page, width / 2, height - 125, 110);
		await page.waitForFunction(() => scrollY > 0);
		check(
			`${width} touch moves the trail`,
			await page.evaluate(() => scrollY > 0),
		);
	} finally {
		await page.context().close();
	}
}
async function links(page: Page, origin: string) {
	await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "light" });
	await page.goto(`${origin}/HoBo/#roles`);
	for (const [target, chapter] of Object.entries({
		roles: "codeLab",
		compare: "sim",
		how: "codeLab",
		vocabulary: "codeLab",
		why: "sim",
		"ai-native": "agents",
		"get-started": "agents",
		"how-title": "codeLab",
		trailhead: "trailhead",
	})) {
		await page.evaluate((id) => {
			location.hash = id;
		}, target);
		await page.waitForFunction((id) => {
			const top = document.getElementById(id)?.getBoundingClientRect().top;
			return top !== undefined && top >= -2 && top < innerHeight;
		}, chapter);
		check(
			`bookmark #${target} reaches ${chapter}`,
			new URL(page.url()).hash === `#${target}` &&
				(await page
					.locator(`#${target}`)
					.evaluate((el, id) => el.closest(`#${id}`) !== null, chapter)),
		);
	}
	const hrefs = await page
		.locator('a[href^="/"]')
		.evaluateAll((elements) =>
			elements.map((e) => e.getAttribute("href") ?? ""),
		);
	const broken = hrefs.filter((href) => {
		const path = href.split("#")[0];
		return !path.startsWith("/HoBo/") || !existsSync(join(DIST, path.slice(6)));
	});
	check(
		"every internal link has a Pages target",
		broken.length === 0,
		broken.join(", "),
	);
	await page.locator("#theme").click();
	await page.evaluate(() => localStorage.setItem("hobo-design", "cutout"));
	await page.reload();
	check(
		"remembered night mode, default ink",
		await page.evaluate(
			() =>
				document.documentElement.dataset.theme === "dark" &&
				!document.documentElement.dataset.ridgeSkin,
		),
	);
	check(
		"Ink has no style picker",
		(await page.locator("#designs,[data-set],[data-ridge-skin]").count()) === 0,
	);
	await page.locator("#theme").click();
	check(
		"Ink switches back to day",
		(await page.locator("html").getAttribute("data-theme")) === "light",
	);
	await page.locator('header nav [data-jump="agents"]').click();
	check(
		"Agents shortcut reaches the quickstart",
		await page
			.locator("#agents")
			.evaluate((el) => el === document.activeElement),
	);
	await page.locator("#agents [data-go]").click();
	await at(page, 0);
	await page.locator('#words [data-act="primary"]:visible').focus();
	await page.keyboard.press("ArrowRight");
	await at(page, 1);
	check(
		"focus follows the action",
		await page.evaluate(
			() => document.activeElement?.getAttribute("data-act") === "primary",
		),
	);
	await page.keyboard.press("ArrowLeft");
	await at(page, 0);
	await page.locator(".waysign [data-go='2']").click();
	await at(page, 2);
	await page.locator(".stops button").last().click();
	await at(page, 3);
	check(
		"marker keeps focus",
		await page
			.locator(".stops button")
			.last()
			.evaluate((b) => b === document.activeElement),
	);
	await page.locator("#words [data-open]:visible").click();
	check(
		"quickstart includes local command and package warning",
		((await page.locator("#local").textContent()) ?? "").includes(
			"pnpm -C examples/try-site routing:demo",
		) &&
			((await page.locator("#local").textContent()) ?? "").includes("npx hobo"),
	);
	await page.keyboard.press("Escape");
	await page.locator('#words [data-act="primary"]:visible').click();
	check(
		"cap follows the last stop",
		(await page.locator("#amount").inputValue()) === "2" &&
			!(await page.locator("#grant").isChecked()),
	);
	for (const [cap, credit, status] of [
		[2, false, "503 · Budget exhausted"],
		[3, false, "200 · Cloudflare Workers"],
		[10, false, "200 · Cloudflare Workers"],
		[1, true, "200 · AWS Lambda"],
	] as const) {
		await page.locator("#amount").fill(String(cap));
		await page.locator("#grant").setChecked(credit);
		await page.locator("#send").click();
		check(
			`simulated request ${cap} ${status}`,
			(await page.locator("#arrival").textContent()) === status,
		);
	}
	check("log bounded", (await page.locator("#history li").count()) === 3);
	await page.locator("#restore").click();
	check(
		"reset example",
		(await page.locator("#history li").count()) === 1 &&
			(await page.locator("#amount").inputValue()) === "5",
	);
	for (const [i, text] of [
		"bindle(",
		"initialCredit",
		"defineStation(",
	].entries()) {
		await page.locator("[data-file]").nth(i).click();
		check(
			`file ${i}`,
			((await page.locator("#snippet").textContent()) ?? "").includes(text),
		);
	}
}
async function animation(page: Page, origin: string) {
	await page.emulateMedia({ reducedMotion: "no-preference" });
	await page.goto(`${origin}/HoBo/`);
	await page.locator(".birds").waitFor();
	await page
		.locator(".puff")
		.first()
		.evaluate((b) => {
			b.click();
			b.click();
			b.click();
		});
	await page.locator(".ufo").waitFor();
	check(
		"three bounces summon one UFO",
		(await page.locator(".flight").count()) === 1,
	);
	await page.locator(".waysign [data-go='1']").click();
	await page.locator(".bo.walk.east").waitFor();
	await at(page, 1);
	await page.locator(".bo:not(.walk)").waitFor();
	await page.locator("[data-prev]").click();
	await page.locator(".bo.west canvas").waitFor();
	check(
		"Bo is in front of the scenery",
		await page.evaluate(
			() =>
				Number(
					getComputedStyle(document.querySelector(".bo") as HTMLElement).zIndex,
				) >
				Number(
					getComputedStyle(document.querySelector(".stop") as HTMLElement)
						.zIndex,
				),
		),
	);
	await at(page, 0);
	await page.locator("#motion").click();
	await page.reload();
	check(
		"remembered pause",
		(await page.locator(".flight,.bo.walk").count()) === 0 &&
			(await page.locator("#motion").getAttribute("aria-label")) ===
				"Resume motion",
	);
	await page.locator("#motion").click();
	await page.mouse.wheel(0, 650);
	await at(page, 1);
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.locator(".bo:not(.walk)").waitFor();
	const bytes = await page.evaluate(() =>
		performance
			.getEntriesByType("resource")
			.reduce(
				(sum, r) => sum + (r as PerformanceResourceTiming).decodedBodySize,
				document.documentElement.outerHTML.length,
			),
	);
	check(
		"landing resources below 400 KiB decoded",
		bytes > 0 && bytes < 400 * 1024,
		`${bytes} bytes`,
	);
}
async function offline(page: Page, origin: string) {
	await page.goto(`${origin}/HoBo/`);
	const save = page.waitForEvent("download");
	await page.locator("header [data-offline]").click();
	const download = await save;
	const html = readFileSync(await download.path(), "utf8");
	check(
		"download includes font license and the Ink walk",
		download.suggestedFilename() === "HoBo-Ridgeline.html" &&
			html.includes("Apache License") &&
			html.includes("data:image/webp"),
	);
	const requests: string[] = [];
	const file = `${origin}/offline-check`;
	await page.route("**/*", (route) => {
		const url = route.request().url();
		if (url === file)
			return route.fulfill({ contentType: "text/html", body: html });
		requests.push(url);
		return route.abort();
	});
	await page.context().setOffline(true);
	await page.goto(file);
	await page.locator("#arrival").getByText("200 · AWS Lambda").waitFor();
	await page.locator("#grant").uncheck();
	await page.locator("#send").click();
	check(
		"saved walk works without the server",
		(await page.locator("#arrival").textContent()) ===
			"200 · Cloudflare Workers" &&
			requests.length === 0 &&
			(await page.locator("[data-offline]").count()) === 0,
		requests.join(", "),
	);
}
async function fallback(browser: Browser, origin: string) {
	const page = await browser.newPage({ javaScriptEnabled: false });
	try {
		await page.goto(`${origin}/HoBo/`);
		check(
			"static heading and docs links",
			(await page.locator("h1").isVisible()) &&
				(await page.locator("noscript a").first().isVisible()),
		);
		check(
			"static page has no retired sections or alternate themes",
			(await page.locator(".section, .site-footer, #designs").count()) === 0,
		);
	} finally {
		await page.context().close();
	}
}

const server = await serve(DIST, PORT);
const { port } = server.address() as AddressInfo;
const origin = `http://127.0.0.1:${port}`;
let browser: Browser | null = null;
try {
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
	browser = await chromium.launch(executablePath ? { executablePath } : {});
	const open = browser;
	const errors: string[] = [];
	const onPage = (run: (page: Page) => Promise<void>) => async () => {
		const page = await open.newPage();
		page.setDefaultTimeout(12000);
		page.on("pageerror", (e) => errors.push(e.message));
		try {
			await run(page);
		} finally {
			await page.context().close();
		}
	};
	const phases: (() => Promise<void>)[] = [
		...[
			[320, 568],
			[360, 740],
			[390, 844],
			[768, 1024],
			[844, 390],
			[900, 560],
			[1024, 600],
			[1280, 620],
			[1280, 800],
			[1366, 657],
			[1440, 900],
		].map(([w, h]) => onPage((page) => fitAt(page, origin, w, h))),
		() => touch(open, origin, 390, 844),
		() => touch(open, origin, 360, 740),
		onPage((page) => links(page, origin)),
		onPage((page) => animation(page, origin)),
		onPage((page) => offline(page, origin)),
		() => fallback(open, origin),
	];
	const lanes = Math.max(1, PHASE_LANES);
	await Promise.all(
		Array.from({ length: lanes }, async () => {
			for (let phase = phases.shift(); phase; phase = phases.shift())
				await phase();
		}),
	);
	check(
		"page: no uncaught errors",
		errors.length === 0,
		errors.slice(0, 3).join(" · "),
	);
} finally {
	await browser?.close();
	server.close();
}

if (failures.length > 0) {
	console.error(
		`\n${failures.length} check(s) failed — do not publish this dist.`,
	);
	process.exit(1);
}
console.log(
	"\ndist verified: every stop of the trail reads at every size checked.",
);
