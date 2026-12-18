import type { JsonObject } from "@bufbuild/protobuf";
import { CD_EVENTS } from "../../src/events.js";
export const ID =
	"sha256:ae0f98fdeeb128cba56de1013e09f0ee0f0e1939c05ab04da41293807b9c5a69";

export const CORPUS: readonly Readonly<{
	type: string;
	v: 1;
	data: JsonObject;
}>[] = [
	{
		type: CD_EVENTS.FreightRecorded,
		v: 1,
		data: {
			schemaVersion: "hobo.cd.freight/v1",
			freightId: ID,
			alias: "juicy-geyser",
			manifest: {
				schemaVersion: "hobo.freight-manifest/v1",
				bindle: "shop",
				declarationHash:
					"sha256:e77d7f3dc257d83b08015aa3dfff96a3539291d11e63129fc16a4d0669c33fca",
				artifacts: [
					{
						name: "api",
						kind: "ARTIFACT_KIND_WASM_COMPONENT",
						digest:
							"sha256:14c2529eb4498c5d1ffd6915d05bf58a91bdda796af59f41d480d11c099d0479",
						coordinate: "store://api",
						sizeBytes: "1024",
					},
				],
				labels: { team: "storefront" },
				subject: "FREIGHT_SUBJECT_BINDLE",
			},
			origin: "FREIGHT_ORIGIN_MANIFEST",
			recordedBy: "user:ops@acme",
			recordedAt: "2026-11-12T12:00:00.000Z",
		},
	},
	{
		type: CD_EVENTS.FreightQualified,
		v: 1,
		data: {
			freightId: ID,
			campId: "staging",
			pipeline: "shop",
			node: "staging",
			verificationId: "ver-1",
			qualifiedAt: "2026-11-12T13:00:00.000Z",
		},
	},
	{
		type: CD_EVENTS.FreightApproved,
		v: 1,
		data: {
			freightId: ID,
			campId: "prod-eu",
			approvedBy: "user:lead@acme",
			reason: "hotfix INC-12",
			decisionId: "dec-9",
			approvedAt: "2026-11-12T13:30:00.000Z",
			expiresAt: "2026-11-13T13:30:00.000Z",
		},
	},
	{
		type: CD_EVENTS.FreightYanked,
		v: 1,
		data: {
			freightId: ID,
			reason: "CVE-2026-0001",
			yankedBy: "user:sec@acme",
			yankedAt: "2026-11-12T14:00:00.000Z",
		},
	},
	{
		type: CD_EVENTS.FreightRetired,
		v: 1,
		data: {
			freightId: ID,
			reason: "retention",
			retiredAt: "2026-12-12T14:00:00.000Z",
		},
	},
];
