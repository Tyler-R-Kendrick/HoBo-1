import type { CredentialResolver } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { ociLatin1Transport } from "@hobo/cloud-oci-registry";
import {
	guardTransport,
	type HttpTransport,
	type ResourceMutationJournal,
	type TransportMethod,
} from "@hobo-labs/core";
import { z } from "zod";
import {
	type AppleBuildBindings,
	type AppleBuildHost,
	type AppleBuildTarget,
	appleBuildTarget,
	reconcileTestFlight,
	StoreThrottle,
} from "./cd-apple-build-adoption.js";
import {
	applyDesktopUpdate,
	desktopTarget,
	publishDesktop,
	updateTarget,
} from "./cd-desktop.js";
import type { MachineRelease } from "./cd-machine.js";
import {
	MissingPlayEdit,
	type PlayBindings,
	type PlayVersionTarget,
	playVersionTarget,
	reconcilePlayVersion,
} from "./cd-play-version-adoption.js";
import type { DesktopFeedTrust } from "./cd-release-feed.js";
import {
	readTestFlight,
	sendTestFlight,
	testFlightTarget,
} from "./cd-testflight.js";
import { type JsonValue, parseJsonValue } from "./json.js";

export {
	type AppleBuildBindings,
	type AppleBuildHost,
	type AppleBuildObservation,
	type AppleBuildTarget,
	appleBuildTarget,
} from "./cd-apple-build-adoption.js";

export async function reconcileAppleBuild(
	target: AppleBuildTarget,
	host: AppleBuildHost,
	ipa?: Uint8Array,
) {
	return reconcileTestFlight(
		target,
		host,
		(token) => storeRequest(apple, token, host, host),
		ipa,
	);
}

const playTarget = z.strictObject({
	type: z.literal("google-play"),
	packageName: z.string().regex(/^[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)+$/u),
	track: z.literal("internal"),
	versionCode: z.number().int().positive().max(2100000000),
	credentialRef: z.string().regex(/^owner:\/\/[a-zA-Z0-9_-]+$/u),
	review: playVersionTarget
		.omit({
			type: true,
			packageName: true,
			track: true,
			versionCode: true,
			credentialRef: true,
		})
		.optional(),
});
export const distributionTarget = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("testflight-build"),
		selection: appleBuildTarget,
	}),
	playTarget,
	testFlightTarget,
	desktopTarget,
	updateTarget,
]);
type Distribution = Readonly<{
	appleBuild?: AppleBuildBindings & Pick<AppleBuildHost, "tenant" | "now">;
	camp: string;
	desktopTrust?: DesktopFeedTrust;
	environment: string;
	http: HttpTransport;
	credentials: CredentialResolver;
	mutationJournal: ResourceMutationJournal;
	play?: Omit<PlayBindings, "mutationJournal"> | undefined;
}>;
export type StoreRequest = (
	method: TransportMethod,
	path: string,
	body?: JsonValue | Uint8Array,
) => Promise<JsonValue>;

