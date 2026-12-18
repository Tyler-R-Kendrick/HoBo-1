import { sha256Digest } from "@hobo/cd-core/artifacts";
import { guardTransport, type HttpTransport } from "@hobo-labs/core";
import { z } from "zod";
import type { MachineRelease } from "./cd-machine.js";
import type { StoreRequest } from "./cd-native.js";

const id = z.string().regex(/^[A-Za-z0-9-]{1,96}$/u);
const version = z.string().regex(/^\d+(?:\.\d+){0,2}$/u);
export const testFlightFields = {
	id,
	version,
	uploadHosts: z
		.array(z.string().regex(/^[a-z0-9.-]+\.(?:apple|icloud)\.com$/u))
		.min(1),
	credentialRef: z.string().regex(/^owner:\/\/[a-zA-Z0-9_-]+$/u),
};
export const testFlightTarget = z.strictObject({
	type: z.literal("testflight"),
	appId: z.string().regex(/^\d+$/u),
	build: version,
	internalGroup: id,
	uploadHosts: testFlightFields.uploadHosts,
	credentialRef: testFlightFields.credentialRef,
});
type Target = z.infer<typeof testFlightTarget>;
const uploadPart = z.object({
	url: z.string().url(),
	method: z.literal("PUT"),
	offset: z.number().int().nonnegative(),
	length: z.number().int().positive(),
	requestHeaders: z.array(z.object({ name: z.string(), value: z.string() })),
});
const reservation = z.object({
	data: z.object({
		id,
		type: z.literal("buildUploadFiles"),
		attributes: z.object({ uploadOperations: z.array(uploadPart).min(1) }),
	}),
});
const related = z.object({ data: z.object({ id }).nullable() });
export const testFlightUploads = z.object({
	data: z
		.array(
			z.object({
				id,
				attributes: z.object({
					platform: z.literal("IOS"),
					cfBundleVersion: version,
					cfBundleShortVersionString: version,
					state: z.object({
						state: z.enum([
							"AWAITING_UPLOAD",
							"PROCESSING",
							"FAILED",
							"COMPLETE",
						]),
					}),
				}),
				relationships: z
					.object({ assetFile: related.optional(), build: related.optional() })
					.optional(),
			}),
		)
		.max(1),
});
export async function groupPath(
	target: Pick<Target, "internalGroup" | "appId">,
	request: StoreRequest,
) {
	const path = `/v1/betaGroups/${target.internalGroup}`;
	z.object({
		data: z.object({
			id: z.literal(target.internalGroup),
			attributes: z.object({ isInternalGroup: z.literal(true) }),
			relationships: z.object({
				app: z.object({ data: z.object({ id: z.literal(target.appId) }) }),
			}),
		}),
	}).parse(await request("GET", `${path}?include=app`));
	return `${path}/relationships/builds`;
}

export async function verifyTestFlightFile(
	request: StoreRequest,
	file: string,
	entry: Uint8Array,
) {
	const hash = sha256Digest(entry).slice(7);
	z.object({
		data: z.object({
			id: z.literal(file),
			attributes: z.object({
				fileSize: z.literal(entry.length),
				sourceFileChecksums: z.object({
					file: z.object({
						algorithm: z.literal("SHA_256"),
						hash: z.literal(hash),
					}),
				}),
			}),
		}),
	}).parse(await request("GET", `/v1/buildUploadFiles/${file}`));
}

