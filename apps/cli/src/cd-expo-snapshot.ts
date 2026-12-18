import { createPublicKey } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { CredentialResolver } from "@hobo/cd-core";
import { planIdentity } from "@hobo/cd-core/promotion";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import { z } from "zod";
import { checkPublishedUpdatePlan } from "./_generated/cue/hobo/parse.js";
import {
	inspectPublishedUpdate,
	PublishedUpdateError,
	type PublishedUpdateReader,
} from "./cd-published-update.js";
import {
	type CdReleaseClient,
	createCdOwnerSessions,
} from "./cd-release-session.js";
import { createTrustRootVerifier, SIGNATURE_PREFIX } from "./trust-root.js";

const spki = z.string().max(4096).startsWith("-----BEGIN PUBLIC KEY-----");
const grant = z.strictObject({
	plan: z.json(),
	keyId: z.string().min(1).max(128),
	signingKeyPem: spki,
	observerKeyPem: spki,
	snapshotUrl: z.string().url().max(2048),
});
const envelope = z.strictObject({
	signature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/u),
	payload: z.strictObject({
		observedAt: z.number().int().positive().safe(),
		plan: z.json(),
		published: z
			.array(
				z.strictObject({
					updateId: z.string().max(64),
					keyId: z.string().min(1).max(128),
					algorithm: z.literal("rsa-v1_5-sha256"),
					signature: z.string().max(1368).base64(),
				}),
			)
			.min(2)
			.max(4),
		served: z.strictObject({
			ios: z.string().max(64),
			android: z.string().max(64),
		}),
	}),
});
const authorityRef = "owner://HOBO_CD_EXPO_INSPECTION";
const readerRef = "owner://HOBO_CD_EXPO_READER";
const scope = "cd:source:read";
const proofKind = "hobo.expo-snapshot/v1";

type Inspection = Readonly<{ project: string; channel: string; group: string }>;
function refuse(code: PublishedUpdateError["code"]): never {
	throw new PublishedUpdateError(code, "Expo snapshot inspection was refused.");
}
function mirror(
	url: string,
	token: string,
	fetchImpl: typeof fetch,
	signal: AbortSignal,
) {
	const source = new URL(url);
	if (
		source.protocol !== "https:" ||
		source.hash ||
		source.search ||
		source.username ||
		source.password ||
		!/^[!-~]{1,8192}$/u.test(token)
	)
		refuse("WRONG_TARGET");
	let remaining = 512 * 1024 * 1024;
	async function read(remote: URL, limit: number) {
		signal.throwIfAborted();
		if (remote.origin !== source.origin) refuse("WRONG_TARGET");
		const response = await fetchImpl(remote, {
			method: "GET",
			signal,
			redirect: "error",
			credentials: "omit",
			cache: "no-store",
			headers: { authorization: `Bearer ${token}` },
		});
		const stream = response.body?.getReader();
		if (!stream) refuse("INSUFFICIENT_EVIDENCE");
		try {
			if (
				response.redirected ||
				response.status !== 200 ||
				Number(response.headers.get("content-length")) > limit
			)
				refuse("INSUFFICIENT_EVIDENCE");
			const chunks: Uint8Array[] = [];
			let size = 0;
			for (;;) {
				const next = await stream.read();
				if (next.done) break;
				size += next.value.byteLength;
				remaining -= next.value.byteLength;
				if (size > limit || remaining < 0) refuse("INSUFFICIENT_EVIDENCE");
				chunks.push(next.value);
			}
			return Buffer.concat(chunks);
		} finally {
			await stream.cancel().catch(() => undefined);
		}
	}
	return {
		async snapshot() {
			const bytes = await read(source, 262144);
			return envelope.parse(
				parseBudgetPolicyDocumentJson(
					new TextDecoder("utf8", { fatal: true }).decode(bytes),
				),
			);
		},
		blob(hex: string, limit: number) {
			if (!/^[0-9a-f]{64}$/u.test(hex)) refuse("INTEGRITY_MISMATCH");
			return read(new URL(`sha256/${hex}`, source), limit);
		},
	};
}

