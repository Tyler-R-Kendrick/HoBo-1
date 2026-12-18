import { parseDigest } from "@hobo/cd-core/artifacts";
import { parseRelease, releaseId } from "@hobo/cd-core/freight";
import {
	isReleaseHistory,
	RELEASE_ACTION_REASONS,
	RELEASE_ROLLOUT_STATUSES,
	type ReleaseActionReason,
	type ReleaseActionVerb,
	type ReleaseTrail,
} from "@hobo/cd-core/service";
import type { JsonObject, JsonValue } from "@hobo/core";
import {
	isJsonArray,
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json-value";

export type ReleaseSummary = Readonly<{
	app: string;
	version: string;
	releaseId: string;
	recordedAt?: string;
	withdrawn?: boolean;
}>;
export type ReleasePage = Readonly<{
	v: 1;
	items: readonly ReleaseSummary[];
	nextCursor?: string;
}>;
export type ReleaseView = ReleaseSummary &
	Readonly<{
		v: 1;
		identity?: JsonObject;
		bindings?: readonly JsonObject[];
		legacy?: readonly string[];
		assurance?: "identical-bytes" | "provider-revision" | "unknown";
		observed?: JsonObject;
		desired?: readonly JsonObject[];
		health?: string;
		installations?: readonly JsonObject[];
		timeline?: readonly JsonObject[];
		trails?: readonly ReleaseTrail[];
		pendingApprovals?: number;
		reasons?: readonly ReleaseActionReason[];
		nextActions?: readonly ReleaseActionVerb[];
	}>;
export type ReleasePlanView = ReleaseView &
	Readonly<{
		planId: string;
		generation: number;
		expiresAt?: number;
		desired: readonly JsonObject[];
	}>;
export type ReleaseOperationView = ReleaseView &
	Readonly<{
		planId: string;
		operationId: string;
		state: "running" | "uncertain" | "accepted" | "cancelled";
		stateVersion: number;
		at?: string;
		action?: string;
		targetId?: string;
		stepId?: string;
		evidenceDigest?: string;
	}>;

type Field = JsonValue | undefined;
export const validLabel = (s: Field): s is string =>
	isJsonString(s) && /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}$/u.test(s);
export const digest = (s: Field): s is string =>
	isJsonString(s) && !!parseDigest(s);
const text = (s: Field): s is string =>
	isJsonString(s) &&
	/^[A-Za-z0-9][A-Za-z0-9_+:./-]{0,255}$/u.test(s) &&
	!s.includes("://");
const count = (n: Field): n is number =>
	isJsonNumber(n) && Number.isSafeInteger(n) && n >= 0;
const timestamp = (s: Field) => text(s) && Number.isFinite(Date.parse(s));
const optional = (field: Field, test: (s: Field) => boolean) =>
	field === undefined || test(field);
export const fields = (o: JsonObject, names: readonly string[]) =>
	Object.keys(o).every((k) => names.includes(k));
const entries = (list: Field, test: (s: JsonValue) => boolean, max = 200) =>
	isJsonArray(list) && list.length <= max && list.every(test);
const labelKeys = ["app", "version", "releaseId", "recordedAt", "withdrawn"];
const details = [
	...labelKeys,
	"v",
	"identity",
	"bindings",
	"legacy",
	"assurance",
	"observed",
	"desired",
	"health",
	"installations",
	"timeline",
	"trails",
	"pendingApprovals",
	"reasons",
	"nextActions",
];
const actions: readonly ReleaseActionVerb[] = [
	"inspect-source",
	"adopt",
	"propose",
	"approve",
	"reject",
	"execute",
	"pause",
	"resume",
	"retry",
	"recover",
	"resolve-uncertain",
];

