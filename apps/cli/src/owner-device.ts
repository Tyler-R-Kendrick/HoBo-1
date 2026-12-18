import {
	createCipheriv,
	createDecipheriv,
	createECDH,
	randomBytes,
	timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import {
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonObject,
} from "./json.js";
import type { ClientRequest } from "./mcp-store-choice.js";

const Packet = z
	.object({
		key: z.string().length(88),
		seq: z.number().int().min(0).max(100000),
		body: z.string().max(65536),
	})
	.strict();
const Answer = z
	.object({
		id: z.string(),
		action: z.enum(["accept", "cancel", "decline"]),
		content: z.record(z.string(), z.union([z.string(), z.boolean()])),
	})
	.strict();
type Prompt = {
	id: string;
	params: JsonObject;
	resolve: (value: JsonValue | undefined) => void;
};
function nonce(seq: number, reply: boolean) {
	const iv = Buffer.alloc(12);
	iv.writeUInt32BE(seq * 2 + Number(reply), 8);
	return iv;
}
function open(key: Buffer, seq: number, body: string) {
	const bytes = Buffer.from(body, "base64");
	const cipher = createDecipheriv("aes-256-gcm", key, nonce(seq, false));
	cipher.setAuthTag(bytes.subarray(-16));
	return parseJsonObject(
		Buffer.concat([
			cipher.update(bytes.subarray(0, -16)),
			cipher.final(),
		]).toString(),
	);
}
function seal(key: Buffer, seq: number, data: JsonObject) {
	const cipher = createCipheriv("aes-256-gcm", key, nonce(seq, true));
	return Buffer.concat([
		cipher.update(JSON.stringify(data)),
		cipher.final(),
		cipher.getAuthTag(),
	]).toString("base64");
}
export function createOwnerDevice(scope: string, now = Date.now) {
	const exchange = createECDH("prime256v1");
	const fingerprint = exchange.generateKeys("base64url");
	const code = randomBytes(5).toString("hex").toUpperCase();
	const expires = now() + 600000;
	let deadline = expires;
	let pending: Prompt | undefined;
	let remaining = 5;
	let next = 0;
	let closed = false;
	let session: Buffer | undefined;
	let ticket: Buffer | undefined;
	const usedPeerXCoordinates = new Set<string>();
	let stage = "Connecting";
	let peer: string | undefined;
	let handshake: { body: string; reply: string } | undefined;
	const controller = new AbortController();
	let approved: (ok: boolean) => void = () => {};
	const paired = new Promise<boolean>((resolve) => {
		approved = resolve;
	});
	function close() {
		if (closed) return;
		closed = true;
		handshake = undefined;
		ticket?.fill(0);
		usedPeerXCoordinates.clear();
		session?.fill(0);
		pending?.resolve(undefined);
		pending = undefined;
		approved(false);
		controller.abort();
	}
	function active() {
		if (now() >= deadline) close();
		return !closed;
	}
	const request: ClientRequest = async (method, params) => {
		if (
			!active() ||
			!session ||
			pending ||
			method !== "elicitation/create" ||
			params.mode !== "form"
		)
			return undefined;
		return new Promise((resolve) => {
			pending = { id: randomBytes(16).toString("hex"), params, resolve };
		});
	};
	function accept(message: JsonObject) {
		if (message.cancel === true) {
			close();
			return false;
		}
		if (message.answer === undefined) return true;
		const answer = Answer.safeParse(message.answer);
		if (!answer.success || !pending || pending.id !== answer.data.id)
			return false;
		const ticket = pending;
		pending = undefined;
		ticket.resolve({
			action: answer.data.action,
			content: answer.data.content,
		});
		return true;
	}
	function packet(input: JsonObject): string | undefined {
		if ("recover" in input) {
			if (
				!active() ||
				next !== 1 ||
				!handshake ||
				Object.keys(input).length !== 1
			)
				return;
			const recovery = Packet.safeParse(input.recover);
			if (
				!recovery.success ||
				recovery.data.seq !== 0 ||
				recovery.data.key !== peer ||
				recovery.data.body !== handshake.body
			)
				return;
			return handshake.reply;
		}
		const parsed = Packet.safeParse(input);
		if (!active() || !parsed.success) return;
		const { seq, key, body } = parsed.data;
		try {
			if (seq === 0) {
				const point = Buffer.from(key, "base64");
				if (
					point.length !== 65 ||
					point[0] !== 4 ||
					point.toString("base64") !== key
				)
					return;
				const x = point.subarray(1, 33).toString("hex");
				if (usedPeerXCoordinates.has(x) || usedPeerXCoordinates.size >= 1024)
					return;
				const candidate = exchange.computeSecret(point);
				let adopted = false;
				try {
					const challenge = open(candidate, seq, body);
					if (session) {
						if (
							!ticket ||
							!isJsonString(challenge.resume) ||
							Buffer.byteLength(challenge.resume) !== ticket.length ||
							!timingSafeEqual(Buffer.from(challenge.resume), ticket)
						)
							return;
					} else {
						if (
							!isJsonString(challenge.code) ||
							Buffer.byteLength(challenge.code) !== code.length ||
							!timingSafeEqual(Buffer.from(challenge.code), Buffer.from(code))
						) {
							if (--remaining === 0) close();
							return;
						}
						deadline = now() + 1800000;
						approved(true);
					}
					usedPeerXCoordinates.add(x);
					session?.fill(0);
					ticket?.fill(0);
					ticket = Buffer.from(randomBytes(32).toString("hex"));
					session = candidate;
					adopted = true;
					peer = key;
					next = 0;
				} finally {
					if (!adopted) candidate.fill(0);
				}
			} else if (
				!session ||
				seq !== next ||
				peer !== key ||
				!accept(open(session, seq, body))
			)
				return;
			next++;
			handshake = undefined;
			const reply = seal(session, seq, {
				resume: seq === 0 && ticket ? ticket.toString() : null,
				scope,
				stage,
				deadline,
				prompt: pending ? { id: pending.id, params: pending.params } : null,
			});
			if (seq === 0) handshake = { body, reply };
			return reply;
		} catch {
			return;
		}
	}
	return {
		fingerprint,
		code,
		expires,
		paired,
		packet,
		request,
		active,
		close,
		signal: controller.signal,
		progress: (status: string) => {
			if (
				status === "Stopped" &&
				(stage.startsWith("HoBo · refused · ") ||
					stage.startsWith("HoBo · failed · "))
			)
				return;
			stage = status;
		},
	};
}
