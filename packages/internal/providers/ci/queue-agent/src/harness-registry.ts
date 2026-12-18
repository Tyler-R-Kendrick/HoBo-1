import type { HarnessRunner } from "./harness-engine.js";

export interface HarnessCapabilities {
	readonly output: "json" | "schema";
	readonly tools: "none" | "scoped";
	readonly sandbox: "empty" | "workspace";
	readonly streaming: boolean;
	readonly continuation: boolean;
	readonly accounting: "tokens" | "unknown";
	readonly login: "subscription" | "api-key" | "host";
	readonly unattended: boolean;
}

type Turn = Parameters<HarnessRunner["run"]>[0];
type Reply = Awaited<ReturnType<HarnessRunner["run"]>>;
type Event = { text: string } | { usage: Reply["usage"] };

export interface HarnessSession {
	stream(turn: Turn): AsyncIterable<Event>;
	abort(): void;
	dispose(): Promise<void>;
}

export interface HarnessFactory {
	readonly id: string;
	readonly capabilities: HarnessCapabilities;
	authorize(signal: AbortSignal): Promise<boolean>;
	open(signal: AbortSignal): Promise<HarnessSession>;
}

export class HarnessFailure extends Error {
	constructor(
		readonly code:
			| "duplicate"
			| "missing"
			| "unsupported"
			| "denied"
			| "startup"
			| "interrupted"
			| "failed"
			| "invalid-output"
			| "cleanup",
	) {
		super(`Harness ${code}`);
	}
}

async function openSession(factory: HarnessFactory, signal: AbortSignal) {
	if (signal.aborted) throw new HarnessFailure("interrupted");
	let authorized = false;
	try {
		authorized = await factory.authorize(signal);
	} catch {
		throw new HarnessFailure(signal.aborted ? "interrupted" : "denied");
	}
	if (signal.aborted) throw new HarnessFailure("interrupted");
	if (authorized !== true) throw new HarnessFailure("denied");
	try {
		return await factory.open(signal);
	} catch {
		throw new HarnessFailure(signal.aborted ? "interrupted" : "startup");
	}
}

async function collect(session: HarnessSession, turn: Turn): Promise<Reply> {
	const { signal } = turn;
	let text = "";
	let bytes = 0;
	let usage: Reply["usage"] | undefined;
	for await (const event of session.stream(turn)) {
		signal.throwIfAborted();
		if (usage) throw new HarnessFailure("invalid-output");
		if ("text" in event) {
			bytes += Buffer.byteLength(event.text);
			if (bytes > 1_048_576) throw new HarnessFailure("invalid-output");
			text += event.text;
		} else usage = event.usage;
	}
	signal.throwIfAborted();
	if (
		!usage ||
		!Number.isSafeInteger(usage.inputTokens) ||
		usage.inputTokens < 0 ||
		!Number.isSafeInteger(usage.outputTokens) ||
		usage.outputTokens < 0
	)
		throw new HarnessFailure("invalid-output");
	return { text, usage };
}

async function execute(factory: HarnessFactory, turn: Turn): Promise<Reply> {
	const { signal } = turn;
	const session = await openSession(factory, signal);
	let cleanupFailed = false;
	let reply: Reply;
	let interrupt: () => void = () => {};
	const interrupted = new Promise<never>((_, reject) => {
		interrupt = () => reject(new HarnessFailure("interrupted"));
	});
	const abort = () => {
		interrupt();
		try {
			session.abort();
		} catch {
			cleanupFailed = true;
		}
	};
	signal.addEventListener("abort", abort, { once: true });
	try {
		if (signal.aborted) {
			abort();
			return await interrupted;
		}
		reply = await Promise.race([interrupted, collect(session, turn)]);
	} catch (error) {
		if (signal.aborted) throw new HarnessFailure("interrupted");
		if (error instanceof HarnessFailure) throw error;
		throw new HarnessFailure("failed");
	} finally {
		signal.removeEventListener("abort", abort);
		try {
			await session.dispose();
		} catch {
			cleanupFailed = true;
		}
	}
	if (cleanupFailed) throw new HarnessFailure("cleanup");
	if (signal.aborted) throw new HarnessFailure("interrupted");
	return reply;
}

export function createHarnessRegistry() {
	const factories = new Map<string, HarnessFactory>();
	function describe(id: string) {
		const factory = factories.get(id);
		if (!factory) throw new HarnessFailure("missing");
		return factory.capabilities;
	}
	return {
		register(factory: HarnessFactory) {
			if (factories.has(factory.id)) throw new HarnessFailure("duplicate");
			factories.set(factory.id, {
				id: factory.id,
				capabilities: Object.freeze({ ...factory.capabilities }),
				authorize: factory.authorize.bind(factory),
				open: factory.open.bind(factory),
			});
		},
		describe,
		resolve(id: string, required: HarnessCapabilities): HarnessRunner {
			const factory = factories.get(id);
			if (!factory) throw new HarnessFailure("missing");
			const available = factory.capabilities;
			if (
				available.tools !== "none" ||
				required.tools !== available.tools ||
				available.sandbox !== "empty" ||
				required.sandbox !== available.sandbox ||
				available.accounting !== "tokens" ||
				required.accounting !== available.accounting ||
				available.login !== required.login ||
				(required.output === "schema" && available.output !== "schema") ||
				(required.streaming && !available.streaming) ||
				required.continuation ||
				available.continuation ||
				(required.unattended && !available.unattended)
			)
				throw new HarnessFailure("unsupported");
			return { run: (turn) => execute(factory, turn) };
		},
	};
}
