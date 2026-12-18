import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	constants,
	lstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const COMPLETION_REVIEW = `HoBo completion review (automatic; not a human request):
Before ending, review the active human request and its current scope. A status question does not cancel an active task; answer it and continue unless the human stops or changes the task.

For an action request, compare the actual result and evidence with the requested outcome. If essential work remains and a concrete, safe, authorized action can advance it, take that action now. A merged change, passing subtask, failed approach, or description of the remaining work does not by itself complete the request. Consider available alternatives and independent work before reporting a blocker; do not repeat futile attempts, weaken protections, or ask again for permission already granted.

When MCP access matters, distinguish the active host's tools, a separate client's connection, and any authenticated owner session. Try supported discovery or a safe independent client where appropriate, and report observed failures without guessing their cause.

Honor an explicit stop, pause, cancellation, change of scope, or request only for an answer. Do not resume superseded work, invent unnecessary work, or proceed past a real approval, safety, or access boundary. If the active request is complete, or no useful authorized action is available, finish with an accurate response.`;

export const MAX_READY_RETRIES = 3;
export const STALL_REVIEW = `HoBo completion review (automatic; not a human request):
A ready action remains after repeated attempts to stop. Do not claim the task is complete. Take an authorized next step if possible, or explain the concrete blocker and unfinished work. This is the last automatic continuation before the guard pauses to prevent a loop; a human can resume the work.`;

class StateError extends Error {}
class InputError extends Error {}

export interface StopEvent {
	conversationId: string | null;
	sessionId: string | null;
	loopCount: number | null;
	status: string | null;
	stopHookActive: boolean | null;
	prompt: string | null;
}

type Mode = "cursor" | "shared";

export interface HookResult {
	decision?: "block";
	reason?: string;
	followup_message?: string;
	systemMessage?: string;
}

export interface HookOutcome {
	status: number;
	stdout: string;
	stderr: string;
}

type JsonValue =
	| { kind: "object"; entries: Map<string, JsonValue> }
	| { kind: "array" }
	| { kind: "string"; text: string }
	| { kind: "integer"; value: bigint }
	| { kind: "float" }
	| { kind: "boolean"; value: boolean }
	| { kind: "null" };

const JSON_WHITESPACE = /[ \t\n\r]*/y;
const JSON_NUMBER = /(-?(?:0|[1-9][0-9]*))(\.[0-9]+)?([eE][-+]?[0-9]+)?/y;
const JSON_ESCAPES = new Map([
	['"', '"'],
	["\\", "\\"],
	["/", "/"],
	["b", "\b"],
	["f", "\f"],
	["n", "\n"],
	["r", "\r"],
	["t", "\t"],
]);
const JSON_LITERALS: readonly (readonly [string, JsonValue])[] = [
	["null", { kind: "null" }],
	["true", { kind: "boolean", value: true }],
	["false", { kind: "boolean", value: false }],
	["NaN", { kind: "float" }],
	["Infinity", { kind: "float" }],
	["-Infinity", { kind: "float" }],
];

function parsePythonJson(text: string): JsonValue {
	let index = 0;
	const skip = () => {
		JSON_WHITESPACE.lastIndex = index;
		JSON_WHITESPACE.exec(text);
		index = JSON_WHITESPACE.lastIndex;
	};
	const fail = (): never => {
		throw new InputError(`invalid JSON at ${index}`);
	};
	const string = (): string => {
		index += 1;
		let out = "";
		for (;;) {
			const char = text[index] ?? fail();
			if (char === '"') {
				index += 1;
				return out;
			}
			if (char < " ") fail();
			if (char !== "\\") {
				out += char;
				index += 1;
				continue;
			}
			const escaped = text[index + 1] ?? fail();
			if (escaped === "u") {
				const hex = text.slice(index + 2, index + 6);
				if (!/^[0-9a-fA-F]{4}$/u.test(hex)) fail();
				out += String.fromCharCode(Number.parseInt(hex, 16));
				index += 6;
				continue;
			}
			out += JSON_ESCAPES.get(escaped) ?? fail();
			index += 2;
		}
	};
	const value = (): JsonValue => {
		skip();
		const char = text[index];
		if (char === "{") {
			index += 1;
			const entries = new Map<string, JsonValue>();
			skip();
			if (text[index] === "}") {
				index += 1;
				return { kind: "object", entries };
			}
			for (;;) {
				skip();
				if (text[index] !== '"') fail();
				const key = string();
				skip();
				if (text[index] !== ":") fail();
				index += 1;
				entries.set(key, value());
				skip();
				if (text[index] === ",") {
					index += 1;
					continue;
				}
				if (text[index] === "}") {
					index += 1;
					return { kind: "object", entries };
				}
				fail();
			}
		}
		if (char === "[") {
			index += 1;
			skip();
			if (text[index] === "]") {
				index += 1;
				return { kind: "array" };
			}
			for (;;) {
				value();
				skip();
				if (text[index] === ",") {
					index += 1;
					continue;
				}
				if (text[index] === "]") {
					index += 1;
					return { kind: "array" };
				}
				fail();
			}
		}
		if (char === '"') return { kind: "string", text: string() };
		for (const [literal, parsed] of JSON_LITERALS)
			if (text.startsWith(literal, index)) {
				index += literal.length;
				return parsed;
			}
		JSON_NUMBER.lastIndex = index;
		const number = JSON_NUMBER.exec(text) ?? fail();
		index = JSON_NUMBER.lastIndex;
		if (number[2] === undefined && number[3] === undefined)
			return { kind: "integer", value: BigInt(number[1] ?? "0") };
		return { kind: "float" };
	};
	const parsed = value();
	skip();
	if (index !== text.length) fail();
	return parsed;
}