async function inspect(
	command: Inspection,
	credentials: CredentialResolver,
	fetchImpl: typeof fetch,
) {
	const session = async () =>
		(await credentials.resolve(authorityRef, scope)).token;
	const material = await session();
	if (!material) refuse("APPROVAL_REQUIRED");
	const config = grant.parse(parseBudgetPolicyDocumentJson(material));
	const expected = checkPublishedUpdatePlan(config.plan);
	if (!expected.ok) refuse("WRONG_TARGET");
	const plan = expected.value;
	if (
		plan.current.projectId !== command.project ||
		plan.current.channel !== command.channel ||
		plan.selected.groupId !== command.group
	)
		refuse("WRONG_TARGET");
	if (createPublicKey(config.observerKeyPem).asymmetricKeyType !== "ed25519")
		refuse("UNTRUSTED_PUBLISHER");
	const verifier = createTrustRootVerifier([
		{
			id: "expo-observer",
			publicKeyPem: config.observerKeyPem,
			providerIds: ["expo"],
		},
	]);
	const signal = AbortSignal.timeout(60000);
	let observedAt = 0;
	let observation = "";
	async function openReader(token: string): Promise<PublishedUpdateReader> {
		const files = mirror(config.snapshotUrl, token, fetchImpl, signal);
		async function snapshot() {
			const { payload, signature } = await files.snapshot();
			const evidenceDigest = planIdentity([proofKind, payload]);
			if (
				verifier.verify({
					providerId: "expo",
					productDefinitionId: proofKind,
					signature: SIGNATURE_PREFIX + signature,
					evidenceDigest,
				}) !== "valid"
			)
				refuse("UNTRUSTED_PUBLISHER");
			const actual = checkPublishedUpdatePlan(payload.plan);
			const age = Date.now() - payload.observedAt;
			if (
				age < 0 ||
				age > 300000 ||
				!actual.ok ||
				!isDeepStrictEqual(actual.value, plan) ||
				(observation && evidenceDigest !== observation)
			)
				refuse("STALE_PLAN");
			observedAt = payload.observedAt;
			observation = evidenceDigest;
			return { ...payload, plan: actual.value };
		}
		const evidence = await snapshot();
		const { previous, selected, current } = evidence.plan;
		const groups = [previous, selected];
		const manifest = async (pin: typeof selected.ios) => {
			const matches = evidence.published.filter(
				(p) => p.updateId === pin.updateId,
			);
			const signer = matches[0];
			if (!signer || matches.length !== 1) refuse("INSUFFICIENT_EVIDENCE");
			return {
				...signer,
				bytes: await files.blob(pin.manifestDigest.slice(7), 262144),
				signature: Buffer.from(signer.signature, "base64"),
			};
		};
		let initialized = false;
		return {
			async readChannel(project, channel) {
				if (project !== current.projectId || channel !== current.channel)
					refuse("WRONG_TARGET");
				if (initialized) {
					if ((await session()) !== material) refuse("APPROVAL_REQUIRED");
					await snapshot();
				}
				initialized = true;
				return current;
			},
			async readEligibleHead(project, branch) {
				return (
					groups.find(
						(g) => g.projectId === project && g.branchId === branch,
					) ?? refuse("WRONG_TARGET")
				);
			},
			async readPublished(project, id, client) {
				const group = groups.find(
					(g) => g.projectId === project && g.groupId === id,
				);
				if (!group) refuse("WRONG_TARGET");
				return manifest(group[client.platform]);
			},
			async readServed(project, channel, client) {
				const pin = previous[client.platform];
				if (
					project !== current.projectId ||
					channel !== current.channel ||
					evidence.served[client.platform] !== pin.updateId
				)
					refuse("STALE_PLAN");
				return manifest(pin);
			},
			async readAsset(_project, _updateId, _key, hash) {
				return files.blob(
					Buffer.from(hash, "base64url").toString("hex"),
					64 * 1024 * 1024,
				);
			},
		};
	}
	const result = await inspectPublishedUpdate(
		{
			accountId: plan.accountId,
			projectId: command.project,
			credentialRef: readerRef,
			keyId: config.keyId,
			signingKey: createPublicKey(config.signingKeyPem),
			openReader,
			async verifyRevision(group) {
				if (
					!observation ||
					![plan.previous, plan.selected].some((g) =>
						isDeepStrictEqual(g, group),
					)
				)
					return;
				return {
					level: "provider-revision-only",
					revision: {
						provider: "expo",
						account: plan.accountId,
						project: command.project,
						id: group.groupId,
					},
				};
			},
		},
		credentials,
		plan,
		{
			tenant: plan.tenant,
			principal: { kind: "user", id: "owner" },
			now: Date.now,
			signal,
		},
	);
	if (result.decision !== "UNSUPPORTED") refuse("UNSUPPORTED");
	return {
		ok: true,
		source: "signed-snapshot",
		live: false,
		observedAt,
		observation,
		project: command.project,
		channel: result.channel,
		revision: plan.current.revision,
		group: result.group.groupId,
		ios: result.group.ios.updateId,
		android: result.group.android.updateId,
		evidenceDigest: result.evidenceDigest,
		actions: ["inspect"],
		mutation: result.decision,
	} as const;
}

export async function inspectExpoSnapshot(
	command: Inspection,
	client: CdReleaseClient,
) {
	const sessions = client.credentials
		? undefined
		: createCdOwnerSessions(client);
	try {
		if (
			sessions &&
			(await sessions.establish(client.cwd, "cd")).status !== "established"
		)
			refuse("APPROVAL_REQUIRED");
		const credentials =
			client.credentials ?? sessions?.credentials(client.cwd, "cd");
		if (!credentials) refuse("APPROVAL_REQUIRED");
		return await inspect(
			command,
			credentials,
			client.fetch ?? globalThis.fetch,
		);
	} catch (error) {
		return {
			ok: false,
			reason:
				error instanceof PublishedUpdateError
					? error.code
					: "INSUFFICIENT_EVIDENCE",
		} as const;
	} finally {
		await sessions?.close();
	}
}
