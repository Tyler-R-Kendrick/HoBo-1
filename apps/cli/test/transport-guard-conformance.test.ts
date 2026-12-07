import { guardedAwsTransport } from "@hobo/cloud-aws";
import { guardedAzureTransport } from "@hobo/cloud-azure";
import { guardedCloudflareTransport } from "@hobo/cloud-cloudflare";
import {
	guardedDigitalOceanTransport,
	guardedFunctionsTransport,
	guardedSpacesTransport,
} from "@hobo/cloud-digitalocean";
import { guardedGcpTransport } from "@hobo/cloud-gcp";
import {
	guardedHetznerTransport,
	guardedHetznerUnifiedApiTransport,
	guardedObjectStorageTransport,
} from "@hobo/cloud-hetzner";
import { guardedHostingerTransport } from "@hobo/cloud-hostinger";
import { guardedKubernetesTransport } from "@hobo/cloud-kubernetes";
import type {
	HttpTransport,
	TransportGuardErrorCode,
	TransportRequest,
} from "@hobo/core";
import { describe, expect, it } from "vitest";

function spyInner() {
	let calls = 0;
	return {
		transport: async () => {
			calls += 1;
			return { status: 200, headers: {}, body: "{}" };
		},
		reached: () => calls,
	};
}

interface GuardCase {
	readonly label: string;
	readonly wrap: (inner: HttpTransport) => HttpTransport;

	readonly allowed: string;

	readonly foreignHost: string;

	readonly foreignPath: string | undefined;
	readonly maxTimeoutMs: number;
	readonly maxResponseBytes: number;
}

const CASES: readonly GuardCase[] = [
	{
		label: "aws (us-east-1)",
		wrap: (inner) => guardedAwsTransport(inner, "us-east-1"),
		allowed: "https://s3.us-east-1.amazonaws.com/hobo-bucket",
		foreignHost: "https://s3.evil.example.com/hobo-bucket",

		foreignPath: undefined,
		maxTimeoutMs: 15_000,
		maxResponseBytes: 512 * 1024,
	},
	{
		label: "azure (ARM)",
		wrap: (inner) => guardedAzureTransport(inner),
		allowed:
			"https://management.azure.com/subscriptions/3fa85f64-5717-4562-b3fc-2c963f66afa6/resourceGroups/rg",
		foreignHost:
			"https://management.azure.example.com/subscriptions/3fa85f64/resourceGroups/rg",
		foreignPath: "https://management.azure.com/providers/Microsoft.Test",
		maxTimeoutMs: 30_000,
		maxResponseBytes: 512 * 1024,
	},
	{
		label: "gcp (cloudStorage)",
		wrap: (inner) => guardedGcpTransport(inner, "cloudStorage"),
		allowed: "https://storage.googleapis.com/storage/v1/b/hobo-assets",
		foreignHost: "https://compute.googleapis.com/storage/v1/b/hobo-assets",
		foreignPath: "https://storage.googleapis.com/v1/projects/p/topics/t",
		maxTimeoutMs: 20_000,
		maxResponseBytes: 512 * 1024,
	},
	{
		label: "cloudflare (v4)",
		wrap: (inner) => guardedCloudflareTransport(inner),
		allowed: "https://api.cloudflare.com/client/v4/accounts/acct/r2/buckets",
		foreignHost: "https://api.cloudflare.example.com/client/v4/accounts/acct",
		foreignPath: "https://api.cloudflare.com/internal/v4/accounts/acct",
		maxTimeoutMs: 15_000,
		maxResponseBytes: 512 * 1024,
	},
	{
		label: "digitalocean (v2)",
		wrap: (inner) => guardedDigitalOceanTransport(inner),
		allowed: "https://api.digitalocean.com/v2/databases",
		foreignHost: "https://api.digitalocean.example.com/v2/databases",
		foreignPath: "https://api.digitalocean.com/v1/databases",
		maxTimeoutMs: 20_000,
		maxResponseBytes: 512 * 1024,
	},
	{
		label: "hetzner (cloud api)",
		wrap: (inner) => guardedHetznerTransport(inner),
		allowed: "https://api.hetzner.cloud/v1/servers",

		foreignHost: "https://fsn1.your-objectstorage.com/v1/servers",
		foreignPath: "https://api.hetzner.cloud/v2/servers",
		maxTimeoutMs: 20_000,
		maxResponseBytes: 512 * 1024,
	},
	{
		label: "digitalocean (functions namespace)",
		wrap: (inner) =>
			guardedFunctionsTransport(inner, "faas-nyc1-2ef2e6cc.doserverless.co"),
		allowed:
			"https://faas-nyc1-2ef2e6cc.doserverless.co/api/v1/namespaces/fn-1/actions/greet",
		foreignHost:
			"https://faas-lon1-9999aaaa.doserverless.co/api/v1/namespaces/fn-1/actions/greet",
		foreignPath:
			"https://faas-nyc1-2ef2e6cc.doserverless.co/api/v1/activations",
		maxTimeoutMs: 20_000,
		maxResponseBytes: 512 * 1024,
	},
	{
		label: "hetzner (unified api)",
		wrap: (inner) => guardedHetznerUnifiedApiTransport(inner),
		allowed: "https://api.hetzner.com/v1/storage_boxes",
		foreignHost: "https://api.hetzner.cloud/v1/storage_boxes",
		foreignPath: "https://api.hetzner.com/v1/servers",
		maxTimeoutMs: 20_000,
		maxResponseBytes: 512 * 1024,
	},
	{
		label: "hostinger (vps + dns + hosting)",
		wrap: (inner) => guardedHostingerTransport(inner),
		allowed: "https://developers.hostinger.com/api/vps/v1/virtual-machines",
		foreignHost:
			"https://developers.hostinger.example.com/api/vps/v1/virtual-machines",

		foreignPath: "https://developers.hostinger.com/api/billing/v1/orders",
		maxTimeoutMs: 20_000,
		maxResponseBytes: 512 * 1024,
	},
	{
		label: "digitalocean spaces (s3)",
		wrap: (inner) => guardedSpacesTransport(inner, "nyc3"),
		allowed: "https://nyc3.digitaloceanspaces.com/hobo-assets",
		foreignHost: "https://ams3.digitaloceanspaces.com/hobo-assets",

		foreignPath: undefined,
		maxTimeoutMs: 20_000,
		maxResponseBytes: 512 * 1024,
	},
	{
		label: "hetzner object storage (s3)",
		wrap: (inner) => guardedObjectStorageTransport(inner, "fsn1"),
		allowed: "https://fsn1.your-objectstorage.com/hobo-assets",
		foreignHost: "https://hel1.your-objectstorage.com/hobo-assets",
		foreignPath: undefined,
		maxTimeoutMs: 20_000,
		maxResponseBytes: 512 * 1024,
	},
	{
		label: "kubernetes (apiserver)",
		wrap: (inner) =>
			guardedKubernetesTransport(inner, "https://cluster.example:6443"),
		allowed: "https://cluster.example:6443/api/v1/namespaces/shop/services",
		foreignHost: "https://other.example:6443/api/v1/namespaces/shop/services",
		foreignPath:
			"https://cluster.example:6443/apis/rbac.authorization.k8s.io/v1/clusterroles",
		maxTimeoutMs: 30_000,
		maxResponseBytes: 512 * 1024,
	},
];