function decodeJsonBytes(bytes: Buffer): string {
	const startsWith = (...prefix: number[]) =>
		prefix.every((byte, offset) => bytes[offset] === byte);
	let encoding = "utf-8";
	let start = 0;
	if (startsWith(0, 0, 0xfe, 0xff) || startsWith(0xff, 0xfe, 0, 0)) {
		encoding = startsWith(0, 0) ? "utf-32be" : "utf-32le";
		start = 4;
	} else if (startsWith(0xfe, 0xff) || startsWith(0xff, 0xfe)) {
		encoding = startsWith(0xfe) ? "utf-16be" : "utf-16le";
		start = 2;
	} else if (startsWith(0xef, 0xbb, 0xbf)) start = 3;
	else if (bytes.length >= 4) {
		if (!bytes[0]) encoding = bytes[1] ? "utf-16be" : "utf-32be";
		else if (!bytes[1])
			encoding = bytes[2] || bytes[3] ? "utf-16le" : "utf-32le";
	} else if (bytes.length === 2) {
		if (!bytes[0]) encoding = "utf-16be";
		else if (!bytes[1]) encoding = "utf-16le";
	}
	const body = bytes.subarray(start);
	if (encoding.startsWith("utf-32")) {
		if (body.length % 4) throw new InputError("truncated UTF-32 input");
		let out = "";
		for (let offset = 0; offset < body.length; offset += 4) {
			const point =
				encoding === "utf-32be"
					? body.readUInt32BE(offset)
					: body.readUInt32LE(offset);
			if (point > 0x10ffff) throw new InputError("invalid UTF-32 input");
			out += String.fromCodePoint(point);
		}
		return out;
	}
	if (encoding.startsWith("utf-16")) {
		if (body.length % 2) throw new InputError("truncated UTF-16 input");
		let out = "";
		for (let offset = 0; offset < body.length; offset += 2)
			out += String.fromCharCode(
				encoding === "utf-16be"
					? body.readUInt16BE(offset)
					: body.readUInt16LE(offset),
			);
		return out;
	}
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
			body,
		);
	} catch {
		throw new InputError("invalid UTF-8 input");
	}
}

function textField(entry: JsonValue | undefined): string | null | undefined {
	if (entry === undefined || entry.kind === "null") return null;
	return entry.kind === "string" ? entry.text : undefined;
}

function booleanField(
	entry: JsonValue | undefined,
): boolean | null | undefined {
	if (entry === undefined || entry.kind === "null") return null;
	return entry.kind === "boolean" ? entry.value : undefined;
}

