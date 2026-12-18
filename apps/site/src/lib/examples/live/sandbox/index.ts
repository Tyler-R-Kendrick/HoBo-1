import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	jsonStringField,
	parseJsonTree,
} from "../../../json-inspect.js";
import {
	SANDBOX_PROVIDERS,
	type SandboxId,
	type SandboxKind,
} from "./providers.js";
import { chooseSandbox } from "./route.js";

export type SandboxInput = {
	kind: SandboxKind;
	keys: Readonly<Record<string, string>>;
	budgetCents?: number;
};

type Cleanup = "deleted" | "requested" | "unconfirmed";

export type SandboxResult = {
	provider: SandboxId;
	kind: Exclude<SandboxKind, "any">;
	id: string;
	output: string;
	cleanup: Cleanup;
	estimatedCents: number;
};

const python =
	'sales = [12,18,9]; print(f"{len(sales)} orders, ${sum(sales)} total")';
const command = `python3 -c '${python}'`;
const agent = "https://api.agent37.com/v1/instances";
const boat = "https://boat.dev/api/v1/sandboxes";
const e2b = "https://api.e2b.app";

async function readRecord(response: Response): Promise<JsonObject> {
	const value = parseJsonTree(await response.text());
	if (!isJsonObject(value)) throw new Error("Expected a provider response.");
	return value;
}

function readId(provider: SandboxId, record: JsonObject) {
	const id =
		provider === "boat"
			? jsonStringField(record.sandbox ?? null, "id")
			: jsonStringField(record, provider === "e2b" ? "sandboxID" : "id");
	if (!id || !/^[a-z0-9][a-z0-9_-]{4,63}$/u.test(id))
		throw new Error("Invalid sandbox ID.");
	return id;
}

function post(
	headers: Record<string, string>,
	body: JsonObject,
	timeout = 20_000,
): RequestInit {
	return {
		method: "POST",
		headers: { ...headers, "Content-Type": "application/json" },
		redirect: "error",
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(timeout),
	};
}

function create(provider: SandboxId, key: string, send: typeof fetch) {
	const once = { "Idempotency-Key": crypto.randomUUID() };
	const bearer = { ...once, Authorization: `Bearer ${key}` };
	switch (provider) {
		case "agent37":
			return send(
				agent,
				post(bearer, {
					template: "agent37-base",
					type: "default",
					resources: { cpu: 2, memory: 4, disk: 4 },
					auto_sleep: true,
					idle_timeout_seconds: 300,
				}),
			);
		case "boat":
			return send(boat, post(bearer, { type: "small", ttlSeconds: 60 }));
		case "e2b":
			return send(
				e2b + "/v2/sandboxes",
				post(
					{ ...once, "X-API-Key": key },
					{
						templateID: "code-interpreter-v1",
						timeout: 60,
						autoPause: false,
						allow_internet_access: false,
						network: { allowPublicTraffic: false },
					},
				),
			);
	}
}

async function runInterpreter(
	id: string,
	record: JsonObject,
	send: typeof fetch,
) {
	const access = jsonStringField(record, "envdAccessToken");
	const traffic = jsonStringField(record, "trafficAccessToken");
	const domain = jsonStringField(record, "domain") || "e2b.app";
	if (
		!traffic ||
		!access ||
		!["e2b.app", "e2b.dev", "e2b.pro"].includes(domain)
	) {
		throw new Error("No secure interpreter connection.");
	}
	const response = await send(
		`https://sandbox.${domain}/execute`,
		post(
			{
				"E2B-Sandbox-Id": id,
				"E2B-Sandbox-Port": "49999",
				"E2B-Traffic-Access-Token": traffic,
				"X-Access-Token": access,
			},
			{ code: python, language: "python" },
		),
	);
	if (!response.ok) return;
	let output = "";
	for (const line of (await response.text()).trim().split("\n")) {
		const event = parseJsonTree(line);
		if (
			!isJsonObject(event) ||
			event.type === "error" ||
			event.type === "stderr"
		)
			return;
		if (event.type === "stdout" && isJsonString(event.text))
			output += event.text;
	}
	return output.trim();
}

