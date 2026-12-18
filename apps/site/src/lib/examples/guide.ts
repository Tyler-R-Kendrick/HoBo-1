import { appRules, enforceAppRules } from "./application-rules.js";
import { availableExamples } from "./browser/available.js";
import { runLinux } from "./browser/linux.js";
import { openPreview } from "./browser/preview.js";
import type { Task } from "./browser/tasks.js";
import { transfer } from "./browser/transfer.js";
import { destinationDialog } from "./destination.js";
import { guideElement } from "./guide-element.js";
import { aiGuide } from "./live/ai-ui.js";
import { deployments, launchApp, planApp } from "./live/app-ui.js";
import { githubGuide } from "./live/ci-ui.js";
import { connectionPanel } from "./live/connection/ui.js";
import { sandboxControls } from "./live/sandbox/settings.js";
import {
	hasList,
	isApp,
	PROVIDERS,
	type Provider,
	type Workload,
} from "./live/types.js";
import { routeNodes } from "./route-nodes.js";
import { routingDialog } from "./routing-rules.js";

const clouds: Provider[] = ["cloudflare", "netlify"];
const pressed = (el: Element) => el.getAttribute("aria-pressed") === "true";
const press = (el: Element, value: boolean) =>
	el.setAttribute("aria-pressed", String(value));
const name = (id: Provider) => PROVIDERS[id].label;

