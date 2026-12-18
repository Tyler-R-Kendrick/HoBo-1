import {
	type CorpusBaseline,
	createCorpusBaseline,
	type EventBody,
	type EventEvolutionContract,
	type EventFieldSpec,
	eventSchema,
	stringField,
	stringsField,
} from "@hobo/data-events";
import { CD_EVENTS } from "../events.js";
import {
	canonicalJson,
	isFlag,
	isJsonObject,
	isNumber,
	isText,
	toJsonValue,
} from "./json.js";

import { setV1Corpus } from "./v1-corpus.js";

const OPTIONAL = { required: false } as const;

const SET_FIELDS: readonly EventFieldSpec[] = [
	stringField("schemaVersion", 1),
	stringField("setId", 2),
	stringField("tenant", 3),
	stringField("environment", 4, OPTIONAL),
	stringField("campId", 5),
	stringField("freightId", 6, OPTIONAL),
	stringField("planHash", 7),
	stringField("contentHash", 8),
	stringField("predecessorSetId", 9, OPTIONAL),
	stringField("gateDecisionId", 10),
	stringField("origin", 11),
	stringField("resolvedSetDigest", 12),
	stringField("resolvedSetBytes", 13),
	stringField("createdAt", 14),
];

const DELTA_FIELDS: readonly EventFieldSpec[] = [
	stringField("schemaVersion", 1),
	stringField("deltaId", 2),
	stringField("campId", 3),
	stringField("baseSetId", 4, OPTIONAL),
	stringField("freightId", 5, OPTIONAL),
	stringsField("changes", 6, OPTIONAL),
	stringsField("infrastructureDiff", 7, OPTIONAL),
	stringField("openedBy", 8, OPTIONAL),
	{ name: "proposal", tag: 9, type: "bool", required: false },
	stringField("openedAt", 10, OPTIONAL),
	stringField("intent", 11),
];

const DECISION_FIELDS: readonly EventFieldSpec[] = [
	stringField("deltaId", 1),
	stringField("setId", 2, OPTIONAL),
	stringField("gateDecisionId", 3, OPTIONAL),
	stringsField("reasons", 4, OPTIONAL),
	stringField("decidedAt", 5, OPTIONAL),
];

function v1(
	type: string,
	fields: readonly EventFieldSpec[],
): EventEvolutionContract {
	return Object.freeze({
		type,
		currentVersion: 1,
		schemas: Object.freeze([eventSchema(type, 1, fields)]),
		upcasters: Object.freeze([]),
		goldenCorpus: Object.freeze(
			setV1Corpus.filter((entry) => entry.type === type),
		),
	});
}

export const SET_EVENT_CONTRACTS: readonly EventEvolutionContract[] =
	Object.freeze([
		v1(CD_EVENTS.SetCreated, SET_FIELDS),
		v1(CD_EVENTS.DeltaOpened, DELTA_FIELDS),
		v1(CD_EVENTS.DeltaUpdated, DELTA_FIELDS),
		v1(CD_EVENTS.DeltaApplied, DECISION_FIELDS),
		v1(CD_EVENTS.DeltaRejected, DECISION_FIELDS),
	]);

export function setsCorpusBaseline(): CorpusBaseline {
	return createCorpusBaseline(
		SET_EVENT_CONTRACTS.flatMap((contract) => contract.goldenCorpus),
	);
}

const REPEATED_MESSAGES: ReadonlySet<string> = new Set([
	"changes",
	"infrastructureDiff",
	"reasons",
]);

export function toCorpusBody<T>(_type: string, data: T): EventBody {
	const document = toJsonValue(data);
	if (!isJsonObject(document)) return {};
	const entries: [string, EventBody[string]][] = [];
	for (const [key, value] of Object.entries(document)) {
		if (REPEATED_MESSAGES.has(key) && Array.isArray(value)) {
			entries.push([key, value.map((item) => canonicalJson(item))]);
		} else if (isText(value) || isFlag(value) || isNumber(value)) {
			entries.push([key, value]);
		} else {
			entries.push([key, canonicalJson(value)]);
		}
	}
	return Object.fromEntries(entries);
}
