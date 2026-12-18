import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const STRICT =
	process.env.CI === "true" || process.env.HOBO_REQUIRE_BROWSER === "1";

async function launch(): Promise<Browser | undefined> {
	for (const executablePath of [
		process.env.PLAYWRIGHT_CHROMIUM_PATH,
		undefined,
	]) {
		if (executablePath !== undefined && !existsSync(executablePath)) continue;
		try {
			return await chromium.launch(
				executablePath === undefined ? {} : { executablePath },
			);
		} catch {}
	}
	return undefined;
}

const browser = await launch();
if (browser === undefined && STRICT)
	throw new Error(
		"opfs.browser.test.ts needs Playwright's Chromium here (CI or HOBO_REQUIRE_BROWSER=1): run `pnpm exec playwright install chromium-headless-shell` or set PLAYWRIGHT_CHROMIUM_PATH",
	);
if (browser === undefined)
	console.warn(
		"opfs.browser.test.ts skipped: no Playwright Chromium (set PLAYWRIGHT_CHROMIUM_PATH)",
	);

function requireBrowser(): Browser {
	if (browser === undefined) throw new Error("skipped without a browser");
	return browser;
}

const pact: {
	interactions: {
		description: string;
		response: { rows?: unknown[]; changes?: number; error?: string };
	}[];
} = JSON.parse(
	readFileSync(
		new URL("../contracts/sqlite-provider-port.pact.json", import.meta.url),
		"utf8",
	),
);

const TYPES = new Map([
	[".html", "text/html"],
	[".js", "text/javascript"],
	[".wasm", "application/wasm"],
]);

describe.skipIf(browser === undefined)(
	"the sqlite-wasm provider in a browser worker over OPFS",
	() => {
		const directory = mkdtempSync(join(tmpdir(), "hobo-wasm-sqlite-opfs-"));
		let server: Server;
		let origin = "";

		beforeAll(async () => {
			await build({
				entryPoints: [
					fileURLToPath(new URL("./support/opfs-worker.ts", import.meta.url)),
				],
				bundle: true,
				format: "esm",
				platform: "browser",
				outfile: join(directory, "worker.js"),
				logLevel: "error",
			});
			const wasmPackage = createRequire(import.meta.url).resolve(
				"@sqlite.org/sqlite-wasm/package.json",
			);
			copyFileSync(
				join(dirname(wasmPackage), "dist", "sqlite3.wasm"),
				join(directory, "sqlite3.wasm"),
			);
			server = createServer((request, response) => {
				const name =
					(request.url ?? "/").split("?")[0]?.slice(1) || "index.html";
				if (name === "index.html") {
					response.writeHead(200, { "content-type": "text/html" });
					response.end(
						`<!doctype html><script type="module">const phase = new URL(location.href).searchParams.get("phase"); const worker = new Worker("./worker.js?phase=" + phase, { type: "module" }); window.result = new Promise((resolve, reject) => { worker.onmessage = (event) => resolve(event.data); worker.onerror = (event) => reject(new Error(event.message)); });</script>`,
					);
					return;
				}
				const file = join(directory, name);
				if (!existsSync(file)) {
					response.writeHead(404).end();
					return;
				}
				response.writeHead(200, {
					"content-type":
						TYPES.get(extname(file)) ?? "application/octet-stream",
				});
				response.end(readFileSync(file));
			});
			await new Promise<void>((resolve) =>
				server.listen(0, "127.0.0.1", resolve),
			);
			const address = server.address();
			origin = `http://127.0.0.1:${address instanceof Object ? address.port : 0}`;
		}, 60_000);

		afterAll(async () => {
			await browser?.close();
			await new Promise((resolve) => server?.close(resolve));
			rmSync(directory, { recursive: true, force: true });
		});

		async function run(page: import("playwright").Page, phase: string) {
			await page.goto(`${origin}/index.html?phase=${phase}`);
			return page.evaluate("window.result");
		}

		it("passes the sqlite-provider-port pact on an OPFS SAHPool database", async () => {
			const page = await requireBrowser().newPage();
			const { storage, results } = await run(page, "pact");
			expect(storage).toBe("opfs");
			expect(results).toHaveLength(pact.interactions.length);
			pact.interactions.forEach(({ description, response }, index) => {
				const actual = results[index];
				expect(actual.description).toBe(description);
				if (response.error !== undefined)
					expect(actual.error).toContain(response.error);
				else if (response.rows !== undefined)
					expect(actual.rows).toEqual(response.rows);
				else expect(actual.changes).toBe(response.changes);
			});
			await page.close();
		}, 60_000);

		it("keeps a WAL write made by a worker that never closed its database", async () => {
			const context = await requireBrowser().newContext();
			const page = await context.newPage();
			expect(await run(page, "write")).toEqual({
				journalMode: "wal",
				written: true,
			});
			const after = await run(page, "read");
			expect(after.journalMode).toBe("wal");
			expect(after.rows).toEqual([{ id: "1", body: { hex: "010203" } }]);
			expect(after.backupPages).toBeGreaterThan(0);
			await context.close();
		}, 60_000);
	},
);
