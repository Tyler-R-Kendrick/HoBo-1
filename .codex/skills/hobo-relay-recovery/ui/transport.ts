export type FieldInfo = { name: string; title: string; hint: string };
export type Prompt = {
	id: string;
	params: { fields: FieldInfo[]; review: boolean };
};
export type Channel = {
	fingerprint: string;
	paired: boolean;
	deadline: number;
	code?: string;
};
export const surface =
	document.getElementById("root")?.dataset.channel ?? "external";
export async function post<T>(path: string, input: object = {}): Promise<T> {
	const response = await fetch(path, {
		method: "POST",
		redirect: "error",
		cache: "no-store",
		headers: { "Content-Type": "application/json", "X-Relay-Request": surface },
		body: JSON.stringify(input),
		signal: AbortSignal.timeout(path === "/github" ? 90000 : 10000),
	});
	if (!response.ok) throw new Error(String(response.status));
	return response.json();
}
const decode = (text: string) =>
	Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
const encode = (value: ArrayBuffer) =>
	btoa(String.fromCharCode(...new Uint8Array(value)));
const slot = "relay.resume";
let memory: string | undefined;
export function forget() {
	memory = undefined;
	try {
		sessionStorage.removeItem(slot);
	} catch {}
}
export function resume(channel: Channel) {
	try {
		const saved = JSON.parse(memory ?? sessionStorage.getItem(slot) ?? "null");
		if (
			saved?.fingerprint === channel.fingerprint &&
			Date.now() < channel.deadline &&
			channel.paired
		)
			return saved.ticket as string;
	} catch {}
	return undefined;
}
export async function pair(
	channel: Channel,
	revision: string,
	challenge: { code: string } | { resume: string },
) {
	const fingerprint = channel.fingerprint;
	const params = { name: "ECDH", namedCurve: "P-256" },
		sub = crypto.subtle;
	const server = await sub.importKey(
		"raw",
		decode(fingerprint.replaceAll("-", "+").replaceAll("_", "/")),
		params,
		false,
		[],
	);
	const client = await sub.generateKey(params, false, ["deriveKey"]);
	const key = await sub.deriveKey(
		{ name: "ECDH", public: server },
		client.privateKey,
		{ name: "AES-GCM", length: 256 },
		false,
		["encrypt", "decrypt"],
	);
	const pub = encode(await sub.exportKey("raw", client.publicKey));
	let seq = 0;
	async function exchange(payload: object) {
		const index = seq++;
		const iv = (dir: number) => {
			const bytes = new Uint8Array(12);
			new DataView(bytes.buffer).setUint32(8, index * 2 + dir);
			return { name: "AES-GCM", iv: bytes };
		};
		const bytes = new TextEncoder().encode(JSON.stringify(payload));
		if (bytes.byteLength > 49000) throw new Error("size");
		const packet = {
			seq: index,
			key: pub,
			body: encode(await sub.encrypt(iv(0), key, bytes)),
		};
		const send = (p: object) => post<{ reply: string }>("/exchange", p);
		const response = await send(packet).catch((error) => {
			if (index !== 0 || error.message === "410") throw error;
			return send({ recover: packet });
		});
		const plain = await sub.decrypt(iv(1), key, decode(response.reply));
		const result: { scope: string; resume?: string; prompt?: Prompt } =
			JSON.parse(new TextDecoder().decode(plain));
		if (result.scope !== revision) throw new Error("scope");
		if (result.resume) {
			memory = JSON.stringify({ fingerprint, ticket: result.resume });
			try {
				sessionStorage.setItem(slot, memory);
			} catch {}
		}
		return result.prompt;
	}
	await exchange(challenge);
	const prompt = await exchange({});
	if (!prompt) throw new Error("expired");
	return {
		fingerprint,
		prompt,
		answer: (content: Record<string, string | boolean> | null) =>
			exchange({
				answer: {
					id: prompt.id,
					action: content ? "accept" : "decline",
					content: content ?? {},
				},
			}),
	};
}
export type Connection = Awaited<ReturnType<typeof pair>>;
