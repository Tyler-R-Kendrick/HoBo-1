import type { JsonObject } from "../../../json-inspect.js";
import { guideElement } from "../../guide-element.js";
import type { githubGuide } from "../ci-ui.js";
import { githubURL, post } from "../client.js";
import { service } from "./providers.js";

type Access = {
	enabled: string[];
	targets: string[];
};
export function connectionPanel(
	root: HTMLElement,
	ci: ReturnType<typeof githubGuide>,
	desktop: boolean,
	example: () => string,
	refresh: (defaults?: string[]) => void,
) {
	const open = guideElement<HTMLButtonElement>(root, "[data-open-connections]");
	const panel = guideElement<HTMLDialogElement>(root, "[data-connections]");
	const get = (s: string) => guideElement<HTMLElement>(panel, s);
	const field = (s: string) => guideElement<HTMLInputElement>(panel, s);
	const repository = guideElement<HTMLSelectElement>(
		panel,
		"[data-project-name]",
	);
	const signIn = guideElement<HTMLFormElement>(panel, "[data-signin]");
	const organization = field("[data-org]");
	const button = guideElement<HTMLButtonElement>(panel, "[data-link-github]");
	const stop = guideElement<HTMLButtonElement>(panel, "[data-stop-github]");
	const manage = guideElement<HTMLAnchorElement>(panel, "[data-manage]");
	const link = guideElement<HTMLAnchorElement>(panel, "[data-desktop-link]");
	const launch = new URL(link.href);
	const stores = Array.from(
		panel.querySelectorAll<HTMLDetailsElement>("[data-service]"),
	);
	const checkboxes = Array.from(
		panel.querySelectorAll<HTMLInputElement>("[data-default]"),
	);
	const choices = new Map<string, string[]>();
	let unlocked = false;
	let busy = false;
	let targets: string[] = [];
	let enabled: string[] = [];
	const request = <T>(path: string, body: JsonObject = {}) =>
		post<T>("connection/" + path, body);
	function say(text = "") {
		const box = get("[data-feedback]");
		box.toggleAttribute("data-notice", !!text);
		box.textContent =
			text || "One repository for all examples. You approve each run.";
	}
	function render() {
		const account = ci.account();
		const repo = ci.project.value;
		const active = !!account?.connected;
		open.toggleAttribute("data-linked", active);
		guideElement(open, "span").textContent = active
			? repo || "GitHub connected"
			: "GitHub & keys";
		open.title = active
			? "Manage connections for " + repo
			: "Connect GitHub and manage provider access";
		get("[data-start]").hidden = active;
		get("[data-project]").hidden = !active;
		const scope = account?.projects?.[repo];
		get("[data-job]").hidden = !scope;
		get("[data-job-scope]").textContent = scope ? JSON.stringify(scope) : "";
		get("[data-refresh-access]").hidden = !!repo;

		get("[data-services]").hidden = !repo || !unlocked;
		get("[data-cloud-prefs]").hidden = !repo;
		get(".connection-guest").hidden = active;
		get("[data-org-settings]").hidden = !!account?.appUrl;
		get("[data-resume]").hidden = desktop;
		get("[data-vault]").hidden = !desktop;
		get("[data-unlock]").hidden = unlocked;
		get("[data-lock]").hidden = !unlocked || active;
		get("[data-duration]").textContent = unlocked
			? "Your private GitHub App will be saved in your store."
			: desktop
				? "Unlock your store below to remember this connection."
				: "Access lasts for this tab. The App stays installed on GitHub.";
		get("[data-store-hint]").textContent = unlocked
			? "Infisical unlocked. Disconnect to lock this session."
			: active
				? "Unlock an empty Infisical folder to remember this GitHub App."
				: "Restore a saved GitHub App or remember a new one. Use an Infisical folder only you can read.";
		get("[data-project-info]").textContent = repo
			? "This selection follows you across all examples. You approve each run."
			: "Give this App access to a repository on GitHub, then refresh.";
		repository.replaceChildren(
			...(account?.repositories ?? []).map((name) => new Option(name, name)),
		);
		repository.value = repo;
		if (account?.appUrl) manage.href = githubURL(account.appUrl);
		button.textContent = account?.installUrl
			? "Finish GitHub setup"
			: "Connect GitHub";
		for (const check of checkboxes)
			check.checked = targets.includes(check.dataset.default ?? "");
		for (const detail of stores) {
			const on = enabled.includes(detail.dataset.service ?? "");
			guideElement(detail, "summary span").textContent = on
				? "Saved"
				: "Connect";
			guideElement<HTMLElement>(detail, "[data-disable]").hidden = !on;
			detail.toggleAttribute("data-saved", on);
		}
		root.dataset.remembered = enabled.join(",");
		root.dataset.project = repo;
	}
	function wipe() {
		enabled = [];
		targets = [];

		for (const el of stores) {
			el.open = false;
			guideElement<HTMLInputElement>(el, "input").value = "";
		}
	}
	async function select() {
		wipe();
		const repo = ci.project.value;
		render();
		if (repo && unlocked) {
			const info = await request<Access>("select", { repo });
			targets = info.targets;

			enabled = info.enabled;
		} else targets = choices.get(repo) ?? [];
		render();
	}
	async function perform(task: () => Promise<void>) {
		if (busy) return;
		busy = true;
		say();
		panel.setAttribute("aria-busy", "true");
		for (const item of panel.querySelectorAll<
			HTMLButtonElement | HTMLInputElement | HTMLSelectElement
		>("button:not([data-stop-github]),input,select"))
			item.disabled = true;
		try {
			await task();
		} catch (e) {
			say(e instanceof Error ? e.message : "Couldn’t complete setup.");
		} finally {
			busy = false;
			render();
			panel.setAttribute("aria-busy", "false");
			for (const item of panel.querySelectorAll<
				HTMLButtonElement | HTMLInputElement | HTMLSelectElement
			>("button,input,select"))
				item.disabled = false;
		}
	}
	function openPanel() {
		launch.hash = example();
		launch.searchParams.set("connections", "1");
		link.href = launch.href;
		organization.value = ci.organization();
		say();
		render();
		panel.showModal();
		get(".connection-body").scrollTop = 0;
	}
	open.onclick = openPanel;
	get("[data-exit]").onclick = () => panel.close();
	panel.oncancel = (e) => {
		if (busy) e.preventDefault();
	};
	panel.onclose = () => {
		for (const input of panel.querySelectorAll<HTMLInputElement>(
			'input[type="password"]',
		))
			input.value = "";
	};
	get("[data-refresh-access]").onclick = () =>
		perform(async () => {
			await ci.connect();
			await select();
			refresh(targets);
		});
	button.onclick = () =>
		perform(async () => {
			say("Complete setup on GitHub. Keep this page open.");
			await ci.authorize(example(), organization.value, stop);
			await select();
			if (targets.length) refresh(targets);
			else refresh();
			say(
				ci.account()?.connected
					? "Connected. Your current example is still selected."
					: ci.account()?.error,
			);
		});
	async function disconnect() {
		await ci.connect(true);
		unlocked = false;
		choices.clear();
		wipe();
		render();
		signIn.reset();
		refresh([]);
		say(
			"Disconnected. Your GitHub installation and saved entries are unchanged.",
		);
	}
	for (const el of [
		get("[data-lock]"),
		get("[data-sign-out]"),
		guideElement<HTMLElement>(root, "[data-disconnect]"),
	])
		el.onclick = () => perform(disconnect);
	function switchRepo() {
		void perform(async () => {
			ci.invalidate();
			try {
				await select();
			} finally {
				render();
				refresh(targets);
			}
		});
	}
	repository.onchange = () => {
		ci.project.value = repository.value;
		switchRepo();
	};
	ci.project.addEventListener("change", switchRepo);
	root.addEventListener("githubchange", () => {
		if (root.dataset.project !== ci.project.value) {
			wipe();
			if (!busy && unlocked && ci.project.value) switchRepo();
		}
		render();
	});
	signIn.onsubmit = (e) => {
		e.preventDefault();
		const input: Record<string, string> = {};
		for (const [key, val] of new FormData(signIn))
			if (val instanceof File) continue;
			else input[key] = val;
		signIn.reset();
		void perform(async () => {
			const info = await request<{ restored: boolean }>("unlock", input);
			unlocked = true;
			await ci.connect();
			await select();
			refresh(targets);
			say(info.restored ? "Restored your GitHub App." : "Store unlocked.");
		});
	};
	get("[data-save-targets]").onclick = () =>
		perform(async () => {
			const values = checkboxes
				.filter((c) => c.checked)
				.map((c) => c.dataset.default ?? "");
			if (unlocked) await request("targets", { targets: values });
			choices.set(ci.project.value, values);
			targets = values;
			refresh(values);
			say(
				unlocked
					? "Saved to this repository’s profile."
					: "Applied for this session. No app was published.",
			);
		});
	for (const detail of stores) {
		const id = detail.dataset.service ?? "";
		const name = service(id)?.name;
		const input = guideElement<HTMLInputElement>(detail, "input");
		const update = async (value?: string) => {
			input.value = "";
			const data = await request<Access>(
				value ? "save" : "disable",
				value ? { provider: id, value } : { provider: id },
			);
			enabled = data.enabled;
			render();
			refresh();
			detail.open = false;
			say(
				name +
					(value
						? " saved for this repository."
						: " disabled for this repository."),
			);
		};
		guideElement<HTMLFormElement>(detail, "form").onsubmit = (e) => {
			e.preventDefault();
			void perform(() => update(input.value.trim()));
		};
		guideElement<HTMLButtonElement>(detail, "[data-disable]").onclick = () =>
			perform(() => update());
	}
	return {
		ready: async () => {
			const params = new URLSearchParams(location.search);
			if (desktop) {
				await perform(async () => {
					const status = await request<{ unlocked: boolean; repo: string }>(
						"status",
					);
					unlocked = status.unlocked;
					await ci.connect(false, status.repo);
					await select();
					if (targets.length && !params.has("publish")) refresh(targets);
				});
			} else if (root.hasAttribute("data-companion"))
				await perform(() => ci.connect());
			else render();
			open.disabled = false;
			if (
				params.has("connections") ||
				(params.has("github") &&
					(example() !== "ci" || params.get("github") === "error"))
			)
				openPanel();
			if (params.has("github") && ci.account()?.error) say(ci.account()?.error);
		},
	};
}