async function expectRefusal(
	call: Promise<unknown>,
	code: TransportGuardErrorCode,
	messageFragment: RegExp,
): Promise<void> {
	const error = await call.then(
		() => undefined,
		(reason: Error) => reason,
	);
	expect(error, "guarded call resolved instead of refusing").toBeInstanceOf(
		Error,
	);
	// SAFETY: assertion required at this I/O or test boundary.
	const thrown = error as Error & { code?: unknown };
	expect(thrown.name).toBe("TransportGuardError");
	expect(thrown.code).toBe(code);
	expect(thrown.message).toMatch(messageFragment);
}

function request(
	url: string,
	overrides: Partial<TransportRequest> = {},
): TransportRequest {
	return {
		method: "GET",
		url,
		headers: { authorization: "Bearer never-leaves-the-guard" },
		timeoutMs: 1_000,
		maxResponseBytes: 1_024,
		...overrides,
	};
}

describe.each(CASES)("$label transport guard", (guard) => {
	it("admits the policy's own host and path, so the refusals below mean something", async () => {
		const inner = spyInner();
		const guarded = guard.wrap(inner.transport);
		await expect(guarded(request(guard.allowed))).resolves.toMatchObject({
			status: 200,
		});
		expect(inner.reached()).toBe(1);
	});

	it("refuses plain http, and never sends", async () => {
		const inner = spyInner();
		const guarded = guard.wrap(inner.transport);
		await expectRefusal(
			guarded(request(guard.allowed.replace("https://", "http://"))),
			"TRANSPORT_SCHEME_FORBIDDEN",
			/must use https, got http/u,
		);
		expect(inner.reached()).toBe(0);
	});

	it("refuses a host the policy does not name, and never sends", async () => {
		const inner = spyInner();
		const guarded = guard.wrap(inner.transport);
		await expectRefusal(
			guarded(request(guard.foreignHost)),
			"TRANSPORT_HOST_FORBIDDEN",
			/is not exactly one of the allowlisted provider hosts/u,
		);
		expect(inner.reached()).toBe(0);
	});

	it("refuses a path outside the allowlisted prefixes, and never sends", async () => {
		const foreignPath = guard.foreignPath;
		if (foreignPath === undefined) {
			const inner = spyInner();
			const guarded = guard.wrap(inner.transport);
			await expect(guarded(request(guard.allowed))).resolves.toMatchObject({
				status: 200,
			});
			expect(inner.reached()).toBe(1);
			return;
		}
		const inner = spyInner();
		const guarded = guard.wrap(inner.transport);
		await expectRefusal(
			guarded(request(foreignPath)),
			"TRANSPORT_PATH_FORBIDDEN",
			/is outside the allowlisted prefixes/u,
		);
		expect(inner.reached()).toBe(0);
	});

	it("refuses an over-budget timeout rather than clamping it", async () => {
		const inner = spyInner();
		const guarded = guard.wrap(inner.transport);
		await expectRefusal(
			guarded(request(guard.allowed, { timeoutMs: guard.maxTimeoutMs + 1 })),
			"TRANSPORT_TIMEOUT_EXCEEDED",
			new RegExp(
				`request timeoutMs ${guard.maxTimeoutMs + 1} exceeds the policy cap of ${guard.maxTimeoutMs}`,
				"u",
			),
		);
		expect(inner.reached()).toBe(0);
	});

	it("refuses an over-budget response cap rather than clamping it", async () => {
		const inner = spyInner();
		const guarded = guard.wrap(inner.transport);
		await expectRefusal(
			guarded(
				request(guard.allowed, {
					maxResponseBytes: guard.maxResponseBytes + 1,
				}),
			),
			"TRANSPORT_BODY_TOO_LARGE",
			new RegExp(
				`request maxResponseBytes ${guard.maxResponseBytes + 1} exceeds the policy cap of ${guard.maxResponseBytes}`,
				"u",
			),
		);
		expect(inner.reached()).toBe(0);
	});
});
