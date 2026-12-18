import { infer } from "../browser/model.js";
import { guideElement } from "../guide-element.js";
import type { RoutingRules } from "../routing-rules.js";
import { post } from "./client.js";
import { savedAccess } from "./connection/providers.js";
import { gatewayControls } from "./gateway/controls.js";
import { SANDBOX_PROVIDERS } from "./sandbox/providers.js";
import { budgeted } from "./spending.js";

interface Answer {
	model: string;
	reason: string;
	answer: string;
	costCents: number;
}
interface Calculation {
	provider: string;
	output: string;
	id: string;
	cleanup?: "deleted" | "requested" | "unconfirmed";
	estimatedCents?: number;
}
export function aiGuide(
	root: HTMLElement,
	output: HTMLElement,
	highlight: (id: string) => void,
) {
	const base = root.dataset.base ?? "";
	if (!base) throw new Error("Missing examples URL.");
	const gateway = gatewayControls(root, output, base);
	const models = guideElement<HTMLSelectElement>(root, "[name=models]");
	let preference: "economy" | "quality" = "economy";
	const paid = () => models.value === "cloud";
	let direct = false;
	function browserOnly() {
		direct = true;

		models.querySelector("[value=local]")?.remove();
		guideElement(
			root,
			"[data-story=gateway] [data-host=local] [data-name]",
		).textContent = "This browser";
	}
	const priceOnly = () => paid() && !gateway.connected();
	function settings() {
		const hosted = root.querySelector(
			"[data-story=gateway] [data-host=cloudflare][aria-pressed=true]",
		);
		const option = guideElement<HTMLOptionElement>(models, "[value=device]");
		option.disabled = option.hidden =
			!!hosted || option.hasAttribute("data-unavailable");
		if (hosted && models.value === "device") models.value = "cloud";
		const device = models.value === "device";
		const intro = guideElement(root, "[data-local-intro]");
		intro.hidden = paid();
		intro.textContent = device
			? "Ask SmolLM2 a question on this device. Your question stays in this browser."
			: "Ask an installed Ollama model. Use HoBo to favor lower memory use or a larger model.";
		guideElement<HTMLElement>(root, "[data-local-model]").hidden = paid();
		guideElement(root, "[data-local-service]").textContent = device
			? "SmolLM2"
			: "Ollama";
		guideElement(root, "[data-local-rule]").textContent = device
			? "On this device"
			: preference === "quality"
				? "Largest installed"
				: "Smallest installed";
		for (const element of root.querySelectorAll<HTMLElement>("[data-paid]"))
			element.hidden = !paid();
		if (
			paid() &&
			!guideElement<HTMLElement>(root, "[data-story=gateway]").hidden
		)
			gateway.update();
	}
	function routing(): RoutingRules {
		if (paid()) return gateway.routing();
		if (models.value === "device")
			return {
				current: "private",
				rules: [
					{
						id: "private",
						title: "Keep questions private",
						detail: "Only use the free model in this browser.",
					},
				],
				preview: () => ["SmolLM2 · 0¢", "Your question stays on this device."],
				save() {},
			};
		return {
			current: preference,
			rules: [
				{
					id: "economy",
					title: "Use less memory",
					detail: "Prefer the smallest installed Ollama model.",
				},
				{
					id: "quality",
					title: "Prefer larger models",
					detail: "Use the largest installed model even if it takes longer.",
				},
			],
			preview: (rule) => [
				rule === "economy" ? "Smallest local model" : "Largest local model",
				"Only installed models are eligible. Your question stays on this device.",
			],
			save(rule) {
				preference = rule === "quality" ? "quality" : "economy";
			},
		};
	}
	function ready(kind: string, cloud: boolean) {
		const sharing = root.hasAttribute("data-edge")
			? cloud
				? "This site and your Cloudflare relay pass keys to providers for this run only."
				: "This site passes keys to providers for this run only."
			: cloud
				? "Keys pass through your Cloudflare relay for this run only."
				: "The companion uses your keys for this run only.";
		if (kind === "gateway" && models.value === "device")
			return [
				"Run model",
				"First run downloads about 160 MB. No fee. Your question stays on this device.",
			];
		if (kind === "gateway" && priceOnly())
			return [
				"Add API key",
				"Choose a model and add its API key. Nothing is sent yet.",
			];
		if (kind === "gateway" && direct && !cloud)
			return [
				"Ask model",
				"Only connected providers can answer. Each gets its own key.",
			];
		if (kind === "gateway")
			return [
				"Ask model",
				paid()
					? sharing
					: cloud
						? "Cloudflare chooses by model size. Your question stays on this device."
						: "Uses an installed Ollama model. Your question stays on this device.",
			];
		return [
			"Run calculation",
			sharing + " HoBo requests deletion after the run.",
		];
	}
	async function ask(id: string) {
		if (paid()) return gateway.ask(id, direct && !id);
		const question = {
			prompt: guideElement<HTMLTextAreaElement>(root, "[name=prompt]").value,
			preference,
		};
		if (models.value === "device") {
			const cancel = guideElement<HTMLButtonElement>(root, "[data-cancel]");
			const stop = new AbortController();
			cancel.hidden = false;
			cancel.onclick = () => stop.abort();
			let answer: string;
			try {
				answer = await infer(
					base,
					[{ role: "user", content: question.prompt }],
					(line) => {
						guideElement(root, "[data-message]").textContent = line;
					},
					stop.signal,
				);
			} finally {
				cancel.hidden = true;
				cancel.onclick = null;
			}
			output.textContent = answer;
			return [
				"SmolLM2 · CPU · 0¢",
				"Generated on this device. Small models can make mistakes.",
			];
		}
		const result = await post<Answer>("local-model", { id, ...question });

		output.textContent = result.answer;
		return [result.model + " · 0¢", result.reason];
	}
	async function calculate(
		id: string,
		input: Record<string, string | number>,
		saved: string[],
	) {
		const result = await budgeted(
			Number(input.cents),
			() =>
				post<Calculation>("run", {
					id,
					kind: "sandbox",
					...savedAccess(root, saved),
					input,
				}),
			(result) => result.estimatedCents,
		);
		const name = SANDBOX_PROVIDERS.find((p) => p.id === result.provider)?.label;
		if (!name) throw Error("Unrecognized sandbox provider.");
		highlight(result.provider);
		output.textContent = result.output;
		const cleanup =
			result.cleanup === "deleted"
				? "Sandbox deleted."
				: "Deletion " +
					(result.cleanup === "requested" ? "requested" : "unconfirmed") +
					". Check " +
					name +
					" to avoid further charges.";
		return [
			name + " · " + result.estimatedCents + "¢ estimated",
			result.id + " · " + cleanup,
		];
	}
	return {
		routing,
		ready,
		settings,
		ask,
		calculate,
		browserOnly,
		gateway,
		priceOnly,
	};
}
