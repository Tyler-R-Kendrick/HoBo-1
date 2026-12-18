const source =
	"https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js";
const model = "HuggingFaceTB/SmolLM2-135M-Instruct";
const revision = "12fd25f77366fa6b3b4b768ec3050bf629380bac";
type Message = { role: "user" | "assistant"; content: string };
type Predictor = (
	messages: Message[],
	options: { max_new_tokens: number; do_sample: boolean },
) => Promise<{ generated_text: Message[] }[]>;
type Tokens = {
	input_ids: { data: BigInt64Array };
	attention_mask: { data: BigInt64Array };
};
interface Ranker {
	tokenizer: {
		(text: string): Tokens;
		apply_chat_template(
			messages: Message[],
			options: { tokenize: false; add_generation_prompt: true },
		): string;
		encode(text: string, options: { add_special_tokens: false }): number[];
	};
	model(
		input: Tokens,
	): Promise<{ logits: { data: Float32Array; dims: number[] } }>;
}
async function rank(predict: Ranker, messages: Message[], items: string[]) {
	const tokens = predict.tokenizer;
	const prompt =
		tokens.apply_chat_template(messages, {
			tokenize: false,
			add_generation_prompt: true,
		}) + "You should bring a";
	const result = await predict.model(tokens(prompt));
	const width = result.logits.dims.at(-1);
	if (!width) throw Error("Missing model scores.");
	const logits = result.logits.data.slice(-width);
	let highest = -Infinity,
		answer = "";
	for (const item of items) {
		const ids = tokens.encode(" " + item, { add_special_tokens: false });
		if (ids.length !== 1) continue;
		const id = ids[0];
		if (id === undefined) continue;
		const score = logits[id];
		if (score === undefined) continue;
		if (score > highest) {
			highest = score;
			answer = item;
		}
	}
	if (!answer) throw new Error("No matching item.");
	self.postMessage({
		answer: answer.charAt(0).toUpperCase() + answer.slice(1),
	});
}
async function generate(messages: Message[], items?: string[]) {
	const { pipeline, env } = await import(/* @vite-ignore */ source);
	env.allowLocalModels = false;
	env.backends.onnx.wasm.numThreads = 1;
	const predict: Predictor & Ranker = await pipeline("text-generation", model, {
		revision,
		device: "wasm",
		dtype: "int8",
		progress_callback: (event: { file: string; progress: number }) => {
			if (event.file?.endsWith(".onnx") && event.progress)
				self.postMessage({ progress: Math.floor(event.progress) });
		},
	});
	self.postMessage({ progress: 100 });
	if (items) return rank(predict, messages, items);
	const result = await predict(messages, {
		max_new_tokens: 60,
		do_sample: false,
	});
	const last = result[0]?.generated_text.at(-1);
	if (last?.role !== "assistant" || !last.content.trim())
		throw new Error("Empty model response.");
	self.postMessage({ answer: last.content.trim() });
}
self.onmessage = ({ data }) =>
	void generate(data.messages, data.items).catch((error) => {
		console.warn("Local model unavailable", error.message);
		self.postMessage({ error: true });
	});