function parseEvent(value: JsonValue): StopEvent | null {
	if (value.kind !== "object") return null;
	const fields = value.entries;
	const conversationId = textField(fields.get("conversation_id"));
	const sessionId = textField(
		fields.has("session_id")
			? fields.get("session_id")
			: fields.get("sessionId"),
	);
	const rawLoop = fields.get("loop_count");
	let loopCount: number | null = null;
	if (rawLoop !== undefined && rawLoop.kind !== "null") {
		if (
			rawLoop.kind !== "integer" ||
			rawLoop.value < 0n ||
			rawLoop.value > 2n ** 53n - 1n
		)
			return null;
		loopCount = Number(rawLoop.value);
	}
	const status = textField(fields.get("status"));
	const stopHookActive = booleanField(fields.get("stop_hook_active"));
	const prompt = textField(fields.get("prompt"));
	if (
		conversationId === undefined ||
		sessionId === undefined ||
		status === undefined ||
		stopHookActive === undefined ||
		prompt === undefined
	)
		return null;
	return {
		conversationId,
		sessionId,
		loopCount,
		status,
		stopHookActive,
		prompt,
	};
}

function sha256(text: string): string {
	if (/\p{Cs}/u.test(text)) throw new InputError("unencodable text");
	return createHash("sha256").update(text, "utf8").digest("hex");
}

export function sessionToken(session: string): string {
	return sha256(session);
}

function hasCode(error: Error, name: string): boolean {
	return "code" in error && error.code === name;
}

function unlinkMissingOk(file: string): void {
	try {
		unlinkSync(file);
	} catch (error) {
		if (!(error instanceof Error && hasCode(error, "ENOENT"))) throw error;
	}
}

function createExclusive(file: string): boolean {
	try {
		closeSync(
			openSync(
				file,
				constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL,
				0o600,
			),
		);
		return true;
	} catch (error) {
		if (error instanceof Error && hasCode(error, "EEXIST")) return false;
		throw error;
	}
}

function currentUid(): number | null {
	return process.getuid?.() ?? null;
}

export class CompletionState {
	readonly uid: number | null;
	readonly directory: string;
	readonly create: boolean;

	constructor(directory?: string, create = true) {
		this.uid = currentUid();
		const identity = this.uid === null ? "user" : String(this.uid);
		this.directory = directory
			? directory
			: path.join(path.resolve(tmpdir()), `hobo-agent-completion-${identity}`);
		this.create = create;
	}

	prepare(): void {
		if (this.create) {
			mkdirSync(path.dirname(this.directory), { recursive: true });
			try {
				mkdirSync(this.directory, { mode: 0o700 });
			} catch (error) {
				if (
					!(error instanceof Error && hasCode(error, "EEXIST")) ||
					!statSync(this.directory).isDirectory()
				)
					throw error;
			}
		}
		const info = lstatSync(this.directory);
		if (!info.isDirectory())
			throw new StateError("Invalid completion state directory");
		if (this.uid !== null && (info.uid !== this.uid || info.mode & 0o077))
			throw new StateError("Insecure completion state directory");
	}

	path(conversationId: string): string {
		this.prepare();
		return path.join(this.directory, sha256(conversationId));
	}

	read(conversationId: string): number | null {
		const file = this.path(conversationId);
		try {
			if (!this.regular(file)) return null;
			const descriptor = openSync(
				file,
				constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
			);
			const buffer = Buffer.alloc(17);
			let length = 0;
			try {
				for (;;) {
					const count = readSync(descriptor, buffer, length, 17 - length, null);
					if (count === 0) break;
					length += count;
					if (length === 17) break;
				}
			} finally {
				closeSync(descriptor);
			}
			const bytes = buffer.subarray(0, length);
			if (bytes.some((byte) => byte > 0x7f)) return null;
			const value = bytes.toString("latin1");
			return value.length <= 16 && /^[0-9]+$/u.test(value)
				? Number.parseInt(value, 10)
				: null;
		} catch (error) {
			if (error instanceof Error && hasCode(error, "ENOENT")) return null;
			throw error;
		}
	}

	write(conversationId: string, count: number): void {
		const file = this.path(conversationId);
		this.regular(file);
		let temporary = "";
		let descriptor = -1;
		for (let attempt = 0; descriptor < 0; attempt += 1) {
			temporary = path.join(
				this.directory,
				`.counter-${randomBytes(6).toString("hex")}`,
			);
			try {
				descriptor = openSync(
					temporary,
					constants.O_RDWR | constants.O_CREAT | constants.O_EXCL,
					0o600,
				);
			} catch (error) {
				if (
					!(error instanceof Error && hasCode(error, "EEXIST")) ||
					attempt > 100
				)
					throw error;
			}
		}
		try {
			try {
				writeSync(descriptor, String(count));
			} finally {
				closeSync(descriptor);
			}
			renameSync(temporary, file);
		} finally {
			unlinkMissingOk(temporary);
		}
	}

