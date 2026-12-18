import { $, all } from "./scene";

async function read(path: string) {
	const response = await fetch(path);
	if (!response.ok) throw new Error(`Could not load ${path}`);
	return response;
}

async function embed(path: string) {
	const blob = await (await read(path)).blob();
	return new Promise<string>((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result));
		reader.onerror = () => reject(reader.error);
		reader.readAsDataURL(blob);
	});
}

async function saveOffline() {
	const home = new URL(
		import.meta.env.BASE_URL.replace(/\/?$/u, "/"),
		location.origin,
	);
	const html = await (await read(home.href)).text();
	const page = new DOMParser().parseFromString(html, "text/html");
	for (const el of page.querySelectorAll("[data-offline],link[rel=preload]"))
		el.remove();
	for (const link of page.querySelectorAll<HTMLAnchorElement>('a[href^="/"]'))
		link.href = new URL(link.pathname, location.origin).href;
	const styles = Array.from(
		page.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'),
	);
	const assets = Array.from(
		page.querySelectorAll<HTMLImageElement | HTMLScriptElement>(
			"img[src],script[src]",
		),
	);
	await Promise.all([
		...assets.map(async (el) => {
			el.src = await embed(el.src);
		}),
		...styles.map(async (link) => {
			let css = await (await read(link.href)).text();
			const paths = new Set(
				Array.from(css.matchAll(/url\(["']?(\/[^"')]+)["']?\)/g), (m) => m[1]),
			);
			for (const path of paths) css = css.replaceAll(path, await embed(path));
			const style = page.createElement("style");
			style.textContent = css;
			link.replaceWith(style);
		}),
	]);
	const icon = page.querySelector<HTMLLinkElement>('link[rel="icon"]');
	if (icon) icon.href = await embed(icon.href);
	const license = page.createElement("template");
	license.id = "chewy-license";
	license.content.textContent = await (
		await read(new URL("fonts/chewy-LICENSE.txt", home).href)
	).text();
	page.body.append(license);
	const file = new Blob(["<!doctype html>", page.documentElement.outerHTML], {
		type: "text/html",
	});
	const download = document.createElement("a");
	download.href = URL.createObjectURL(file);
	download.download = "HoBo-Ridgeline.html";
	download.click();
	window.setTimeout(() => URL.revokeObjectURL(download.href), 30000);
}

const buttons = all<HTMLButtonElement>("[data-offline]");
for (const button of buttons)
	button.addEventListener("click", async () => {
		const status = $("#offline-status");
		status.hidden = true;
		for (const b of buttons) b.disabled = true;
		try {
			await saveOffline();
		} catch {
			status.textContent =
				"Couldn’t save the walk. Check your connection and try again.";
			status.hidden = false;
			window.setTimeout(() => {
				status.hidden = true;
			}, 5000);
		} finally {
			for (const b of buttons) b.disabled = false;
		}
	});
