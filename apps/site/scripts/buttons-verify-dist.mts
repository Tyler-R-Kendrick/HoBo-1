import assert from "node:assert/strict";
import { createMarkdownProcessor } from "@astrojs/markdown-remark";
import type { Page } from "playwright";

export async function verifyButtons(page: Page, origin: string) {
	const base = `${origin}/HoBo/apps/`;
	const processor = await createMarkdownProcessor();
	await page.addInitScript(() => {
		const updates: { opens: number; reviews: number }[] = [];
		document.addEventListener("hobo:review-counts", (event) => {
			if (event instanceof CustomEvent) updates.push(event.detail);
			document.documentElement.dataset.counts = JSON.stringify(updates);
		});
		Object.defineProperty(navigator, "clipboard", { value: undefined });
	});
	for (const width of [390, 1440]) {
		await page.setViewportSize({ width, height: 930 });
		for (const source of ["catalog", "repository"]) {
			await page.goto(`${base}buttons/`);
			const preview = page.locator("[data-preview]");
			await preview.waitFor();
			await page.getByText("Find a GitHub repository").press("Enter");
			const field = page.locator("[data-repository]");
			await field.fill("Unknown/project");
			await field.press("Enter");
			await page.getByText(/No reviewed match/).waitFor();
			assert.equal(await field.inputValue(), "");
			assert(await preview.isHidden());
			assert(
				await page.getByRole("button", { name: "Copy Markdown" }).isDisabled(),
			);
			await field.fill("n8n-io/nod");
			await field.press("Enter");
			await page.getByText(/Matched n8n-io/).waitFor();
			assert.equal(await page.locator("#listing").inputValue(), "nod");
			assert.equal(
				await page.locator("#intent option[value=try]:disabled").count(),
				1,
			);
			assert.equal(await page.locator("#intent").inputValue(), "compare");
			await page.locator("#listing").selectOption("todo-api");
			await page.locator("#source").selectOption(source);
			await page.locator("#intent").selectOption("try");
			await page.getByRole("button", { name: "Copy Markdown" }).press("Enter");
			await page.getByText(/highlighted text/).waitFor();
			const snippet = await page
				.getByLabel("Markdown", { exact: true })
				.inputValue();
			const anchor = await page
				.getByLabel("HTML", { exact: true })
				.inputValue();
			const canonical = await preview.getAttribute("href");
			assert(canonical);
			const link = new URL(canonical);
			assert.equal(link.origin, "https://hobo-labs.github.io");
			assert.equal(link.searchParams.has("repo"), source === "repository");
			assert(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
			);
			const rendered = await processor.render(snippet);
			const html = rendered.code + anchor;
			assert.equal(
				html.split(`src="${link.origin}/HoBo/apps/badges/`).length,
				3,
			);
			await page.setContent(
				html.replaceAll(`src="${link.origin}`, `src="${origin}`),
			);
			assert(
				await page.evaluate(() =>
					Array.from(document.images).every(
						(image) => image.complete && image.naturalWidth > 0,
					),
				),
			);
			const readme = page.getByRole("link", {
				name: "Try in the browser · To-do list",
			});
			assert.equal(await readme.count(), 2);
			for (const item of await readme.all())
				assert.equal(await item.getAttribute("href"), canonical);
			await readme.evaluateAll((links, localhost) => {
				for (const a of links)
					if (a instanceof HTMLAnchorElement)
						a.href = localhost + a.pathname + a.search;
			}, origin);
			await readme.nth(source === "catalog" ? 0 : 1).press("Enter");
			await page.getByText("Hobo-Labs", { exact: true }).waitFor();
			assert.equal(
				await page.locator("[data-revision]").textContent(),
				link.searchParams.get("ref"),
			);
			assert(await page.locator("[data-trial]").isHidden());
			await page.getByRole("button", { name: "Cancel" }).press("Enter");
			await page.getByText(/Review canceled/).waitFor();
			await page.getByRole("button", { name: "Review again" }).press("Enter");
			await page.getByRole("button", { name: "Finish review" }).press("Enter");
			assert.deepEqual(
				await page.locator("html").getAttribute("data-counts"),
				JSON.stringify([
					{ opens: 1, reviews: 0 },
					{ opens: 1, reviews: 1 },
				]),
			);
			assert(
				await page.evaluate(
					() => document.documentElement.scrollWidth <= innerWidth,
				),
			);
			await page
				.getByRole("link", { name: "Open browser trial" })
				.press("Enter");
			await page.locator("button[aria-controls=trial]:enabled").waitFor();
			assert.equal(
				new URL(page.url()).searchParams.get("ref"),
				link.searchParams.get("ref"),
			);
			assert(await page.locator("iframe").isHidden());
			const reviewed = origin + link.pathname + link.search;
			await page.goto(`${reviewed}&redirect=%2F%3Fconsent%3D1`);
			await page.getByText(/can’t verify this link/).waitFor();
			assert.equal(new URL(page.url()).search, "");
			assert(await page.locator("[data-confirm]").isHidden());
			await page.goto(`${base}todo-api/?ref=unverified`);
			await page.getByText(/revision doesn’t match/).waitFor();
			assert(await page.locator("button[aria-controls=trial]").isDisabled());
			await page.clock.setFixedTime(new Date("2100-01-01"));
			await page.goto(reviewed);
			await page.getByRole("button", { name: "Finish review" }).press("Enter");
			assert(await page.locator("[data-trial]").isHidden());
			await page.getByText(/No current browser verification/).waitFor();
			await page.clock.setFixedTime(new Date("2026-12-14T12:00:00Z"));
		}
		console.log(
			width,
			"px · README, pinned source, review, stale evidence and revision checks passed",
		);
	}
}
