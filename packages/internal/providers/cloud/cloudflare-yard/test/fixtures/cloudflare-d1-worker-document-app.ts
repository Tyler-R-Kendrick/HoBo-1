import {
	encodeRecordKey,
	parseCanonicalRecord,
	parseDatasetSchema,
} from "@hobo/data-core";
import { createCloudflareD1DocumentWorkerHost } from "../../src/cloudflare-d1-document.js";
import {
	bindleCloudflareWorker,
	type CloudflareBindleEntrypoint,
	cloudflareBindings,
} from "../../src/cloudflare-runtime.js";

const schema = parseDatasetSchema({
	name: "orders",
	version: 1,
	fields: [{ name: "id", type: "string", nullable: false }],
	keyFields: ["id"],
	open: false,
});
const key = encodeRecordKey(
	schema,
	parseCanonicalRecord(schema, { id: "one" }),
);
const entrypoint: CloudflareBindleEntrypoint = (context) => async () => {
	const data = cloudflareBindings(context).data("records");
	await data.initialize();
	return Response.json(
		await data.records.read({ dataset: "orders", tenant: "tenant-a", key }),
	);
};
export const application = {
	name: "shop",
	resources: {
		records: {
			kind: "data",
			name: "records",
			stableId: "data:records",
			declaredAllow: ["read"],
			dependsOn: [],
			annotations: [
				{
					provider: "cloudflare",
					option: "d1-document",
					config: { profile: "data.document/v1" },
				},
			],
		},
		web: {
			kind: "web",
			name: "web",
			stableId: "web:web",
			declaredAllow: [],
			dependsOn: ["data"],
			annotations: [
				{
					provider: "hobo",
					option: "session-replay",
					config: { enabled: false },
				},
			],
		},
	},
	edges: [{ from: "web", to: "records" }],
	requirements: {},
	entrypoint: (name: string) => (name === "web" ? entrypoint : undefined),
};
export default bindleCloudflareWorker(
	application,
	"web",
	createCloudflareD1DocumentWorkerHost({
		maxInFlight: 2,
		timeoutMs: 5000,
		verifyStorage: () => true,
		verifyRecords: () => true,
	}),
);