const apple = "api.appstoreconnect.apple.com";
const play = "androidpublisher.googleapis.com";
function storeRequest(
	domain: string,
	token: string,
	host: Pick<Distribution, "http">,
	release: Pick<MachineRelease, "signal" | "write">,
): StoreRequest {
	const bounded = guardTransport(ociLatin1Transport(host.http), {
		allowedHosts: [domain],
		allowedPathPrefixes:
			domain === apple
				? ["/v1/"]
				: ["/androidpublisher/v3/", "/upload/androidpublisher/v3/"],
		maxTimeoutMs: 120000,
		maxResponseBytes: 4194304,
	});
	const send: HttpTransport =
		domain !== apple
			? bounded
			: async (call) => {
					const result = await bounded(call);
					if (result.status === 429)
						throw new StoreThrottle(result.headers["retry-after"]);
					return result;
				};
	return async (method, path, body) => {
		release.signal.throwIfAborted();
		if (!release.write && method !== "GET")
			throw new Error("A read-only Camp cannot publish.");
		const bytes = body instanceof Uint8Array;
		const options = {
			method,
			url: `https://${domain}${path}`,
			headers: {
				authorization: `Bearer ${token}`,
				"content-type": bytes ? "application/octet-stream" : "application/json",
			},
			timeoutMs: 120000,
			maxResponseBytes: 4194304,
		};
		const response = await send(
			body === undefined
				? options
				: {
						...options,
						body: Buffer.from(bytes ? body : JSON.stringify(body)).toString(
							"latin1",
						),
					},
		);
		if (
			domain === play &&
			method === "GET" &&
			response.status === 404 &&
			/\/edits\/[a-zA-Z0-9_-]+$/u.test(path)
		)
			throw new MissingPlayEdit("Play edit unavailable.");
		if (response.status < 200 || response.status >= 300)
			throw new Error("Store request refused.");
		if (response.status === 204) return null;
		return parseJsonValue(
			Buffer.from(response.body, "latin1").toString("utf8"),
		);
	};
}

async function sendPlay(
	target: z.infer<typeof playTarget>,
	release: MachineRelease,
	request: StoreRequest,
) {
	const path = `/androidpublisher/v3/applications/${target.packageName}/edits`;
	const edit = z
		.object({ id: z.string().regex(/^[a-zA-Z0-9_-]+$/u) })
		.parse(await request("POST", path, {}));
	const current = `${path}/${edit.id}`;
	const uploaded = z
		.object({ versionCode: z.number(), sha256: z.string() })
		.parse(
			await request(
				"POST",
				`/upload${current}/bundles?uploadType=media`,
				release.app.entry,
			),
		);
	if (
		uploaded.versionCode !== target.versionCode ||
		uploaded.sha256 !== sha256Digest(release.app.entry).slice(7)
	)
		throw new Error("Uploaded bundle does not match the release.");
	const trackPath = `${current}/tracks/internal`;
	const version = String(target.versionCode);
	const track = {
		track: "internal",
		releases: [
			{
				name: release.app.spec.version,
				versionCodes: [version],
				status: "completed",
			},
		],
	};
	await request("PUT", trackPath, track);
	z.object({
		track: z.literal("internal"),
		releases: z.tuple([
			z.object({
				status: z.literal("completed"),
				versionCodes: z.tuple([z.literal(version)]),
			}),
		]),
	}).parse(await request("GET", trackPath));
	z.object({ id: z.literal(edit.id) }).parse(
		await request("POST", `${current}:commit`),
	);
}