function summary(item: JsonObject, app: string) {
	return (
		item.app === app &&
		validLabel(item.version) &&
		digest(item.releaseId) &&
		optional(item.recordedAt, timestamp) &&
		optional(item.withdrawn, isJsonBoolean)
	);
}
export function releasePage(
	value: JsonObject,
	app: string,
	limit: number,
): value is JsonObject & ReleasePage {
	return (
		fields(value, ["v", "items", "nextCursor"]) &&
		value.v === 1 &&
		entries(
			value.items,
			(item) =>
				isJsonObject(item) && fields(item, labelKeys) && summary(item, app),
			limit,
		) &&
		optional(value.nextCursor, (s) => isJsonString(s) && !!s && s.length <= 512)
	);
}
function identity(value: JsonObject) {
	const record = value.identity;
	if (record === undefined) return true;
	if (!isJsonObject(record)) return false;
	if (fields(record, ["members"]))
		return (
			isJsonArray(record.members) &&
			record.members.length > 0 &&
			entries(
				record.members,
				(m) =>
					isJsonObject(m) &&
					fields(m, ["key", "type"]) &&
					validLabel(m.key) &&
					validLabel(m.type),
				64,
			)
		);
	const parsed = parseRelease(JSON.stringify(record));
	return (
		parsed.ok &&
		parsed.value.app === value.app &&
		parsed.value.version === value.version &&
		releaseId(parsed.value) === value.releaseId
	);
}
function counts(item: JsonObject) {
	return (
		count(item.numerator) &&
		count(item.denominator) &&
		item.denominator > 0 &&
		item.numerator <= item.denominator &&
		text(item.unit)
	);
}
function observed(value: Field) {
	return (
		isJsonObject(value) &&
		fields(value, [
			"targetId",
			"revision",
			"currentVersion",
			"previousVersion",
			"observedAt",
			"exposure",
		]) &&
		optional(value.targetId, digest) &&
		optional(value.observedAt, count) &&
		optional(value.revision, text) &&
		optional(value.currentVersion, text) &&
		optional(value.previousVersion, text) &&
		optional(
			value.exposure,
			(e) =>
				isJsonObject(e) &&
				fields(e, ["unit", "numerator", "denominator"]) &&
				counts(e),
		)
	);
}
const destinationFields = [
	"stepId",
	"memberKey",
	"revision",
	"operation",
	"assurance",
	"provider",
	"campId",
	"environment",
	"project",
	"resourceId",
	"account",
	"predecessorId",
	"stateVersion",
	"recovery",
	"unit",
];
function destination(d: Field) {
	return (
		isJsonObject(d) &&
		fields(d, [
			...destinationFields,
			"operationId",
			"rolloutStatus",
			"targetId",
			"percent",
			"evidenceRefs",
			"dependencyIds",
		]) &&
		text(d.stepId) &&
		destinationFields.every((k) => optional(d[k], text)) &&
		optional(d.percent, (n) => count(n) && n <= 100) &&
		optional(d.targetId, digest) &&
		optional(d.operationId, digest) &&
		optional(
			d.rolloutStatus,
			(code) =>
				digest(d.targetId) &&
				RELEASE_ROLLOUT_STATUSES.some((status) => code === status) &&
				((code !== "PENDING" && code !== "READY" && code !== "HEALTH_BREACH") ||
					digest(d.operationId)),
		) &&
		optional(d.dependencyIds, (ids) => entries(ids, text, 1024)) &&
		optional(d.evidenceRefs, (refs) => entries(refs, digest, 64))
	);
}
function evidence(value: JsonObject) {
	return (
		optional(value.bindings, (b) =>
			entries(
				b,
				(item) =>
					isJsonObject(item) &&
					fields(item, ["key", "freightId", "evidenceRefs"]) &&
					validLabel(item.key) &&
					(item.freightId === "" || digest(item.freightId)) &&
					entries(item.evidenceRefs, digest, 64),
				64,
			),
		) &&
		optional(value.legacy, (ids) => entries(ids, digest)) &&
		isReleaseHistory(value) &&
		optional(value.timeline, (items) =>
			entries(
				items,
				(t) =>
					isJsonObject(t) &&
					fields(t, [
						"type",
						"position",
						"at",
						"releaseId",
						"planId",
						"operationId",
					]) &&
					t.releaseId === value.releaseId &&
					text(t.type) &&
					text(t.position) &&
					timestamp(t.at) &&
					optional(t.planId, digest) &&
					optional(t.operationId, digest),
			),
		) &&
		optional(value.installations, (items) =>
			entries(
				items,
				(t) =>
					isJsonObject(t) &&
					fields(t, [
						"metric",
						"unit",
						"numerator",
						"denominator",
						"source",
						"observedAt",
					]) &&
					text(t.metric) &&
					text(t.source) &&
					timestamp(t.observedAt) &&
					counts(t),
			),
		)
	);
}
function common(value: JsonObject, app: string) {
	return (
		value.v === 1 &&
		summary(value, app) &&
		identity(value) &&
		evidence(value) &&
		optional(
			value.assurance,
			(s) =>
				s === "identical-bytes" || s === "provider-revision" || s === "unknown",
		) &&
		optional(value.desired, (list) => entries(list, destination, 1024)) &&
		optional(value.observed, observed) &&
		optional(value.health, text) &&
		optional(value.pendingApprovals, count) &&
		optional(value.nextActions, (list) =>
			entries(list, (s) => actions.some((a) => s === a)),
		) &&
		optional(value.reasons, (list) =>
			entries(
				list,
				(s) => isJsonString(s) && Object.hasOwn(RELEASE_ACTION_REASONS, s),
			),
		)
	);
}
export function releaseView(
	value: JsonObject,
	app: string,
	id: string,
): value is JsonObject & ReleaseView {
	return (
		fields(value, details) &&
		value.releaseId === id &&
		isJsonObject(value.identity) &&
		common(value, app)
	);
}
export function planView(
	value: JsonObject,
	app: string,
	id: string,
): value is JsonObject & ReleasePlanView {
	return (
		fields(value, [...details, "planId", "generation", "expiresAt"]) &&
		value.planId === id &&
		count(value.generation) &&
		optional(value.expiresAt, count) &&
		isJsonArray(value.desired) &&
		value.desired.length > 0 &&
		common(value, app)
	);
}
export function operationView(
	value: JsonObject,
	app: string,
	id: string,
): value is JsonObject & ReleaseOperationView {
	return (
		fields(value, [
			...details,
			"planId",
			"operationId",
			"state",
			"stateVersion",
			"at",
			"action",
			"stepId",
			"targetId",
			"evidenceDigest",
		]) &&
		value.operationId === id &&
		digest(value.planId) &&
		(value.state === "running" ||
			value.state === "accepted" ||
			value.state === "cancelled" ||
			(value.state === "uncertain" &&
				optional(value.nextActions, (items) =>
					entries(items, (s) => s === "resolve-uncertain"),
				))) &&
		count(value.stateVersion) &&
		value.stateVersion > 0 &&
		optional(value.at, timestamp) &&
		optional(value.targetId, digest) &&
		optional(value.evidenceDigest, digest) &&
		optional(value.stepId, text) &&
		optional(value.action, text) &&
		common(value, app)
	);
}
