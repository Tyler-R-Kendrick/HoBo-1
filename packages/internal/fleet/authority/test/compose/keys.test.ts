import { generateKeyPairSync } from "node:crypto";
import { MEMBER_RECORD_CONTEXT } from "@hobo/fleet-core";
import { signEnvelope, verifyEnvelope } from "@hobo/fleet-core/keys";
import { createMemorySecretsPort, type SecretsPort } from "@hobo/identity-core";
import { describe, expect, it } from "vitest";
import { followingSigner, slotSigner } from "../../src/compose/keys.js";

function slotKey(kid: string) {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	const seed = privateKey
		.export({ format: "der", type: "pkcs8" })
		.subarray(-32);
	const x = publicKey.export({ format: "jwk" }).x ?? "";
	return {
		kid,
		seed: Buffer.from(seed).toString("base64url"),
		jwk: { kty: "OKP", crv: "Ed25519", x } as const,
	};
}

const before = slotKey("authority#1");
const after = slotKey("authority#2");
const slot = (active: string) =>
	JSON.stringify({
		v: 1,
		active,
		keys: [before, after].map(({ kid, seed }) => ({
			kid,
			seed,
			publicKey: "",
		})),
	});

async function rotatingSlot() {
	const memory = createMemorySecretsPort();
	await memory.put("fleet/record-signing", slot(before.kid));
	let release = () => {};
	let held = false;
	const secrets: SecretsPort = {
		...memory,
		async access(name) {
			if (held)
				await new Promise<void>((resolve) => {
					release = resolve;
				});
			return memory.access(name);
		},
	};
	let clock = 0;
	const source = await slotSigner(
		secrets,
		"fleet",
		"record-signing",
		() => clock,
		1,
	);
	if (!source.ok) throw new Error(source.error.message);
	await memory.put("fleet/record-signing", slot(after.kid));
	held = true;
	clock = 10;
	source.value.current();
	held = false;
	return { signer: followingSigner(source.value), release: () => release() };
}

describe("followingSigner", () => {
	it("names the key that signed an envelope while its slot rotates mid-signature", async () => {
		for (let offset = 0; offset < 20; offset += 1) {
			const { signer, release } = await rotatingSlot();
			release();
			for (let tick = 0; tick < offset; tick += 1) await Promise.resolve();
			const envelope = await signEnvelope(
				signer,
				MEMBER_RECORD_CONTEXT,
				new Uint8Array([offset]),
			);
			const named = envelope.keyId === before.kid ? before : after;
			expect(
				verifyEnvelope(envelope, MEMBER_RECORD_CONTEXT, named.jwk),
				`offset ${offset} named ${envelope.keyId}`,
			).toBe(true);
		}
	});
});
