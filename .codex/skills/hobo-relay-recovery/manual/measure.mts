import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { request } from "node:http";
import { networkInterfaces } from "node:os";
import { chromium } from "playwright";

const [origin, rawPort, out, dimensions = "620", mode = "light"] =
	process.argv.slice(2);
assert(origin && rawPort && out);
const port = Number(rawPort),
	host = new URL(origin).hostname,
	ip = Object.values(networkInterfaces())
		.flat()
		.find((x) => x && !x.internal && x.family === "IPv4")?.address;
assert(ip);
const browser = await chromium.launch({
	executablePath: "/usr/bin/chromium",
	args: ["--no-sandbox", "--disable-dev-shm-usage"],
});
try {
	const context = await browser.newContext({
		viewport: { width: Number(dimensions), height: 900 },
		colorScheme: mode === "dark" ? "dark" : "light",
	});
	const violations: string[] = [];
	await context.route("**/*", async (route) => {
		const req = route.request(),
			url = new URL(req.url());
		if (url.origin === "https://chatgpt.com")
			return route.fulfill({
				contentType: "text/html",
				headers: {
					"Permissions-Policy": "clipboard-write=(), clipboard-read=()",
				},
				body:
					'<style>*{margin:0;border:none}iframe{width:100%;height:100vh}</style><iframe sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox" src="' +
					origin +
					'/"></iframe>',
			});
		if (url.origin !== origin || url.search) {
			violations.push("unexpected destination");
			return route.abort();
		}
		const h = await req.allHeaders();
		const headers: Record<string, string> = {
			"x-forwarded-host": host,
			"x-forwarded-proto": "https",
			"sec-fetch-dest": url.pathname === "/" ? "iframe" : "document",
		};
		for (const key of [
			"origin",
			"content-type",
			"x-relay-request",
			"sec-fetch-site",
		])
			if (h[key]) headers[key] = h[key];
		const response = await new Promise<{
			body: Buffer;
			status: number;
			headers: Record<string, string>;
		}>((resolve, reject) => {
			const q = request(
				{
					hostname: ip,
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
			q.end(req.postDataBuffer() ?? undefined);
		});
		await route.fulfill(response).catch(() => {});
	});
	const results = [];
	for (let rep = 0; rep < 3; rep++) {
		const shell = await context.newPage();
		shell.on("pageerror", (e) => violations.push(e.name));
		await shell.goto("https://chatgpt.com/");
		const frame = shell.frames().find((f) => f.url().startsWith(origin));
		assert(frame);
		await frame.locator("h1").waitFor({ timeout: 12000 });
		await frame
			.getByText(
				/configuration missing|[0-9]+ (settings|entries|items)|relay is ready/i,
			)
			.first()
			.waitFor({ timeout: 22000 });
		const report = await frame.evaluate(() => ({
			title: !!document.querySelector("h1"),
			marks: [...document.images].filter((i) => i.naturalWidth > 0).length,
			fit: document.body.scrollWidth <= innerWidth,
			external: !!document.querySelector('a[href$="/open"]'),
			fields: document.querySelectorAll("input").length,
			visible: !!document.querySelector("button"),
			target: document.body.innerText.includes("hobo-ci.vercel.app"),
			retry: !!document.querySelector("[data-recovery]"),
			noTypedLogo: !/(?:^|[^\w/-])hobo(?![\w/-])/i.test(
				document.body.innerText,
			),
			noIdentifiers: !/GitHub App ID|Owner account ID|App client ID/i.test(
				document.body.innerText,
			),
		}));
		results.push(report);
		if (rep === 0) await shell.screenshot({ path: out + ".png" });
		await shell.close();
	}
	await writeFile(out + ".json", JSON.stringify({ results, violations }));
	console.log(results[0], violations);
} finally {
	await browser.close();
}