async function execute(
	provider: SandboxId,
	id: string,
	record: JsonObject,
	key: string,
	send: typeof fetch,
) {
	if (provider === "e2b") return runInterpreter(id, record, send);
	const response =
		provider === "agent37"
			? await send(
					`https://sandbox.agent37.app/v1/instances/${id}/exec`,
					post({ "X-Agent37-Key": key }, { command }),
				)
			: await send(
					`${boat}/${id}/commands`,
					post(
						{ Authorization: `Bearer ${key}` },
						{ command, timeoutSeconds: 10 },
						40_000,
					),
				);
	if (!response.ok) return;
	const result = await readRecord(response);
	if (
		provider === "agent37"
			? result.exit_code !== 0
			: result.exitCode !== 0 || result.ok !== true
	)
		return;
	return jsonStringField(result, "stdout")?.trim();
}

async function remove(
	provider: SandboxId,
	id: string,
	key: string,
	send: typeof fetch,
): Promise<Cleanup> {
	const headers = new Headers();
	if (provider === "e2b") headers.set("X-API-Key", key);
	else headers.set("Authorization", `Bearer ${key}`);
	if (provider === "boat") headers.set("X-Ascii-Confirm-Delete", id);
	const base = { agent37: agent, boat, e2b: e2b + "/sandboxes" }[provider];
	const response = await send(`${base}/${id}`, {
		method: "DELETE",
		redirect: "error",
		headers,
		signal: AbortSignal.timeout(8_000),
	});
	if (!response.ok) return "unconfirmed";
	if (provider === "e2b")
		return response.status === 204 ? "deleted" : "unconfirmed";
	const result = await readRecord(response);
	if (provider === "boat") {
		return response.status === 202 &&
			result.ok === true &&
			isJsonObject(result.operation)
			? "requested"
			: "unconfirmed";
	}
	return result.id === id && result.deleted === true
		? "deleted"
		: "unconfirmed";
}

export async function runSandbox(
	input: SandboxInput,
	send: typeof fetch = fetch,
): Promise<SandboxResult> {
	const budget = input.budgetCents ?? 1;
	let candidates = SANDBOX_PROVIDERS.filter(({ id, kind }) => {
		const key = input.keys?.[id];
		return (
			(input.kind === "any" || input.kind === kind) &&
			isJsonString(key) &&
			/^[!-~]{1,4096}$/u.test(key)
		);
	});
	for (;;) {
		const provider = chooseSandbox(candidates, budget);
		const { id: name, label, kind, estimatedCents } = provider;
		const key = input.keys[name];
		if (!key) throw Error("Add a key for the selected sandbox.");
		const response = await create(name, key, send).catch(() => undefined);
		if (response && [401, 402, 403, 429].includes(response.status)) {
			candidates = candidates.filter((p) => p !== provider);
			if (candidates.length) continue;
			throw new Error(
				`${label} declined the sandbox. Check your key, balance and limits.`,
			);
		}
		let record: JsonObject;
		let id: string;
		try {
			if (!response?.ok) throw new Error();
			record = await readRecord(response);
			id = readId(name, record);
		} catch {
			throw new Error(
				`Couldn’t confirm creation on ${label}. Check your dashboard before trying again.`,
			);
		}
		const output = await execute(name, id, record, key, send).catch(
			() => undefined,
		);
		const cleanup = await remove(name, id, key, send).catch(
			() => "unconfirmed" as const,
		);
		if (output !== "3 orders, $39 total") {
			const action =
				cleanup === "unconfirmed" ? " Check your dashboard and remove it." : "";
			throw new Error(
				`Couldn’t verify the calculation on ${label} sandbox ${id}.${action}`,
			);
		}
		return { provider: name, kind, id, output, cleanup, estimatedCents };
	}
}
