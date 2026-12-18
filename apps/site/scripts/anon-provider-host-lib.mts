import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../../..",
);
const HOST_ROOT = path.join(REPO_ROOT, "apps/site/.hobo-anon-hosts");
export type AnonProviderId = string;

export type AnonHostResult = {
	readonly ok: true;
	readonly providerId: AnonProviderId;
	readonly stationId: string;
	readonly endpointUrl: string;
	readonly claimUrl: string;
	readonly expiresAt: string;
	readonly anonymous: true;
	readonly temporary: true;
	readonly hostKind: "same-origin-agent";
};

function hostIdFor(providerId: string, stationId: string): string {
	const raw = `${providerId}-${stationId}`;
	const suffix = createHash("sha256").update(raw).digest("hex").slice(0, 12);
	return `${raw
		.replace(/[^a-z0-9-]+/giu, "-")
		.toLowerCase()
		.slice(0, 64)}-${suffix}`;
}

const metadataFile = (dir: string) => path.join(dir, ".hobo-host.json");

async function writeHostMetadata(
	dir: string,
	expiresAt: string,
): Promise<void> {
	await writeFile(metadataFile(dir), JSON.stringify({ expiresAt }), "utf8");
}

export async function provisionSameOriginAnonStation(input: {
	readonly providerId: AnonProviderId;
	readonly stationId: string;
	readonly origin: string;
	readonly basePath?: string;
}): Promise<AnonHostResult> {
	const base = (input.basePath ?? "/HoBo").replace(/\/$/u, "");
	const hostId = hostIdFor(input.providerId, input.stationId);
	const dir = path.join(HOST_ROOT, hostId);
	await mkdir(dir, { recursive: true });
	const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"/><title>${input.providerId} agent host</title></head>
<body data-hobo-station="${input.providerId}">
<p>${input.providerId} same-origin agent Environment Station.</p>
</body></html>`;
	await writeFile(path.join(dir, "index.html"), html, "utf8");
	const endpointUrl = `${input.origin}${base}/api/anon/host/${hostId}/`;
	const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
	await writeHostMetadata(dir, expiresAt);
	return {
		ok: true,
		providerId: input.providerId,
		stationId: input.stationId,
		endpointUrl,
		claimUrl: `${endpointUrl}#claim`,
		expiresAt,
		anonymous: true,
		temporary: true,
		hostKind: "same-origin-agent",
	};
}

export async function serveAnonHostFile(
	hostId: string,
	relPath: string,
): Promise<{ status: number; contentType: string; body: Buffer } | null> {
	if (!/^[a-z0-9-]{1,128}$/u.test(hostId)) return null;
	const safe =
		relPath.replace(/\.\./gu, "").replace(/^\/+/u, "") || "index.html";
	const hostDirectory = path.join(HOST_ROOT, hostId);
	try {
		const metadata = JSON.parse(
			await readFile(metadataFile(hostDirectory), "utf8"),
		) as {
			expiresAt?: unknown;
		};
		// oxlint-disable-next-line anti-slop/no-runtime-typeof
		if (typeof metadata.expiresAt !== "string") return null;
		const expires = Date.parse(metadata.expiresAt);
		if (!Number.isFinite(expires) || expires <= Date.now()) return null;
		const filePath = path.join(hostDirectory, safe);
		const body = await readFile(filePath);
		const contentType = safe.endsWith(".html")
			? "text/html; charset=utf-8"
			: "application/octet-stream";
		return { status: 200, contentType, body };
	} catch {
		return null;
	}
}