async function submitOnce(
	host: Distribution,
	operation: { mutationId: string; requestDigest: string },
	send: () => Promise<void>,
) {
	const { mutationId, requestDigest } = operation;
	if (
		(await host.mutationJournal.inspect?.(operation))?.status === "acknowledged"
	)
		return;
	if ((await host.mutationJournal.claim(operation)).status !== "claimed")
		throw new Error("Inspect the previous submission before retrying.");
	try {
		await send();
		await host.mutationJournal.acknowledge(mutationId, requestDigest);
	} catch {
		await host.mutationJournal.uncertain(mutationId, requestDigest);
		throw new Error("Unconfirmed store submission.");
	}
}
export async function publishNative(
	target: z.infer<typeof distributionTarget>,
	release: MachineRelease,
	host: Distribution,
) {
	if (
		host.environment !== "candidate" ||
		host.mutationJournal.persistence !== "durable-cas"
	)
		throw new Error("Distribution requires a durable candidate target.");
	if (target.type === "testflight-build") {
		const { selection } = target;
		const { spec, entry } = release.app;
		if (
			!host.appleBuild ||
			spec.kind !== "ios" ||
			spec.version !== selection.marketingVersion ||
			release.fence < 1n
		)
			throw new Error("TestFlight requires an authorized matching release.");
		const result = await reconcileAppleBuild(
			selection,
			{
				...host.appleBuild,
				camp: host.camp,
				environment: host.environment,
				http: host.http,
				credentials: host.credentials,
				signal: release.signal,
				write: release.write,
			},
			selection.mode === "upload" ? entry : undefined,
		);
		if (result.state === "blocked") throw new Error(result.reason);
		return result.state === "available";
	}
	if (target.type === "desktop-update")
		return applyDesktopUpdate(target, release, undefined, host.desktopTrust);
	if (target.type === "desktop-feed")
		return publishDesktop(
			target,
			release,
			host.credentials,
			host.camp,
			host.desktopTrust,
		);
	if (target.type === "google-play" && target.review) {
		if (!host.play)
			throw new Error(
				"Reviewed Play delivery requires an authorized controller.",
			);
		const { review, ...base } = target;
		const result = await publishPlayVersion({ ...base, ...review }, release, {
			...host,
			...host.play,
		});
		if (result === "blocked" || result === "uncertain")
			throw new Error(`Play delivery ${result}.`);
		return result === "available";
	}
	const ios = target.type === "testflight";
	const { spec, entry } = release.app;
	if (
		spec.kind !== (ios ? "ios" : "android") ||
		entry[0] !== 80 ||
		entry[1] !== 75 ||
		entry[2] !== 3 ||
		entry[3] !== 4
	)
		throw new Error("Expected a native store archive.");
	const ref = ios
		? [target.appId, spec.version, target.build]
		: [target.packageName, target.track, target.versionCode];
	const mutationId = JSON.stringify([
		"cd.distribution/v1",
		target.type,
		...ref,
	]);
	const requestDigest = sha256Digest(
		Buffer.from(JSON.stringify([mutationId, release.owner, release.freight])),
	);
	const operation = { mutationId, requestDigest };
	const receipt = await host.mutationJournal.inspect?.(operation);
	const { token } = await host.credentials.resolve(
		target.credentialRef,
		`cd-realize:${host.camp}`,
	);
	if (!token || /[\r\n]/u.test(token))
		throw new Error("A scoped store credential is required.");
	const request = storeRequest(ios ? apple : play, token, host, release);
	if (ios) {
		const observed = await readTestFlight(
			target,
			release,
			request,
			async (path, build) => {
				const group = {
					mutationId: JSON.stringify([
						"cd.testflight-group/v1",
						target.appId,
						target.internalGroup,
						build,
					]),
					requestDigest,
				};
				await submitOnce(host, group, async () => {
					await request("POST", path, {
						data: [{ type: "builds", id: build }],
					});
				});
			},
		);
		if (observed !== "absent") return observed === "available";
	} else if (receipt?.status === "acknowledged") {
		const generated = await request(
			"GET",
			`/androidpublisher/v3/applications/${target.packageName}/generatedApks/${target.versionCode}`,
		);
		return z
			.object({ generatedApks: z.array(z.object({})).min(1) })
			.safeParse(generated).success;
	}
	if (!release.write || receipt?.status === "acknowledged") return false;
	await submitOnce(host, operation, async () => {
		if (ios)
			await sendTestFlight(
				target,
				release,
				request,
				ociLatin1Transport(host.http),
			);
		else await sendPlay(target, release, request);
	});
	return false;
}

export async function publishPlayVersion(
	target: PlayVersionTarget,
	release: MachineRelease,
	host: Distribution & PlayBindings,
) {
	if (host.environment !== "candidate" || host.lease.campId !== host.camp)
		return "blocked";
	return reconcilePlayVersion(target, release, host, async (credentialRef) => {
		const { token } = await host.credentials.resolve(
			credentialRef,
			`cd-realize:${host.camp}`,
		);
		if (!token || /[\r\n]/u.test(token))
			throw new Error("A scoped store credential is required.");
		return storeRequest(play, token, host, release);
	});
}