	regular(file: string): boolean {
		let info: ReturnType<typeof lstatSync>;
		try {
			info = lstatSync(file);
		} catch (error) {
			if (error instanceof Error && hasCode(error, "ENOENT")) return false;
			throw error;
		}
		if (!info.isFile()) throw new StateError("Invalid completion state file");
		return true;
	}

	marker(token: string): string {
		if (token.length !== 64 || !/^[0-9a-f]*$/u.test(token))
			throw new InputError("Invalid completion marker");
		this.prepare();
		return path.join(this.directory, `${token}.ready`);
	}

	flag(session: string, name: string): string {
		if (!["human", "review", "stop"].includes(name))
			throw new InputError("Invalid completion flag");
		const token = sessionToken(session);
		this.marker(token);
		return path.join(this.directory, `${token}.${name}`);
	}

	setFlag(session: string, name: string): void {
		const file = this.flag(session, name);
		if (!createExclusive(file) && !this.regular(file))
			throw new StateError("Invalid completion flag");
	}

	hasFlag(session: string, name: string): boolean {
		return this.regular(this.flag(session, name));
	}

	clearFlag(session: string, name: string): void {
		unlinkMissingOk(this.flag(session, name));
	}

	hasReady(session: string): boolean {
		return this.regular(this.marker(sessionToken(session)));
	}

	clearReady(session: string): void {
		this.mark(sessionToken(session), false);
	}

	resetRetries(session: string): void {
		const token = sessionToken(session);
		this.marker(token);
		for (let count = 1; count < MAX_READY_RETRIES + 2; count += 1)
			unlinkMissingOk(path.join(this.directory, `${token}.retry.${count}`));
	}

	nextRetry(session: string): number {
		const token = sessionToken(session);
		this.marker(token);
		for (let count = 1; count < MAX_READY_RETRIES + 2; count += 1) {
			const file = path.join(this.directory, `${token}.retry.${count}`);
			if (createExclusive(file)) return count;
			if (!this.regular(file))
				throw new StateError("Invalid completion retry state");
		}
		return MAX_READY_RETRIES + 2;
	}

	mark(token: string, ready: boolean): void {
		const file = this.marker(token);
		if (ready) {
			if (!createExclusive(file) && !this.regular(file))
				throw new StateError("Invalid completion marker");
		} else unlinkMissingOk(file);
	}
}

const WORD = String.raw`\p{L}\p{N}_`;
const SPACE = String.raw`\t\n\v\f\r \x1c-\x1f\x85\xa0  -     　`;

function pythonPattern(source: string, flags = ""): RegExp {
	return new RegExp(
		source
			.replaceAll(
				String.raw`\b`,
				`(?:(?<=[${WORD}])(?![${WORD}])|(?<![${WORD}])(?=[${WORD}]))`,
			)
			.replaceAll(String.raw`[^\s`, `[^${SPACE}`)
			.replaceAll(String.raw`[.!?\s]`, `[.!?${SPACE}]`)
			.replaceAll(String.raw`\s`, `[${SPACE}]`)
			.replaceAll(String.raw`\w`, `[${WORD}]`),
		`${flags}u`,
	);
}

