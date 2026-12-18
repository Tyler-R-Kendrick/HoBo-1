import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import type { HttpTransport } from "@hobo-labs/core";
import { expect, it } from "vitest";
import type { ApplicationSpec } from "../src/cd-application.js";
import { hostedTarget, publishHosted } from "../src/cd-hosted-application.js";
import { createDurableHostingMutationJournal } from "../src/hosting-mutation-journal.js";
import { type JsonValue, parseJsonObject } from "../src/json.js";

function release(kind: ApplicationSpec["kind"], content: string) {
	const entry = Buffer.from(content);
	const spec: ApplicationSpec = {
		schemaVersion: "hobo.application/v1",
		version: "1",
		kind,
		bindle: "app",
		entry: "index.html",
		files: ["index.html"],
		platform: "portable",
		arch: "universal",
	};
	return {
		app: { spec, entry, files: new Map([[spec.entry, entry]]) },
		owner: "test",
		freight: sha256Digest(entry),
		write: true,
		fence: 1n,
		signal: new AbortController().signal,
	};
}
const site = release("static", "hello");
const json = (data: JsonValue, status = 200) => ({
	status,
	headers: {},
	body: JSON.stringify(data),
});
const binding = { credentialRef: "owner://PREVIEW", name: "site" };
async function harness(http: HttpTransport) {
	const dir = await mkdtemp(join(tmpdir(), "cd-hosting-"));
	const store = createRuntimeLocalEventStore({
		dataDir: dir,
		clock: createManualClock("2026-12-01T00:00:00Z"),
	});
	const mutationJournal = createDurableHostingMutationJournal({
		store,
		tenantId: "test",
		actor: { kind: "service", id: "operator" },
		fenceToken: 1n,
	});
	return {
		host: {
			http,
			camp: "east/preview",
			environment: "candidate",
			mutationJournal,
			credentials: {
				resolve: async (ref: string) => {
					expect(ref).toBe(binding.credentialRef);
					return {
						token: "example",
						accessKeyId: "fixture",
						secretAccessKey: "fixture",
					};
				},
			},
		},
		close: async () => {
			await store.close();
			await rm(dir, { force: true, recursive: true });
		},
	};
}

it.each(["netlify", "vercel"])(
	"checks the actual served bytes of a %s preview after creation and replay",
	async (type) => {
		let posts = 0,
			served = "hello";
		let title = "",
			meta: JsonValue = null;
		const { host, close } = await harness(async (request) => {
			const url = new URL(request.url);
			if (
				url.hostname.endsWith(".vercel.app") ||
				url.hostname.endsWith(".netlify.app")
			) {
				expect(request.headers.authorization).toBeUndefined();
				return { status: 200, headers: {}, body: served };
			}
			const deployment = {
				id: "deploy-1",
				state: "ready",
				site_id: "site-1",
				deploy_ssl_url: "https://deploy-1.netlify.app",
				title,
			};
			if (request.method === "POST") {
				posts++;
				const body = parseJsonObject(request.body ?? "{}");
				if (type === "vercel") {
					meta = body.meta ?? null;
					return json({ id: "dpl_one" });
				}
				expect(body.draft).toBe(true);
				title = url.searchParams.get("title") ?? "";
				return json({ ...deployment, title, required: [] });
			}
			if (type === "netlify") {
				if (url.pathname.endsWith("/deploys"))
					return json(posts ? [deployment] : []);
				if (url.pathname.endsWith("/deploy-1")) return json(deployment);
				return json({ id: "site-1", name: "site", account_id: "account" });
			}
			if (url.pathname.startsWith("/v9/projects/"))
				return json({ id: "prj_one", accountId: "team_one", framework: null });
			if (url.pathname === "/v7/deployments")
				return json({
					deployments: posts ? [{ uid: "dpl_one", meta }] : [],
					pagination: { next: null },
				});
			return json({
				id: "dpl_one",
				projectId: "prj_one",
				team: { id: "team_one" },
				meta,
				readyState: "READY",
				url: "test.vercel.app",
			});
		});
		try {
			const target = hostedTarget.parse(
				type === "netlify"
					? {
							...binding,
							type,
							accountId: "account",
							accountSlug: "team",
							siteId: "site-1",
						}
					: { ...binding, type, teamId: "team_one", projectId: "prj_one" },
			);
			await expect(
				publishHosted(target, site, { ...host, environment: "production" }),
			).rejects.toThrow();
			expect(posts).toBe(0);
			expect(await publishHosted(target, site, host)).toBe(true);
			expect(await publishHosted(target, site, host)).toBe(true);
			served = "changed";
			await expect(
				publishHosted(target, { ...site, write: false }, host),
			).rejects.toThrow();
			expect(posts).toBe(1);
		} finally {
			await close();
		}
	},
);

it("checks an immutable Worker and rejects conflicting source before upload", async () => {
	const worker = release("worker", "export default {};");
	let source = "export default {};";
	const { host, close } = await harness(async (request) => {
		expect(request.method).toBe("GET");
		if (request.url.endsWith("/settings"))
			return json({
				success: true,
				result: { compatibility_date: "2026-01-01", bindings: [] },
			});
		if (request.url.endsWith("/subdomain"))
			return json({ success: true, result: { enabled: false } });
		return {
			status: 200,
			headers: { "content-type": "application/javascript" },
			body: source,
		};
	});
	try {
		const target = hostedTarget.parse({
			...binding,
			type: "cloudflare",
			accountId: "example",
			compatibilityDate: "2026-01-01",
			workersDev: false,
		});
		expect(await publishHosted(target, { ...worker, write: false }, host)).toBe(
			true,
		);
		source = "altered";
		await expect(publishHosted(target, worker, host)).rejects.toThrow();
	} finally {
		await close();
	}
});

it("verifies a Lambda image in its declared ECR account without accepting a floating tag", async () => {
	const account = "123456789012",
		region = "us-east-1",
		role = `arn:aws:iam::${account}:role/app`;
	const digest = sha256Digest(Buffer.from("image"));
	const image = `${account}.dkr.ecr.${region}.amazonaws.com/shop@${digest}`;
	const releaseImage = release("oci", image);
	const name = `site-${releaseImage.freight.slice(7, 23)}`;
	const { host, close } = await harness(async (request) => {
		expect(request.method).toBe("GET");
		return json({
			Configuration: {
				FunctionName: name,
				FunctionArn: `arn:aws:lambda:${region}:${account}:function:${name}`,
				PackageType: "Image",
				Role: role,
				MemorySize: 512,
				Timeout: 30,
				Architectures: ["arm64"],
				State: "Active",
				LastUpdateStatus: "Successful",
				RevisionId: "one",
			},
			Code: { ImageUri: image, ResolvedImageUri: image },
			Concurrency: { ReservedConcurrentExecutions: 2 },
			Tags: {
				"hobo:owner": sha256Digest(Buffer.from("test")),
				"hobo:artifact": digest,
			},
		});
	});
	try {
		const target = hostedTarget.parse({
			...binding,
			type: "aws-lambda",
			region,
			executionRoleArn: role,
			memoryMb: 512,
			timeoutSeconds: 30,
			reservedConcurrency: 2,
			architecture: "arm64",
		});
		expect(
			await publishHosted(target, { ...releaseImage, write: false }, host),
		).toBe(true);
		await expect(
			publishHosted(target, release("oci", "app:latest"), host),
		).rejects.toThrow();
	} finally {
		await close();
	}
});