export async function startGuide() {
	const root = guideElement<HTMLElement>(document, "[data-guide]");
	const get = (selector: string) => guideElement<HTMLElement>(root, selector);
	const settingsDialog = routingDialog(root);
	root.addEventListener("pricesready", settingsDialog.refresh);
	const run = guideElement<HTMLButtonElement>(root, "[data-run]");

	const publishNext = get("[data-publish-next]");
	const label = guideElement(run, "span");

	const step = get("[data-step]");
	const message = get("[data-message]");
	const output = get("[data-output]");
	const preview = get("[data-preview]");
	const base = root.dataset.base ?? "";
	if (!base) throw new Error("Missing examples URL.");
	const { result: local, storage } = await availableExamples(base);
	let temporaryTasks: Task[] = [];
	const tasks = transfer(root, base, () => temporaryTasks);
	const choices = new Set(local);
	choices.add("gateway");
	choices.add("sandbox");
	if (!local.has("gateway"))
		get("[name=models] option[value=device]").setAttribute(
			"data-unavailable",
			"",
		);
	if (crypto.subtle) {
		choices.add("workerd");
		if (
			"WebAssembly" in globalThis &&
			document.createElement("canvas").getContext("2d")
		)
			choices.add("native");
	}
	const seeds = new Map<string, number[]>();
	const targets = () =>
		story.querySelectorAll<HTMLElement>("button[data-target]");
	const target = (name: string) =>
		story.querySelector<HTMLElement>("[data-target=" + name + "]");
	const publishState = consent("include-state");
	function consent(name: string) {
		return guideElement<HTMLInputElement>(root, "[name=" + name + "]");
	}

	const copies = deployments(get("[data-copies]"));
	const dialog = destinationDialog(root);
	const boxes = sandboxControls(root, dialog, reset);
	const ci = githubGuide(root, output, highlight, dialog, reset);
	const ai = aiGuide(root, output, highlight);
	const live = guideElement<HTMLAnchorElement>(root, "[data-live-link]");

	const connect = get("[data-connect]");
	const slot = get("[data-setup-slot]");
	const localCheck = get("[data-check-code]");
	localCheck.hidden = !local.has("sandbox");
	let kind: Workload | "ci" = "todo";
	let story = get("[data-story=todo]");
	let connected = false;
	const edge = root.hasAttribute("data-edge");
	const connections = connectionPanel(
		root,
		ci,
		root.hasAttribute("data-companion") && !edge,
		() => kind,
		(defaults) => {
			clearKeys();
			ci.invalidate();
			if (defaults) applyDefaults(defaults);
			if (preview.hidden) reset();
		},
	);
	function applyDefaults(ids: string[]) {
		for (const id of clouds) consent(id).checked = false;
		for (const section of root.querySelectorAll<HTMLElement>("[data-story]")) {
			if (!isApp(section.dataset.story)) continue;
			for (const button of section.querySelectorAll<HTMLElement>(
				"button[data-target]",
			))
				press(button, ids.includes(button.dataset.target ?? ""));
			enforceAppRules(section);
		}
	}
	const cloudflareHandoff =
		root.hasAttribute("data-cloudflare-handoff") || !window.Worker;
	if (edge && cloudflareHandoff) {
		for (const button of root.querySelectorAll<HTMLElement>(
			"[data-target=cloudflare], [data-host=cloudflare]",
		)) {
			const hint = button.querySelector("small");
			if (hint) hint.textContent = "Publish on desktop";
			else if (button.hasAttribute("data-host"))
				button.textContent = "Cloudflare via desktop";
		}
	}
	let revoke: (() => void) | undefined;
	const hosted = () =>
		!!story.querySelector("[data-host=cloudflare][aria-pressed=true]");
	const chosen = () =>
		!isApp(kind) ||
		!!story.querySelector("button[data-target][aria-pressed=true]");
	const selected = (): Provider[] =>
		isApp(kind)
			? clouds.filter(
					(id) => target(id)?.getAttribute("aria-pressed") === "true",
				)
			: hosted()
				? ["cloudflare"]
				: [];
	const missing = () => selected().filter((id) => !copies.find(kind, id));
	const blocked = () =>
		chosen() &&
		((!connected && (kind === "sandbox" || selected().length > 0)) ||
			(edge && cloudflareHandoff && missing().includes("cloudflare")));

	function highlight(id: string) {
		story.querySelectorAll<HTMLElement>("[data-target]").forEach((el, i) => {
			if (el.dataset.target !== id) return;
			el.setAttribute("data-routed", "");
			const path = el
				.closest(".route-map")
				?.querySelector("[data-path='" + i + "']");
			if (!path) return;
			path.setAttribute("data-traced", "");
			path.parentElement?.append(path);
		});
	}
	function clearKeys() {
		ai.gateway.clear();
		boxes.clear();
		for (const el of root.querySelectorAll<HTMLInputElement>(
			'input[type="password"]',
		))
			el.value = "";
	}
	function busy(value: boolean) {
		get(".guide-menu").inert = value;
		get("[data-open-connections]").inert = value;

		story.inert = value;
		for (const tool of root.querySelectorAll<HTMLElement>("[data-tools]"))
			tool.inert = value;
		get("[data-consent]").inert = value;
		publishNext.inert = value;
		run.disabled = value;
		run.setAttribute("aria-busy", String(value));
	}
	function status(state: string, title: string, detail: string) {
		root.dataset.state = state;
		step.textContent = title;
		message.textContent = detail;
		const waitingForResult =
			!isApp(kind) &&
			(state === "checking" || state === "routing") &&
			!output.hasChildNodes() &&
			kind !== "ci";
		output.setAttribute("aria-busy", String(waitingForResult));
		output.hidden = !output.hasChildNodes() && !waitingForResult;
	}
	function failure(error: Error | undefined) {
		status(
			"error",
			"Couldn’t finish",
			error instanceof Error ? error.message : "Please try again.",
		);
	}
	function actions() {
		const needs = missing();
		const app = isApp(kind),
			waiting = !chosen();
		if (app)
			targets().forEach((button, i) => {
				story
					.querySelector('[data-path="' + i + '"]')
					?.toggleAttribute("data-selected", pressed(button));
			});
		publishNext.hidden =
			!app || preview.hidden || story.dataset.copyRule === "private";
		get("[data-prompt]").hidden = !waiting;
		const seed = seeds.get(kind);
		get("[data-import-state]").hidden = !seed;
		get("[data-import-label]").textContent =
			kind === "workerd"
				? "Bring my bookings (" +
					(seed?.[0] ?? 0) +
					" matinee, " +
					(seed?.[1] ?? 0) +
					" evening)"
				: "Start with my packed items";
		get("[data-connect-heading]").textContent = app
			? "Authorize " + selected().map(name).join(" and ")
			: "Connect your service";
		const consentRequired = needs.length > 0 && !blocked();
		const relay = hosted() && copies.find(kind, "cloudflare");
		live.hash = kind;
		const address = new URL(live.href);
		if (app && selected().length)
			address.searchParams.set("publish", selected().join(","));
		else if (kind === "gateway" && hosted())
			address.searchParams.set("publish", "gateway");
		else address.searchParams.delete("publish");
		address.searchParams.delete("copies");
		if (app && story.dataset.copyRule === "single")
			address.searchParams.set("copies", "single");
		ai.gateway.handoff(address, kind === "gateway" && hosted());
		boxes.handoff(address.searchParams, kind === "sandbox");
		live.href = address.href;
		const carry = get("[data-carry]");
		carry.hidden = !seed || !blocked();
		function handoff() {
			const hash = new URLSearchParams();
			if (seed && consent("carry").checked) hash.set("start", seed.join(","));
			address.hash = kind + (hash.size ? "?" + hash : "");
			live.href = address.href;
		}
		consent("carry").onchange = handoff;
		handoff();
		if (edge && cloudflareHandoff && missing().includes("cloudflare"))
			get("[data-connect-heading]").textContent =
				"Use the desktop companion for Cloudflare";
		const needsSetup = kind === "sandbox" && blocked();
		if (needsSetup && !slot.contains(connect)) slot.append(connect);
		if (!needsSetup && slot.contains(connect))
			get("[data-prompt]").before(connect);
		connect.hidden = !blocked();
		get("[data-connect-heading]").hidden = needsSetup;
		const setup = root.querySelector("[data-copy-setup]");
		if (setup) setup.textContent = "Copy setup link for desktop";
		root.toggleAttribute("data-offline", blocked());
		root.toggleAttribute("data-deploying", consentRequired && !app);
		get(".guide-action").hidden = (blocked() && !needsSetup) || waiting;
		get("[data-import-tasks]").hidden = !hasList(kind);
		get("[data-take-tasks]").hidden =
			!hasList(kind) || (!storage && !temporaryTasks.length);
		get("[data-consent]").hidden = !consentRequired;
		get("[data-consent-title]").textContent = app
			? "Publish " +
				(needs.length === 2 ? "two public copies" : "a public copy") +
				" without signing in"
			: "Set up a private relay without signing in";
		for (const id of clouds)
			get("[data-terms=" + id + "]").hidden = !needs.includes(id);
		get("[data-ci-help]").hidden = kind !== "ci";
		if (!connected || edge)
			guideElement<HTMLAnchorElement>(root, "[data-workflow]").href =
				base + "hobo-example.yml";
		ai.settings();
		const candidate = kind === "sandbox" ? boxes.update() : "";
		for (const field of story.querySelectorAll<HTMLInputElement>(
			".guide-fields input, .guide-fields select, .guide-fields textarea",
		))
			field.disabled = blocked() && kind !== "gateway";
		copies.show(kind, reset);
		run.hidden = false;
		run.disabled =
			waiting ||
			(blocked() && !needsSetup) ||
			(!needsSetup && needs.some((id) => !consent(id).checked));
		let next: string[];
		if (waiting) {
			get("[data-prompt]").textContent =
				story.dataset.copyRule === "private"
					? "Public copies are blocked. Choose This browser for a private preview."
					: "Choose a destination to continue.";
			return "";
		}
		if (kind === "sandbox" && !candidate) {
			next = [
				"Review rules",
				"No provider fits. Check your rules, budget and provider settings.",
			];
		} else if (needsSetup) {
			next = [
				"Set up providers",
				"Run with your own keys in the desktop companion.",
			];
		} else if (kind === "ci") next = ci.ready();
		else if (consentRequired)
			next = [
				app ? "Publish app" : "Deploy relay",
				app
					? "Approve each destination above. You can claim your copies after publishing."
					: "First deploy HoBo to Cloudflare. Then run the example.",
			];
		else if (app) {
			run.hidden = selected().length > 0;
			next = run.hidden
				? ["", "Open or claim your copies below."]
				: [
						preview.hidden ? "Run app" : "Close app",
						preview.hidden
							? kind === "native"
								? "Linux downloads about 15 MB."
								: kind === "workerd"
									? "First run downloads about 70 MB. Bookings stay on this device."
									: kind === "agent"
										? "The model downloads about 160 MB when you ask."
										: "No account needed. Nothing gets published."
							: "",
					];
		} else if (relay && !relay.verified) {
			run.hidden = true;
			next = ["", "Check the deployment below before running."];
		} else if (kind === "sandbox" && !boxes.hasKeys()) {
			next = ["Add API key", "Select a provider to add its key for one run."];
		} else next = ai.ready(kind, hosted());
		label.textContent = next[0] ?? "";
		return next[1] ?? "";
	}
	function reset() {
		ai.gateway.reset();
		revoke?.();
		revoke = undefined;
		preview.hidden = true;
		preview.querySelector("iframe")?.remove();
		for (const panel of preview.querySelectorAll<HTMLElement>("[data-app]"))
			panel.hidden = true;
		output.replaceChildren();
		for (const item of root.querySelectorAll("[data-routed],[data-traced]")) {
			item.removeAttribute("data-routed");
			item.removeAttribute("data-traced");
		}
		const hint = actions();
		const published = selected().filter(
			(id) => copies.find(kind, id)?.verified,
		);
		published.forEach(highlight);
		if (published.length && isApp(kind) && !missing().length) {
			get(".guide-action").hidden = true;
			status("done", "", "");
		} else status("ready", "", hint);
	}
	async function select(id: string) {
		settingsDialog.close();
		root
			.querySelector<HTMLDialogElement>("[data-settings-panel][open]")
			?.close();
		if (!choices.has(id)) {
			const first =
				root.querySelector<HTMLElement>("[data-pick]")?.dataset.pick;
			if (!first) return;
			id = first;
			if (
				location.hash &&
				location.hash !== "#console" &&
				!document.getElementById(location.hash.slice(1))
			)
				history.replaceState(
					null,
					"",
					location.pathname + location.search + "#" + id,
				);
		}

		if (!isApp(id) && id !== "ci" && id !== "gateway" && id !== "sandbox")
			return;
		if (kind !== id) {
			for (const field of ["carry", "include-state", "include-tasks"])
				consent(field).checked = false;
			consent("task-file").value = "";
		}
		kind = id;
		story = get("[data-story=" + id + "]");
		for (const tool of root.querySelectorAll<HTMLElement>("[data-tools]"))
			tool.hidden = tool.dataset.tools !== id;
		if (isApp(kind)) enforceAppRules(story);
		for (const pick of root.querySelectorAll<HTMLElement>("[data-pick]"))
			if (pick.dataset.pick === id) pick.setAttribute("aria-current", "true");
			else pick.removeAttribute("aria-current");
		for (const section of root.querySelectorAll<HTMLElement>("[data-story]"))
			section.hidden = section !== story;
		clearKeys();
		for (const provider of clouds) consent(provider).checked = false;
		ci.invalidate();

		reset();
		if (id === "ci" && connected && !edge && ci.account()) {
			busy(true);
			try {
				await ci.connect();
				reset();
			} catch (error) {
				failure(error instanceof Error ? error : undefined);
			} finally {
				busy(false);
			}
		}
	}
	async function publish(workload: Workload, providers: Provider[]) {
		const errors: string[] = [];
		const list = hasList(workload) ? await tasks() : undefined;
		for (const provider of providers) {
			if (!consent(provider).checked)
				throw new Error("Accept the provider terms first.");
			try {
				status(
					"checking",
					"1 of 3 · Request temporary access",
					"Authorizing and uploading on " + name(provider) + "…",
				);
				let copy = await copies.publish(
					workload,
					provider,
					list,
					publishState.checked ? seeds.get(kind) : undefined,
				);
				copies.show(kind, reset);
				if (connected && copy.url) {
					status(
						"routing",
						"2 of 3 · Check the deployment",
						"Waiting for " + name(provider) + " to serve your copy…",
					);
					copy = await copies.verify(copy.id);
				}
				if (copy.verified) highlight(provider);
				else
					errors.push(
						name(provider) +
							" hasn’t confirmed the deployment. Check the claim below.",
					);
			} catch (error) {
				errors.push(
					error instanceof Error
						? error.message
						: "Couldn’t deploy on " + name(provider) + ".",
				);
			} finally {
				consent(provider).checked = false;
			}
		}
		if (errors.length) throw new Error(errors.join(" "));
		return isApp(workload)
			? [
					"3 of 3 · Published",
					"Open the site to try it. Claim each copy you want to keep.",
				]
			: ["3 of 3 · Your relay is online", ai.ready(workload, true)[1] ?? ""];
	}
	async function execute() {
		if (kind === "ci") return ci.run();
		if (isApp(kind)) {
			if (selected().length) {
				const providers = missing();
				if (!providers.length) return;
				if (kind === "todo" || kind === "hello")
					return publish(
						kind,
						(await planApp(base, providers, kind)).providers,
					);
				return publish(kind, providers);
			}
			if (!chosen() || !local.has(kind))
				throw new Error("Choose an available destination.");
			const panel = get("[data-app=" + kind + "]");
			story.append(preview);
			panel.hidden = preview.hidden = false;
			publishNext.hidden = story.dataset.copyRule === "private";
			panel.setAttribute("aria-busy", "true");
			if (kind === "todo" || kind === "hello") {
				const app = await planApp(base, [], kind);
				status("routing", "2 of 3 · Start app", "Opening your private copy…");
				const session = await launchApp(
					base,
					panel,
					app,
					storage,
					temporaryTasks,
					(tasks) => {
						temporaryTasks = tasks;
					},
				);
				revoke = session.close;
				panel.setAttribute("aria-busy", "false");
				return [
					"Private preview",
					kind === "hello"
						? "Enter a name to try your greeting."
						: session.durable
							? "Your tasks stay here after you close the app."
							: "Temporary list. Publish a copy before leaving this page.",
				];
			}
			const current = kind;

			revoke = openPreview(panel, base, (data) => seeds.set(current, data));

			return ["Private preview", "Nothing has been published."];
		}
		if (missing().length) return publish(kind, missing());
		const id = hosted() ? copies.find(kind, "cloudflare")?.id : "";
		if (id === undefined)
			throw new Error("Your relay expired. Deploy a new copy.");
		return kind === "gateway"
			? ai.ask(id)
			: ai.calculate(id, boxes.input(), boxes.saved());
	}

	busy(true);
	if (edge || root.hasAttribute("data-companion")) {
		try {
			await copies.load();
			connected = true;
		} catch {}
	}
	busy(false);
	if (connected && !edge) {
		choices.add("ci");
	}
	const checking = get("[data-checking]");
	const layout = get(".guide-layout");
	for (const pick of root.querySelectorAll<HTMLElement>("[data-pick]")) {
		if (!choices.has(pick.dataset.pick ?? "")) pick.remove();
	}
	for (const group of root.querySelectorAll(".catalog-group"))
		if (!group.querySelector("[data-pick]")) group.remove();
	if (!choices.size) {
		layout.hidden = true;
		checking.textContent =
			"No examples can run in this browser. Open this page in an up-to-date browser with WebAssembly enabled.";
		return;
	}

	const params = new URLSearchParams(location.search);
	const copySetup = root.querySelector<HTMLButtonElement>("[data-copy-setup]");
	if (copySetup)
		copySetup.onclick = async () => {
			try {
				await navigator.clipboard.writeText(live.href);
				copySetup.textContent =
					"Copied. Open on your computer after starting HoBo.";
			} catch {
				copySetup.textContent =
					"Copy the link above to use it on your computer.";
			}
		};
	const [requested, details] = location.hash.slice(1).split("?");
	const carried = new URLSearchParams(details).get("start");
	if (
		requested &&
		carried &&
		((requested === "native" && /^[0-7]$/.test(carried)) ||
			(requested === "workerd" && /^[0-8],[0-8]$/.test(carried)))
	) {
		seeds.set(requested, carried.split(",").map(Number));
		history.replaceState(
			null,
			"",
			location.pathname + location.search + "#" + requested,
		);
	}
	for (const section of root.querySelectorAll<HTMLElement>(
		"[data-application]",
	)) {
		const id = section.dataset.story ?? "";
		if (
			id === requested &&
			params.get("copies") === "single" &&
			section.querySelectorAll("[data-target]:not([data-target=browser])")
				.length > 1
		)
			section.dataset.copyRule = "single";
		if (!local.has(id)) {
			section.querySelector("[data-target=browser]")?.remove();
			const intro = guideElement(section, "header p");
			if (id === "workerd")
				intro.textContent =
					"Publish a shared booking desk on Cloudflare. Give each show eight seats and refresh to see bookings from another device.";
			if (id === "native")
				intro.textContent =
					"Pack three items to light the tent. Let Cloudflare draw the scene or share the app as a Netlify site.";

			const map = guideElement<HTMLElement>(section, ".route-map");
			const single = map.dataset.pair === "true";
			map.dataset.single = String(single);
			map.dataset.pair = "true";
			map.querySelectorAll("[data-path]").forEach((p, i) => {
				if (!single && i === 1) p.remove();
				else if (i === 2) p.setAttribute("data-path", "1");
			});
			guideElement(section, ".destination-title span").textContent = single
				? "One cloud available"
				: "Choose one or both clouds";
		}
		for (const provider of clouds) {
			const button = section.querySelector<HTMLElement>(
				"[data-target=" + provider + "]",
			);
			if (
				button &&
				requested === id &&
				params.get("publish")?.split(",").includes(provider)
			)
				press(button, true);
		}
	}

	if (requested === "sandbox") boxes.restore(params);
	if (requested === "gateway") ai.gateway.restore(params);
	if (edge && connected)
		get("[data-story=sandbox] [data-host=local]").textContent = "This site";
	if (!connected || edge) {
		ai.browserOnly();
		ci.browserOnly(base);
	}
	if (
		copies.find("gateway", "cloudflare") ||
		new URLSearchParams(location.search).get("publish") === "gateway"
	) {
		for (const button of root.querySelectorAll<HTMLElement>(
			"[data-story=gateway] [data-host]",
		))
			press(button, button.dataset.host === "cloudflare");
	}
	reset();
	await select(requested || (params.has("github") ? "ci" : "todo"));
	await connections.ready();
	reset();
	checking.hidden = true;
	layout.inert = false;
	layout.setAttribute("aria-busy", "false");
	function openExample(id: string) {
		if (!choices.has(id) || id === kind) return;
		history.pushState(null, "", location.pathname + "#" + id);
		if (isApp(kind) && isApp(id)) {
			const selectedTargets = new Set(
				Array.from(targets())
					.filter(pressed)
					.map((el) => el.dataset.target),
			);
			for (const dest of get(
				"[data-story=" + id + "]",
			).querySelectorAll<HTMLElement>("[data-target]"))
				press(dest, selectedTargets.has(dest.dataset.target));
		}
		void select(id);
		guideElement(story, "h2").focus({ preventScroll: true });
		if (get("#example").getBoundingClientRect().top < 0)
			get(".guide-detail").scrollIntoView({
				block: "start",
				behavior: "instant",
			});
	}
	window.addEventListener("hashchange", () => {
		if (run.getAttribute("aria-busy") === "true") return;
		const id = location.hash.slice(1) || "todo";
		if (
			id !== kind &&
			(choices.has(id) || (id !== "console" && !document.getElementById(id)))
		)
			void select(id);
	});
	routeNodes(root, openExample, (target) => {
		if (target && kind === "ci") return ci.configure(target);
		if (target && kind === "sandbox") return boxes.open(target);
		const config =
			kind === "gateway"
				? ai.routing()
				: kind === "ci"
					? ci.routing()
					: kind === "sandbox"
						? boxes.routing()
						: appRules(story);
		const scope = get("[data-pick=" + kind + "] strong").textContent ?? "";
		settingsDialog.open(scope, config, () => {
			ci.invalidate();
			for (const id of clouds) consent(id).checked = false;
			reset();
		});
	});
	for (const button of root.querySelectorAll<HTMLElement>(
		"button[data-target]:not([data-node]),button[data-host]",
	)) {
		button.addEventListener("click", () => {
			if (isApp(kind) && button.dataset.target !== "browser") {
				press(button, !pressed(button));
				const browser = target("browser");
				if (browser) press(browser, false);
				enforceAppRules(story, button);
			} else {
				for (const item of story.querySelectorAll(
					button.dataset.host ? "[data-host]" : "button[data-target]",
				))
					press(item, item === button);
			}
			if (button.dataset.host) {
				clearKeys();
			}
			for (const id of clouds)
				if (!selected().includes(id)) consent(id).checked = false;
			reset();
		});
	}
	root.addEventListener("input", (event) => {
		if (
			!(event.target instanceof Element) ||
			event.target.closest(
				"[data-connections],[data-config],[data-routing],[data-policy],[data-destination]",
			) ||
			preview.contains(event.target)
		)
			return;
		ci.invalidate();
		if (event.target instanceof HTMLSelectElement) clearKeys();

		reset();
	});
	publishNext.onclick = () => {
		for (const el of targets()) press(el, false);
		reset();
		status(
			"ready",
			"Choose your destination",
			kind === "workerd"
				? "Select Cloudflare to share bookings. You approve before publishing."
				: "Select Cloudflare, Netlify or both. Nothing publishes until you confirm.",
		);
		target("cloudflare")?.focus({ preventScroll: true });
	};
	localCheck.onclick = async () => {
		if (kind !== "sandbox") return;
		reset();
		busy(true);
		get(".guide-action").hidden = false;
		try {
			status(
				"routing",
				"Starting local Linux…",
				"First run downloads about 15 MB. No provider is contacted.",
			);
			const [title, detail] = await runLinux(base, output, (line) =>
				status("routing", "Checking locally", line),
			);
			status("done", title ?? "", detail ?? "");
		} catch (error) {
			failure(error instanceof Error ? error : undefined);
		} finally {
			busy(false);
			actions();
		}
	};
	run.addEventListener("click", async () => {
		if (kind === "sandbox") {
			const candidate = boxes.update();
			if (!candidate)
				return guideElement<HTMLButtonElement>(
					story,
					"[data-node=route]",
				).click();
			if (blocked())
				return dialog.open(
					"setup",
					"Set up sandbox providers",
					"Add API keys on your computer. The link carries only your provider choices, rules and budget.",
					() => true,
				);
			if (!missing().length && !boxes.hasKeys()) return boxes.open(candidate);
		}
		if (!chosen()) return;
		if (kind === "gateway" && !missing().length && ai.priceOnly())
			return ai.gateway.open();
		const closing = !preview.hidden;
		if (kind !== "ci" || ci.state() !== "routing") reset();
		if (closing || run.disabled || run.hidden) return;
		busy(true);
		label.textContent = "Working…";
		status(
			"checking",
			kind === "ci"
				? "Contacting GitHub…"
				: isApp(kind)
					? "1 of 3 · Check destination"
					: "Routing…",
			kind === "gateway"
				? "Checking available models…"
				: kind === "sandbox"
					? "Checking where to run the calculation…"
					: "",
		);
		try {
			const result = await execute();
			clearKeys();
			const hint = actions();
			status(
				kind === "ci" ? ci.state() : "done",
				result?.[0] ?? "",
				result?.[1] ?? hint,
			);
		} catch (error) {
			clearKeys();
			if (isApp(kind) && !revoke) preview.hidden = true;
			actions();
			failure(error instanceof Error ? error : undefined);
		} finally {
			busy(false);
			actions();
		}
	});
}
