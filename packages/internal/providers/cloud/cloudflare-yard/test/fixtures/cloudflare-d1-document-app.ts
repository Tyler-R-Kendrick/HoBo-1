import {
	DocumentRecordAccessDenied,
	encodeRecordKey,
	parseCanonicalRecord,
	parseDatasetSchema,
	upsertMutation,
} from "@hobo/data-core";
import {
	type CloudflareD1DocumentDatabase,
	createCloudflareD1DocumentExecutor,
	createCloudflareD1DocumentScope,
} from "../../src/cloudflare-d1-document.js";

export default {
	async fetch(_request: Request, env: { DB: CloudflareD1DocumentDatabase }) {
		let allowed = true;
		const executor = createCloudflareD1DocumentExecutor({
			database: env.DB,
			maxInFlight: 2,
			timeoutMs: 5000,
			verify: (claim) => allowed && claim.database === env.DB,
		});
		await executor.initialize();
		await executor.transact([
			{ key: "first", value: "one" },
			{ key: "second", value: "two" },
		]);
		const first = await executor.get("first");
		const second = await executor.get("second");
		allowed = false;
		let denied = false;
		try {
			await executor.get("first");
		} catch (error) {
			denied =
				error instanceof Error && "code" in error && error.code === "denied";
		}
		const scope = createCloudflareD1DocumentScope({
			graph: {
				bindleName: "shop",
				applicationName: "web",
				resources: {
					web: {
						name: "web",
						kind: "web",
						declaredAllow: [],
						dependsOn: ["data"],
					},
					records: {
						name: "records",
						kind: "data",
						declaredAllow: ["read", "write"],
						dependsOn: [],
					},
				},
				edges: [{ from: "web", to: "records" }],
			},
			resourceName: "records",
			database: env.DB,
			maxInFlight: 2,
			timeoutMs: 5000,
			verifyStorage: (claim) => claim.database === env.DB,
			verifyRecords: (claim) =>
				claim.database === env.DB &&
				claim.grant.resourceName === "records" &&
				claim.request.keys.every((key) => key.tenant === "tenant-a"),
		});
		await scope.initialize();
		const schema = parseDatasetSchema({
			name: "orders",
			version: 1,
			fields: [{ name: "id", type: "string", nullable: false }],
			keyFields: ["id"],
			open: false,
		});
		await scope.datasets.ensureDataset(schema);
		const record = parseCanonicalRecord(schema, { id: "one" });
		const key = encodeRecordKey(schema, record);
		await scope.records.write({
			dataset: "orders",
			mutations: [upsertMutation("tenant-a", key, record)],
		});
		const scoped = await scope.records.read({
			dataset: "orders",
			tenant: "tenant-a",
			key,
		});
		let outsideDenied = false;
		try {
			await scope.records.read({ dataset: "orders", tenant: "tenant-b", key });
		} catch (error) {
			outsideDenied = error instanceof DocumentRecordAccessDenied;
		}
		scope.revoke();
		let revoked = false;
		try {
			await scope.records.read({ dataset: "orders", tenant: "tenant-a", key });
		} catch (error) {
			revoked = error instanceof DocumentRecordAccessDenied;
		}
		return Response.json({
			first,
			second,
			denied,
			scoped,
			outsideDenied,
			revoked,
		});
	},
};
