import { chromium } from "playwright";

let probe: Promise<boolean> | undefined;

export function headlessChromiumOptions() {
	const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
	return executablePath
		? { headless: true, executablePath }
		: { headless: true };
}

async function launches(): Promise<boolean> {
	try {
		await (await chromium.launch(headlessChromiumOptions())).close();
		return true;
	} catch (error) {
		if (process.env.CI === "true" || process.env.HOBO_REQUIRE_BROWSER === "1")
			throw new Error(
				"this test needs Playwright's Chromium here (CI or HOBO_REQUIRE_BROWSER=1): run `pnpm exec playwright install chromium-headless-shell`",
				{ cause: error },
			);
		return false;
	}
}

export function browserAvailable(): Promise<boolean> {
	probe ??= launches();
	return probe;
}