const STOP_REQUEST = pythonPattern(
	String.raw`(?:^|[.!?,;:\n]\s*|\b(?:please|kindly|just)\s+|` +
		String.raw`\b(?:want|need|ask|asking)\s+(?:you\s+)?to\s+|\bcan\s+you\s+)` +
		String.raw`(?:immediately\s+)?(?:stop|pause|cancel|halt|cease)\b` +
		String.raw`(?:\s+(?:(?:babysitting|monitoring|watching|reviewing|merging|checking|` +
		String.raw`processing|working|updating|editing|deploying|testing|building|fixing|` +
		String.raw`running|using|inspecting|handling|tracking|investigating|rechecking|` +
		String.raw`retrying|following|maintaining|doing)\b` +
		String.raw`(?:\s+(?!(?:and|then|but|after|once|when|until|while|for|please|` +
		String.raw`now|here|immediately)\b)[^\s,.;:!?]+){0,12}|` +
		String.raw`all\s+(?:(?:the|this)\s+)?(?:work|tasks?|activity)|` +
		String.raw`(?:the|this|your|current)\s+(?:work|tasks?|activity|job|request)|` +
		String.raw`work(?:ing)?|everything|what\s+you(?:'re|\s+are)\s+doing))?` +
		String.raw`(?:\s+(?:right\s+now|now|here|immediately))?` +
		String.raw`(?=\s*(?:$|[.,!?;:]|(?:and|then|but|for|until|while|please)\b))`,
	"g",
);
const NEGATED_REQUEST = pythonPattern(
	String.raw`\b(?:don't|do not|never|not|shouldn't|mustn't|cannot|can't|won't|` +
		String.raw`didn't|did not)(?:\s+\w+){0,4}\s*$`,
);
const QUOTED = /```[\s\S]*?```|`[^`]*`|"[^"]*"|“[^”]*”/gu;
const SINGLE_QUOTED = pythonPattern(String.raw`(?<!\w)'[^'\n]*'(?!\w)`, "g");
const DEFERRED = pythonPattern(
	String.raw`\b(?:after|once|when|continue|resume|restart)\b|` +
		String.raw`\bkeep\s+(?:working|going)\b`,
);
const NEVER_MIND = pythonPattern(String.raw`^\s*never\s+mind[.!?\s]*$`);
const SEGMENTS = pythonPattern(String.raw`[.!?;\n]+|\b(?:and|then|but)\b`);
const POLITE = pythonPattern(String.raw`^(?:please|kindly)\s+`);
const NEGATED_SEGMENT = pythonPattern(String.raw`^(?:do not|don't|never)\b`);
const FILLER = pythonPattern(
	String.raw`^(?:please|now|here|right now|immediately|for now|thanks|thank you|` +
		String.raw`(?:answer|respond)(?: me| here| my question)?)$`,
);
const ANSWER_ONLY = pythonPattern(
	String.raw`^(?:explain (?:why|what|how)|tell me|why|what|how|` +
		String.raw`do nothing|no more (?:tools|tool calls)|stop using tools|` +
		String.raw`wait for my next message|until|while i)\b`,
);

function casefold(text: string): string {
	return text.toUpperCase().toLowerCase();
}

function normalizePrompt(prompt: string): string {
	return casefold(prompt)
		.replaceAll("’", "'")
		.replace(QUOTED, " ")
		.replace(SINGLE_QUOTED, " ");
}

function before80(text: string, end: number): string {
	let start = end;
	for (let count = 0; count < 80 && start > 0; count += 1) {
		const low = text.charCodeAt(start - 1);
		start -= 1;
		if (low >= 0xdc00 && low <= 0xdfff && start > 0) {
			const high = text.charCodeAt(start - 1);
			if (high >= 0xd800 && high <= 0xdbff) start -= 1;
		}
	}
	return text.slice(start, end);
}

function firstSentence(text: string): string {
	const end = text.search(/[.!?;\n]/u);
	return end < 0 ? text : text.slice(0, end);
}

function liveStops(text: string): RegExpExecArray[] {
	const found: RegExpExecArray[] = [];
	for (const match of text.matchAll(STOP_REQUEST)) {
		if (NEGATED_REQUEST.test(before80(text, match.index))) continue;
		if (DEFERRED.test(firstSentence(text.slice(match.index + match[0].length))))
			continue;
		found.push(match);
	}
	return found;
}

export function immediateStop(prompt: string): boolean {
	const text = normalizePrompt(prompt);
	if (liveStops(text).length > 0) return true;
	return NEVER_MIND.test(text);
}

function strip(text: string, characters: string): string {
	let start = 0;
	let end = text.length;
	while (start < end && characters.includes(text[start] ?? "")) start += 1;
	while (end > start && characters.includes(text[end - 1] ?? "")) end -= 1;
	return text.slice(start, end);
}

export function stopOnly(prompt: string): boolean {
	const text = normalizePrompt(prompt);
	if (!immediateStop(prompt)) return false;
	const [match] = liveStops(text);
	if (!match) return NEVER_MIND.test(text);
	const remainder = text.slice(match.index + match[0].length);
	for (let segment of remainder.split(SEGMENTS)) {
		segment = strip(segment, " ,:\t\r").replace(POLITE, "");
		if (NEGATED_SEGMENT.test(segment)) continue;
		for (let clause of segment.split(",")) {
			clause = strip(clause, " :\t\r").replace(POLITE, "");
			if (!clause) continue;
			if (FILLER.test(clause)) continue;
			if (ANSWER_ONLY.test(clause)) continue;
			return false;
		}
	}
	return true;
}

