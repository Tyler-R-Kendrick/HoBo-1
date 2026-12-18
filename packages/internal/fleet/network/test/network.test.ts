import { parseTenantId } from "@hobo/core";
import { describe, expect, it } from "vitest";
import pact from "../contracts/managed-dns.pact.json" with { type: "json" };
import {
	assertLocalNamedEndpointBackend,
	createBillingAggregator,
	createMemoryDnsProvider,
	createPublicDnsManager,
	parseConnectivityConfig,
} from "../src/index.js";

describe("independently supplied network providers", () => {
	it("preserves custom DNS and overlay ids", () => {
		const config = parseConnectivityConfig({
			overlay: { provider: "campus-mesh" },
			dns: { public: { provider: "lab-dns" } },
		});
		expect(config.overlay.provider).toBe("campus-mesh");
		expect(config.dns.public.provider).toBe("lab-dns");
	});
	it("reconciles through an injected provider only for explicitly trusted gateways", async () => {
		const applied: string[] = [];
		const provider = {
			kind: "lab-dns",
			async upsert() {
				applied.push("upsert");
			},
			async remove() {},
			async list() {
				return [];
			},
		};
		const config = {
			managedBy: "hobo",
			provider: provider.kind,
			zone: "lab.test",
		} as const;
		const input = {
			tenantId: parseTenantId("lab"),
			hostname: "service.lab.test",
			gatewayHostname: "edge.gateway.test",
		};
		await expect(
			createPublicDnsManager({ config, provider }).reconcileEntrypoint(input),
		).rejects.toThrow("authenticated gateway");
		const manager = createPublicDnsManager({
			config: { ...config, allowedGatewaySuffixes: [".gateway.test"] },
			provider,
		});
		expect(await manager.reconcileEntrypoint(input)).toMatchObject({
			applied: true,
			suggested: { content: input.gatewayHostname },
		});
		expect(applied).toEqual(["upsert"]);
	});
});

describe("managed DNS contract", () => {
	it.each(pact.interactions)("$description", async ({ request, response }) => {
		const {
			tenantId,
			zone,
			hostname,
			gatewayHostname,
			allowedGatewaySuffixes,
		} = request.contents.content;
		const provider = createMemoryDnsProvider();
		const manager = createPublicDnsManager({
			config: {
				managedBy: "hobo",
				provider: provider.kind,
				zone,
				allowedGatewaySuffixes,
			},
			provider,
		});
		const tenant = parseTenantId(tenantId);
		const actual = await manager.reconcileEntrypoint({
			tenantId: tenant,
			hostname,
			gatewayHostname,
		});
		expect(actual).toEqual(response[0]?.contents.content);
		expect(await provider.list(tenant, zone)).toEqual([actual.suggested]);
		expect(await provider.list(parseTenantId("another-tenant"), zone)).toEqual(
			[],
		);
	});
});

describe("local air-gap", () => {
	const local = (resourceEnv?: string) => {
		const request: Parameters<typeof assertLocalNamedEndpointBackend>[0] = {
			mode: "local",
			backendUrl: "http://127.0.0.1:3000",
		};
		return assertLocalNamedEndpointBackend(
			resourceEnv === undefined ? request : { ...request, resourceEnv },
		);
	};

	it("binds a loopback backend for a local or unstated env", () => {
		expect(local().ok).toBe(true);
		expect(local("local").ok).toBe(true);
		expect(local("local-dev").ok).toBe(true);
	});

	it("refuses a resource whose env it does not recognise", () => {
		expect(local("prdo")).toMatchObject({
			ok: false,
			code: "local-airgap-env",
		});
		expect(local("production")).toMatchObject({
			ok: false,
			code: "local-airgap-env",
		});
	});
});

describe("billing quantity admission", () => {
	const tenantId = parseTenantId("acme");
	const period = {
		tenantId,
		periodStart: "2026-01-01",
		periodEnd: "2026-01-31",
	};
	const heartbeat = (quantity: number) => ({
		tenantId,
		eventType: "tunnel.heartbeat" as const,
		resource: "j1",
		quantity,
		unit: "tick",
		timestamp: "2026-01-15T00:00:00.000Z",
	});

	it.each([0.5, -1, Number.NaN, Number.POSITIVE_INFINITY])(
		"refuses a %s quantity at emit and still bills the period",
		async (quantity) => {
			const aggregator = createBillingAggregator();
			await aggregator.emit(heartbeat(2));
			await expect(
				Promise.resolve().then(() => aggregator.emit(heartbeat(quantity))),
			).rejects.toThrow("billing:");
			expect(aggregator.closePeriod(period).total).toBe(2);
		},
	);
});

describe("billing invoice identity", () => {
	const tenantId = parseTenantId("acme");
	const january = {
		tenantId,
		periodStart: "2026-01-01",
		periodEnd: "2026-01-31",
	};
	const february = {
		tenantId,
		periodStart: "2026-02-01",
		periodEnd: "2026-02-28",
	};
	async function closedBy(
		period: typeof january,
		timestamp: string,
	): Promise<string> {
		const aggregator = createBillingAggregator();
		await aggregator.emit({
			tenantId,
			eventType: "tunnel.heartbeat",
			resource: "j1",
			quantity: 1,
			unit: "tick",
			timestamp,
		});
		return aggregator.closePeriod(period).invoiceId;
	}

	it("names each period's invoice the same way across restarts and differently from other periods", async () => {
		const januaryId = await closedBy(january, "2026-01-15T00:00:00.000Z");
		const februaryId = await closedBy(february, "2026-02-15T00:00:00.000Z");
		expect(februaryId).not.toBe(januaryId);
		expect(await closedBy(january, "2026-01-20T00:00:00.000Z")).toBe(januaryId);
	});
});
