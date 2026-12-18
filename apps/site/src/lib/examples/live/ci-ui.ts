import type { JsonObject } from "../../json-inspect.js";
import type { DestinationDialog } from "../destination.js";
import { guideElement } from "../guide-element.js";
import type { RoutingRules } from "../routing-rules.js";
import { githubURL, link, post } from "./client.js";
import { browserGitHub } from "./github/browser.js";
import { route } from "./github/workflow.js";
import { budgeted, dailyLimit } from "./spending.js";

interface Connection {
	projects?: Record<string, Record<string, number>>;
	connected: boolean;
	repositories: string[];
	appUrl?: string;
	installUrl?: string;
	error?: string;
}
interface Review {
	ready: boolean;
	message: string;
	needsWorkflow: boolean;
	workflowUrl: string;
	runner?: string;
	costCents?: number;
	approval?: string;
}
interface Run {
	runner: string;
	status: string;
	url: string;
	label: string;
	conclusion?: string;
}

export function githubGuide(
	root: HTMLElement,
	output: HTMLElement,
	highlight: (id: string) => void,
	dialog: DestinationDialog,
	changed: () => void,
) {
	let browser: ReturnType<typeof browserGitHub> | undefined;
	const panel = guideElement<HTMLElement>(root, "[data-story=ci]");
	const el = (query: string) => guideElement<HTMLElement>(panel, query);
	const limitButtons =
		panel.querySelectorAll<HTMLButtonElement>("[data-limit]");
	const cancel = guideElement<HTMLButtonElement>(root, "[data-cancel]");
	const repository = {
		ownerType: "organization",
		visibility: "public",
	} as const;
	const budget = guideElement<HTMLInputElement>(panel, "[name=ci-cost]");
	let preferred: "github" | "blacksmith" = "blacksmith";
	let cheapest = false;
	let installed = false;
	let org = "";
	const register = el("[data-register-for]");
	register.onclick = () => configure("github");
	function configure(id: string) {
		const blacksmith = id === "blacksmith";
		const name = blacksmith ? "Blacksmith" : "GitHub";
		const priority = guideElement<HTMLInputElement>(root, "[name=priority]");
		const confirm = guideElement<HTMLInputElement>(root, "[name=blacksmith]");
		const { get } = dialog;
		priority.checked = preferred === id;
		get("[data-priority]").textContent =
			"Prefer " + name + " when both runners fit";
		get("[data-install-confirm]").hidden = !blacksmith || !account?.connected;
		get("[data-registration]").hidden = !!account?.appUrl;
		get("[data-blacksmith-link]").hidden = !blacksmith;
		organization.value = org;
		confirm.checked = installed;
		dialog.open(
			"runner",
			name + " runner",
			(blacksmith
				? "Run on a four-core Linux runner. Blacksmith must be installed on your GitHub organization."
				: "Use GitHub’s Ubuntu runner. Standard public tests are free. Private runs use your plan’s minutes.") +
				(cheapest
					? " Your lowest-price policy overrides this preference."
					: ""),
			() => {
				const runner = blacksmith ? "blacksmith" : "github";
				const alternate = blacksmith ? "github" : "blacksmith";
				preferred = priority.checked ? runner : alternate;
				installed = confirm.checked;
				org = organization.value.trim();
				invalidate();
				changed();
				return true;
			},
		);
	}
	function routing(): RoutingRules {
		return {
			current: cheapest ? "price" : "preferred",
			rules: [
				{
					id: "preferred",
					title: "Prefer my selection",
					detail:
						"Use the other runner if your first choice is unavailable or over budget.",
				},
				{
					id: "price",
					title: "Lowest price",
					detail:
						"Use the cheapest eligible runner, even if your first choice fits.",
				},
			],
			budget: {
				unit: "test",
				cents: budget.valueAsNumber,
				amounts: [0, 2, 5],
				whole: true,
				note: "Estimate for two minutes. Actual charges may vary.",
			},
			preview(rule, cents) {
				if (account?.connected)
					return [
						"Check your repository next",
						"HoBo verifies the price for your repository before you start a job.",
					];
				const { choice, message } = route(
					repository,
					true,
					cents,
					Date.now(),
					rule === "price" ? "price" : preferred,
				);
				if (!choice) return ["No runner fits", message];
				return [
					(choice.runner === "github" ? "GitHub" : "Blacksmith") +
						" · " +
						choice.costCents +
						"¢ estimated",
					rule !== "price" && choice.runner !== preferred
						? "Blacksmith is over budget. GitHub fits this public test."
						: "Estimate for a public repository. No job will start.",
				];
			},
			save(rule, cents) {
				cheapest = rule === "price";
				budget.valueAsNumber = cents;
			},
		};
	}

	function estimate() {
		const quoting = !account?.connected;
		el("[data-ci-estimate]").hidden = !quoting;
		el("[data-decision]").hidden = !quoting;
		const now = Date.now();
		const limit = dailyLimit(budget.valueAsNumber, true);
		const { choice, message } = route(
			repository,
			true,
			limit,
			now,
			cheapest ? "price" : preferred,
		);
		el("[data-ci-note]").textContent =
			"Public project · 2 min · " +
			(cheapest
				? "Lowest price"
				: preferred === "blacksmith"
					? "Blacksmith first"
					: "GitHub first") +
			" · " +
			limit +
			"¢ limit";
		register.textContent = org
			? "Organization · " + org + " · Edit"
			: "Personal account · Use an organization";
		el("[data-runner-note]").textContent = installed
			? "Blacksmith enabled for organization repositories."
			: "Select Blacksmith to confirm it’s installed for your organization.";
		for (const button of limitButtons)
			button.setAttribute(
				"aria-pressed",
				String(budget.valueAsNumber === Number(button.dataset.limit)),
			);
		for (const [index, id] of ["github", "blacksmith"].entries()) {
			const destination = el("[data-target=" + id + "]");
			const price = route(repository, id === "blacksmith", 100, now).choice;
			const picked = quoting && choice?.runner === id;
			destination.toggleAttribute("data-quoted", picked);
			el("[data-path='" + index + "']").toggleAttribute("data-quoted", picked);
			guideElement(destination, "small").textContent = !quoting
				? index
					? "If installed"
					: "Hosted runner"
				: price?.runner === id
					? price.costCents + "¢ estimated"
					: "No current price";
		}
		el("[data-winner]").textContent = choice
			? (choice.runner === "blacksmith" ? "Blacksmith" : "GitHub") +
				" · " +
				choice.costCents +
				"¢ estimated"
			: "No route available";
		el("[data-reason]").textContent = !choice
			? message
			: cheapest
				? "Lowest price for this public test. No job has started."
				: choice.runner !== preferred
					? "Blacksmith is over budget. GitHub runs this public test for free."
					: "Your preferred runner fits. No job has started.";
	}
	for (const button of limitButtons)
		button.onclick = () => {
			budget.valueAsNumber = Number(button.dataset.limit);
			budget.dispatchEvent(new Event("input", { bubbles: true }));
		};
	function call<T>(action: string, body: JsonObject = {}) {
		return browser
			? browser.request<T>(action, body)
			: post<T>("github/" + action, body);
	}
	let account: Connection | undefined;
	let approval: string | undefined;
	let reviewedCost: number | undefined;
	let running = false;
	let state = "ready";
	const repo = guideElement<HTMLSelectElement>(root, "[name=repo]");
	const organization = guideElement<HTMLInputElement>(
		root,
		"[name=organization]",
	);
	const install = guideElement<HTMLAnchorElement>(root, "[data-install-link]");
	const app = guideElement<HTMLAnchorElement>(root, "[data-app-link]");
	function invalidate() {
		approval = undefined;
		running = false;
		state = "ready";
	}
	async function connect(disconnect = false, selected = repo.value) {
		invalidate();
		account = await call<Connection>(disconnect ? "disconnect" : "status");
		if (disconnect) {
			browser?.clear();
			installed = false;
			org = "";
			budget.valueAsNumber = 0;
			preferred = "blacksmith";
			cheapest = false;
		}
		guideElement<HTMLElement>(root, "[data-register]").hidden = Boolean(
			account.appUrl,
		);
		guideElement<HTMLElement>(root, "[data-account]").hidden = !account.appUrl;
		guideElement<HTMLElement>(root, "[data-repos]").hidden = !account.connected;
		guideElement<HTMLElement>(root, "[data-install]").hidden =
			!account.installUrl;
		if (account.appUrl) app.href = githubURL(account.appUrl);
		if (account.installUrl) {
			if (browser) {
				install.removeAttribute("href");
				install.textContent = "Choose Finish setup to install your App.";
			} else install.href = githubURL(account.installUrl);
		}
		repo.replaceChildren(
			...account.repositories.map((name) => new Option(name, name)),
		);
		if (account.repositories.includes(selected)) repo.value = selected;
		root.dispatchEvent(new Event("githubchange"));
	}
	function ready() {
		estimate();
		if (account?.connected && !account.repositories.length)
			return [
				"Refresh access",
				"Give this App access to a test repository, then refresh.",
			];
		if (running) return ["Refresh status", "Check progress on GitHub Actions."];
		if (approval)
			return ["Run test", "This will start one GitHub Actions run."];
		if (account?.connected)
			return [
				"Check route",
				"HoBo reads the workflow and checks the two-minute price.",
			];
		if (account?.appUrl)
			return [
				browser ? "Finish setup" : "Refresh access",
				account.error || "Install the App on GitHub, then return here.",
			];
		return [
			"Connect GitHub",
			account?.error ||
				"Create a private GitHub App for one test repository. You review the route before any job starts.",
		];
	}

	async function run(example = "ci", stop = cancel) {
		if (!account?.connected || !account.repositories.length) {
			if (browser && !account?.connected) {
				guideElement(root, "[data-message]").textContent =
					"Complete the GitHub steps in the other tab. Keep this page open.";
				try {
					await browser.authorize(org, stop, account?.installUrl);
				} finally {
					await connect();
				}
				if (account?.error) throw Error(account.error);
				return;
			}
			if (account?.appUrl) {
				await connect();
				return;
			}
			const data = await post<{ url: string; manifest: string }>(
				"github/register",
				{ organization: org, example },
			);
			const form = document.createElement("form");
			form.action = githubURL(data.url);
			form.method = "POST";
			const manifest = document.createElement("input");
			manifest.type = "hidden";
			manifest.name = "manifest";
			manifest.value = data.manifest;
			form.append(manifest);
			document.body.append(form);
			form.submit();
			form.remove();
			return;
		}
		if (!approval && !running) {
			const review = await call<Review>("check", {
				repo: repo.value,
				blacksmith: installed,
				priority: cheapest ? "price" : preferred,
				cents: dailyLimit(budget.valueAsNumber, true),
			});
			if (review.needsWorkflow)
				output.append(
					link(
						"Review and save the test on GitHub",
						githubURL(review.workflowUrl),
					),
				);
			if (review.ready && review.runner && review.approval) {
				approval = review.approval;
				reviewedCost = review.costCents;
				highlight(review.runner);
				return [
					(review.runner === "blacksmith" ? "Blacksmith" : "GitHub") +
						" · " +
						review.costCents +
						"¢ estimated",
					review.message,
				];
			}
			state = "ready";
			return ["Test not started", review.message];
		}
		const nonce = approval;
		approval = undefined;
		const run = running
			? await call<Run>("result")
			: await budgeted(
					reviewedCost ?? budget.valueAsNumber,
					() => call<Run>("run", { approval: nonce ?? "" }),
					() => reviewedCost,
				);
		running = run.status !== "completed";
		state = running
			? "routing"
			: run.conclusion === "success"
				? "done"
				: "error";
		output.replaceChildren(link("Open run on GitHub", githubURL(run.url)));
		highlight(run.runner);
		const runner = run.runner === "blacksmith" ? "Blacksmith" : "GitHub";
		if (running) {
			const status = run.status === "in_progress" ? "in progress" : run.status;
			return [
				"GitHub Actions · " + status,
				"Sent to " + runner + ". Waiting for the checkout result.",
			];
		}
		return run.conclusion === "success"
			? [
					"Test passed on " + runner,
					"The 10% discount reduced the $10 order to $9.",
				]
			: [
					"GitHub Actions · " + (run.conclusion || run.status),
					"Open the " + runner + " run to see what happened.",
				];
	}
	return {
		account: () => account,
		project: repo,
		organization: () => org,
		async authorize(example: string, name: string, stop: HTMLButtonElement) {
			if (account?.connected) return connect();
			if (account?.installUrl && !browser) {
				location.assign(githubURL(account.installUrl));
				return;
			}
			org = name.trim();
			return run(example, stop);
		},
		configure,
		routing,
		invalidate,
		connect,
		ready,
		run,
		state: () => state,
		browserOnly: (base: string) => {
			browser = browserGitHub(base);
		},
	};
}