export function observePrompt(
	event: StopEvent,
	mode: Mode,
	state: CompletionState,
): HookResult {
	const session = mode === "cursor" ? event.conversationId : event.sessionId;
	if (mode === "shared" && event.conversationId !== null) return {};
	if (!session || !event.prompt) return {};
	if (
		event.prompt.startsWith(
			"HoBo completion review (automatic; not a human request):",
		)
	)
		return {};
	if (immediateStop(event.prompt)) {
		state.clearReady(session);
		state.resetRetries(session);
		if (stopOnly(event.prompt)) state.setFlag(session, "stop");
		else state.clearFlag(session, "stop");
		if (mode === "cursor") {
			state.clearFlag(session, "human");
			state.clearFlag(session, "review");
			if (!stopOnly(event.prompt)) state.setFlag(session, "human");
		}
	} else {
		state.clearFlag(session, "stop");
		state.resetRetries(session);
		if (mode === "cursor") state.setFlag(session, "human");
	}
	return {};
}

function shellQuote(arg: string): string {
	if (!arg) return "''";
	if (!/[^\w@%+=:,./-]/.test(arg)) return arg;
	return `'${arg.replaceAll("'", `'"'"'`)}'`;
}

function recordCommand(
	script: string,
	directory: string,
	token: string,
	status: string,
	windows: boolean,
): string {
	const args = [
		"node",
		"--experimental-strip-types",
		script,
		"record",
		directory,
		token,
		status,
	];
	if (windows)
		return `& ${args.map((arg) => `'${arg.replaceAll("'", "''")}'`).join(" ")}`;
	return args.map(shellQuote).join(" ");
}

function reviewPrompt(session: string | null, state: CompletionState): string {
	if (!session) return COMPLETION_REVIEW;
	state.prepare();
	const script = realpathSync(fileURLToPath(import.meta.url));
	const directory = path.resolve(state.directory);
	const token = sessionToken(session);
	const [ready, clear] = (["ready", "clear"] as const).map((status) =>
		recordCommand(
			script,
			directory,
			token,
			status,
			process.platform === "win32",
		),
	);
	return `${COMPLETION_REVIEW}

When you identify a concrete, safe, authorized next action, record it as ready before acting:
${ready}
Then do the action. Clear the record only when no such action remains, the human explicitly stops or changes scope, or a real external blocker prevents all useful authorized work:
${clear}
The record contains no task details. Do not clear it merely to end the turn. A recorded ready action keeps the stop guard active.`;
}

function readyResponse(
	session: string,
	mode: Mode,
	state: CompletionState,
): HookResult {
	const attempt = state.nextRetry(session);
	const message = (text: string): HookResult =>
		mode === "cursor" ? { followup_message: text } : { reason: text };
	let result: HookResult;
	if (attempt <= MAX_READY_RETRIES)
		result = message(reviewPrompt(session, state));
	else if (attempt === MAX_READY_RETRIES + 1) result = message(STALL_REVIEW);
	else
		return {
			systemMessage:
				"Automatic continuation paused after repeated stops; ready work remains unresolved.",
		};
	if (mode === "shared") result.decision = "block";
	return result;
}

export function reviewStop(
	event: StopEvent,
	mode: Mode,
	state: CompletionState,
): HookResult {
	if (event.status === "aborted" || event.status === "error") {
		if (mode === "cursor" && event.conversationId) {
			if (event.status === "aborted") {
				state.clearReady(event.conversationId);
				state.resetRetries(event.conversationId);
			}
			state.clearFlag(event.conversationId, "human");
			state.clearFlag(event.conversationId, "review");
			if (event.loopCount !== null)
				state.write(event.conversationId, event.loopCount);
		}
		return {};
	}
	if (mode === "shared") {
		if (event.conversationId !== null) return {};
		const session = event.sessionId;
		if (session && state.hasFlag(session, "stop")) {
			state.clearFlag(session, "stop");
			return {};
		}
		if (event.stopHookActive === false)
			return { decision: "block", reason: reviewPrompt(session, state) };
		if (event.stopHookActive === true && session && state.hasReady(session))
			return readyResponse(session, mode, state);
		return {};
	}
	if (
		event.status !== "completed" ||
		!event.conversationId ||
		event.loopCount === null
	)
		return {};
	const conversation = event.conversationId;
	const previous = state.read(conversation);
	state.write(conversation, event.loopCount);
	if (state.hasFlag(conversation, "stop")) {
		state.clearFlag(conversation, "stop");
		return {};
	}
	if (state.hasFlag(conversation, "human")) {
		state.clearFlag(conversation, "human");
		state.setFlag(conversation, "review");
		return { followup_message: reviewPrompt(conversation, state) };
	}
	const continuation =
		state.hasFlag(conversation, "review") ||
		(previous === null && event.loopCount > 0) ||
		(previous !== null && event.loopCount > previous);
	if (continuation) {
		if (state.hasReady(conversation)) {
			const result = readyResponse(conversation, mode, state);
			if (!("followup_message" in result))
				state.clearFlag(conversation, "review");
			return result;
		}
		state.clearFlag(conversation, "review");
		return {};
	}
	state.setFlag(conversation, "review");
	return { followup_message: reviewPrompt(conversation, state) };
}