export async function readTestFlight(
	target: Target,
	release: MachineRelease,
	request: StoreRequest,
	assign: (path: string, build: string) => Promise<void>,
) {
	const short = version.parse(release.app.spec.version);
	const params = new URLSearchParams({
		"filter[cfBundleVersion]": target.build,
		"filter[cfBundleShortVersionString]": short,
		"filter[platform]": "IOS",
		include: "build,assetFile",
	});
	const [record] = testFlightUploads.parse(
		await request(
			"GET",
			`/v1/apps/${target.appId}/buildUploads?${params.toString()}`,
		),
	).data;
	if (!record) return "absent";
	const attributes = record.attributes;
	if (
		attributes.cfBundleVersion !== target.build ||
		attributes.cfBundleShortVersionString !== short ||
		attributes.state.state === "FAILED"
	)
		throw new Error("Build failed or belongs to another release.");
	if (attributes.state.state !== "COMPLETE") return "pending";
	const file = record.relationships?.assetFile?.data?.id;
	const build = record.relationships?.build?.data?.id;
	if (!file || !build) return "pending";
	await verifyTestFlightFile(request, file, release.app.entry);
	const buildState = z
		.object({
			data: z.object({
				id: z.literal(build),
				attributes: z.object({
					processingState: z.string(),
					expired: z.boolean(),
				}),
			}),
		})
		.parse(await request("GET", `/v1/builds/${build}`)).data.attributes;
	if (
		buildState.expired ||
		["FAILED", "INVALID"].includes(buildState.processingState)
	)
		throw new Error("Build is unavailable.");
	if (buildState.processingState !== "VALID") return "pending";
	const members = await groupPath(target, request);
	const list = z
		.object({
			data: z.array(z.object({ type: z.literal("builds"), id })),
			links: z.object({ next: z.string().nullish() }).optional(),
		})
		.parse(await request("GET", `${members}?limit=200`));
	if (list.data.some((r) => r.id === build)) return "available";
	if (list.links?.next)
		throw new Error("Incomplete group membership evidence.");
	if (release.write) await assign(members, build);
	return "pending";
}

export async function sendTestFlight(
	target: Target,
	release: {
		app: { spec: { version: string; entry: string }; entry: Uint8Array };
		signal: AbortSignal;
	},
	request: StoreRequest,
	bytes: HttpTransport,
) {
	const { spec, entry } = release.app;
	await groupPath(target, request);
	const upload = z
		.object({ data: z.object({ id, type: z.literal("buildUploads") }) })
		.parse(
			await request("POST", "/v1/buildUploads", {
				data: {
					type: "buildUploads",
					attributes: {
						platform: "IOS",
						cfBundleVersion: target.build,
						cfBundleShortVersionString: version.parse(spec.version),
					},
					relationships: { app: { data: { type: "apps", id: target.appId } } },
				},
			}),
		);
	const file = reservation.parse(
		await request("POST", "/v1/buildUploadFiles", {
			data: {
				type: "buildUploadFiles",
				attributes: {
					assetType: "ASSET",
					uti: "com.apple.ipa",
					fileName: spec.entry.split("/").at(-1) ?? "",
					fileSize: entry.length,
				},
				relationships: {
					buildUpload: { data: { type: "buildUploads", id: upload.data.id } },
				},
			},
		}),
	).data;
	const transport = guardTransport(bytes, {
		allowedHosts: target.uploadHosts,
		allowedPathPrefixes: ["/"],
		maxTimeoutMs: 120000,
		maxResponseBytes: 65536,
	});
	let end = 0;
	const operations = file.attributes.uploadOperations.sort(
		(a, b) => a.offset - b.offset,
	);
	for (const part of operations) {
		const url = new URL(part.url);
		if (
			part.offset !== end ||
			!target.uploadHosts.includes(url.hostname) ||
			url.protocol !== "https:" ||
			url.port ||
			url.username ||
			url.password ||
			url.hash ||
			part.requestHeaders.some(
				(h) =>
					!/^[a-z0-9-]+$/iu.test(h.name) ||
					/^(?:authorization|cookie|host|proxy-authorization|transfer-encoding)$/iu.test(
						h.name,
					) ||
					/[\r\n]/u.test(h.value),
			)
		)
			throw new Error("Invalid upload plan.");
		end += part.length;
	}
	if (end !== entry.length) throw new Error("Incomplete upload plan.");
	for (const part of operations) {
		release.signal.throwIfAborted();
		const response = await transport({
			method: part.method,
			url: part.url,
			headers: Object.fromEntries(
				part.requestHeaders.map((h) => [h.name, h.value]),
			),
			body: Buffer.from(
				entry.subarray(part.offset, part.offset + part.length),
			).toString("latin1"),
			timeoutMs: 120000,
			maxResponseBytes: 65536,
		});
		if (response.status < 200 || response.status >= 300)
			throw new Error("IPA transfer failed.");
	}
	await request("PATCH", `/v1/buildUploadFiles/${file.id}`, {
		data: {
			id: file.id,
			type: "buildUploadFiles",
			attributes: {
				uploaded: true,
				sourceFileChecksums: {
					file: { algorithm: "SHA_256", hash: sha256Digest(entry).slice(7) },
				},
			},
		},
	});
	return { uploadId: upload.data.id, fileId: file.id };
}
