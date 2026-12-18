import {
	encodeRecordKey,
	parseCanonicalRecord,
	parseDatasetSchema,
	upsertMutation,
} from "@hobo/data-core";
import { createRivetDocumentActor } from "@hobo/runtime-rivet";
import { setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { createRivetHttpDocumentApplication } from "../../src/rivet-http-document.ts";

export const documents = createRivetDocumentActor({
	actorName: "documents",
	semanticDigest: `sha256:${"d".repeat(64)}`,
	maxInFlight: 2,
	timeoutMs: 5000,
	authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
});
const client = createClient({
	endpoint: process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:1",
	token: "local-test-token",
	disableMetadataLookup: true,
});
const handle = client.documents.getOrCreate(["tenant-a", "documents"]);
const transport = {
	get: (key) => handle.get(key),
	insert: (key, value) => handle.insert(key, value),
	transact: (changes) => handle.transact(changes),
};
export const schema = parseDatasetSchema({
	name: "orders",
	version: 1,
	fields: [
		{ name: "id", type: "string", nullable: false },
		{ name: "qty", type: "int64", nullable: false },
	],
	keyFields: ["id"],
	open: false,
});
const record = parseCanonicalRecord(schema, { id: "one", qty: "3" });
const key = encodeRecordKey(schema, record);
const graph = {
	bindleName: "document-app",
	applicationName: "web",
	resources: {
		web: { kind: "web", name: "web", declaredAllow: [], dependsOn: ["data"] },
		documents: {
			kind: "data",
			name: "documents",
			declaredAllow: ["read", "write"],
			dependsOn: [],
		},
	},
	edges: [{ from: "web", to: "documents" }],
};
export const application = createRivetHttpDocumentApplication({
	actorName: "web",
	document: documents,
	graph,
	client: {
		actorName: "documents",
		actorId: "local-document",
		actorKey: ["tenant-a", "documents"],
		semanticDigest: documents.semanticDigest,
		transport,
		maxInFlight: 2,
		timeoutMs: 5000,
		verify: (claim) => claim.transport === transport,
	},
	verifyScope: (claim) =>
		claim.document === documents && claim.client.transport === transport,
	authorizeRecord: (claim) =>
		claim.request.dataset === "orders" &&
		claim.request.keys.every((item) => item.tenant === "tenant-a"),
	authorizeHttp: ({ actorKey }) => actorKey[0] === "tenant-a",
	application: (records) => async () => {
		await records.write({
			dataset: "orders",
			mutations: [upsertMutation("tenant-a", key, record)],
		});
		return Response.json(
			await records.read({ dataset: "orders", tenant: "tenant-a", key }),
		);
	},
});
export const registry = setup({
	use: { documents: documents.actor, web: application.http.actor },
	noWelcome: true,
	startEngine: false,
	shutdown: { gracePeriodMs: 2000 },
});