function asciiJson(result: HookResult): string {
	const encode = (text: string) =>
		JSON.stringify(text).replaceAll(
			/[^ -~]/g,
			(char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
		);
	return `{${Object.entries(result)
		.flatMap(([key, value]) =>
			value === undefined ? [] : [`${encode(key)}: ${encode(value)}`],
		)
		.join(", ")}}`;
}

function pathName(file: string): string {
	const separators = process.platform === "win32" ? /[\\/]/u : /\//u;
	return (
		file
			.split(separators)
			.filter((part) => part && part !== ".")
			.at(-1) ?? ""
	);
}

function isSystemError(error: Error): boolean {
	return error instanceof StateError || "errno" in error;
}

export function main(
	argv: readonly string[],
	stdin: () => Buffer,
): HookOutcome {
	if (argv[0] === "record") {
		try {
			if (argv.length !== 4 || !["ready", "clear"].includes(argv[3] ?? ""))
				throw new InputError("Invalid completion state");
			const directory = argv[1] ?? "";
			const uid = currentUid() ?? "user";
			if (
				!path.isAbsolute(directory) ||
				pathName(directory) !== `hobo-agent-completion-${uid}`
			)
				throw new InputError("Invalid completion state directory");
			new CompletionState(directory, false).mark(
				argv[2] ?? "",
				argv[3] === "ready",
			);
			return { status: 0, stdout: "", stderr: "" };
		} catch (error) {
			if (
				!(error instanceof InputError) &&
				!(error instanceof Error && isSystemError(error))
			)
				throw error;
			return {
				status: 1,
				stdout: "",
				stderr: "Could not update the completion state.\n",
			};
		}
	}
	let event: StopEvent | null = null;
	const action = argv[0] ?? "stop";
	const mode: Mode =
		action === "cursor" || argv[1] === "cursor" ? "cursor" : "shared";
	let result: HookResult;
	try {
		event = parseEvent(parsePythonJson(decodeJsonBytes(stdin())));
		const state = new CompletionState();
		if (!event) result = {};
		else if (action === "prompt") result = observePrompt(event, mode, state);
		else if (action === "interrupt") {
			const session = event.conversationId || event.sessionId;
			if (session) {
				state.clearReady(session);
				state.resetRetries(session);
				state.clearFlag(session, "human");
				state.clearFlag(session, "review");
				state.clearFlag(session, "stop");
			}
			result = {};
		} else result = reviewStop(event, mode, state);
	} catch (error) {
		if (error instanceof Error && isSystemError(error)) {
			result = {
				systemMessage:
					"Completion review state is unavailable; the ready-action check did not run.",
			};
			if (
				event &&
				["stop", "cursor"].includes(action) &&
				mode === "shared" &&
				event.conversationId === null &&
				event.stopHookActive === false
			) {
				result.decision = "block";
				result.reason = COMPLETION_REVIEW;
			} else if (
				event &&
				["stop", "cursor"].includes(action) &&
				mode === "cursor" &&
				event.status === "completed" &&
				event.loopCount === 0
			)
				result.followup_message = COMPLETION_REVIEW;
		} else if (error instanceof InputError) result = {};
		else throw error;
	}
	return { status: 0, stdout: `${asciiJson(result)}\n`, stderr: "" };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
	const outcome = main(process.argv.slice(2), () => readFileSync(0));
	process.stdout.write(outcome.stdout);
	process.stderr.write(outcome.stderr);
	process.exitCode = outcome.status;
}
