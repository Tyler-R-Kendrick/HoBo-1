import { sha256Digest } from "@hobo/cd-core/artifacts";
import { canonicalJson } from "@hobo-labs/core";
import { z } from "zod";
import type { StoreRequest } from "./cd-native.js";
import { cloneAsJson } from "./json.js";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,96}$/u);
const apple = z.strictObject({
	store: z.literal("apple"),
	account: z.string().uuid(),
	app: z.string().regex(/^[1-9][0-9]{0,18}$/u),
	build: id,
	versionId: id,
	submissionId: id,
});
const play = z.strictObject({
	store: z.literal("play"),
	account: z.string().regex(/^[0-9]{1,32}$/u),
	app: z
		.string()
		.max(223)
		.regex(/^[a-zA-Z][\w]*(?:\.[a-zA-Z][\w]*)+$/u),
	build: z
		.string()
		.regex(/^[1-9][0-9]{0,9}$/u)
		.refine((value) => Number(value) <= 2100000000),
	editId: id,
});
export const publicStoreTarget = z.discriminatedUnion("store", [apple, play]);
export type PublicStoreTarget = z.infer<typeof publicStoreTarget>;
export const storeActions = [
	"submit",
	"release",
	"phase",
	"pause",
	"resume",
	"promote",
	"rollout",
	"halt",
	"complete",
] as const;
export type StoreAction = (typeof storeActions)[number];
export type PublicStoreObservation = Readonly<{
	revision: string;
	review: "draft" | "waiting" | "approved" | "rejected" | "manual" | "unknown";
	available: boolean;
	paused: boolean;
	phase: "none" | "inactive" | "active" | "paused" | "complete";
	automaticUpdatePercent?: number;
	eligibleFraction?: number;
	manualDownloads: "unrestricted" | "unknown";
	installation: "unknown";
}>;
export type StoreTransition = Readonly<{
	observation: PublicStoreObservation;
	fingerprint: ReturnType<typeof sha256Digest>;
	actions: readonly StoreAction[];
	apply(action: StoreAction, fraction?: number): Promise<void>;
}>;

const appleStates = z.object({
	data: z.object({
		type: z.literal("appStoreVersions"),
		id,
		attributes: z.object({
			appStoreState: z.string(),
			releaseType: z.string(),
		}),
		relationships: z.object({
			app: z.object({ data: z.object({ type: z.literal("apps"), id }) }),
			build: z.object({ data: z.object({ type: z.literal("builds"), id }) }),
			appStoreVersionPhasedRelease: z.object({
				data: z
					.object({ type: z.literal("appStoreVersionPhasedReleases"), id })
					.nullable(),
			}),
		}),
	}),
});
const phases = z.object({
	data: z.object({
		type: z.literal("appStoreVersionPhasedReleases"),
		id,
		attributes: z.object({
			phasedReleaseState: z.enum(["INACTIVE", "ACTIVE", "PAUSED", "COMPLETE"]),
			currentDayNumber: z.number().int().min(0).max(7).nullish(),
			totalPauseDuration: z.number().nonnegative().nullish(),
		}),
	}),
});
const phaseNames = {
	INACTIVE: "inactive",
	ACTIVE: "active",
	PAUSED: "paused",
	COMPLETE: "complete",
} as const;
async function appleTransition(
	t: z.infer<typeof apple>,
	request: StoreRequest,
	firstRelease: boolean,
): Promise<StoreTransition> {
	const endpoint = "/v1/appStoreVersionPhasedReleases";
	const version = appleStates.parse(
		await request(
			"GET",
			`/v1/appStoreVersions/${t.versionId}?include=app,build,appStoreVersionPhasedRelease`,
		),
	).data;
	const links = version.relationships;
	if (
		version.id !== t.versionId ||
		links.app.data.id !== t.app ||
		links.build.data.id !== t.build
	)
		throw new Error("Wrong public version");
	const state = version.attributes.appStoreState;
	const phaseId = links.appStoreVersionPhasedRelease.data?.id;
	const phaseRecord = phaseId
		? phases.parse(await request("GET", `${endpoint}/${phaseId}`)).data
		: undefined;
	if (phaseRecord?.id !== phaseId) throw new Error("Wrong phase");
	const attrs = phaseRecord?.attributes;
	const phase = attrs ? phaseNames[attrs.phasedReleaseState] : "none";
	const available =
		state === "READY_FOR_SALE" || state === "READY_FOR_DISTRIBUTION";
	const approved =
		state === "PENDING_DEVELOPER_RELEASE" &&
		version.attributes.releaseType === "MANUAL";
	const waiting = [
		"WAITING_FOR_REVIEW",
		"IN_REVIEW",
		"PROCESSING_FOR_APP_STORE",
		"PENDING_APPLE_RELEASE",
	].includes(state);
	const rejected = [
		"REJECTED",
		"METADATA_REJECTED",
		"DEVELOPER_REJECTED",
	].includes(state);
	const draft =
		state === "PREPARE_FOR_SUBMISSION" || state === "READY_FOR_REVIEW";
	const actions: StoreAction[] = [];
	const submission = `/v1/reviewSubmissions/${t.submissionId}`;
	if (draft) {
		const ready = z
			.object({
				data: z.object({
					type: z.literal("reviewSubmissions"),
					id: z.literal(t.submissionId),
					attributes: z.object({ state: z.literal("READY_FOR_REVIEW") }),
					relationships: z.object({
						app: z.object({ data: z.object({ id: z.literal(t.app) }) }),
					}),
				}),
			})
			.safeParse(await request("GET", `${submission}?include=app`));
		const items = z
			.object({
				data: z.tuple([
					z.object({
						type: z.literal("reviewSubmissionItems"),
						relationships: z.object({
							appStoreVersion: z.object({
								data: z.object({ id: z.literal(t.versionId) }),
							}),
						}),
					}),
				]),
				links: z.object({ next: z.null().optional() }).optional(),
			})
			.safeParse(
				await request("GET", `${submission}/items?include=appStoreVersion`),
			);
		if (
			ready.success &&
			items.success &&
			version.attributes.releaseType === "MANUAL"
		)
			actions.push("submit");
	}
	if (approved) {
		actions.push("release");
		if (!firstRelease && phase === "none") actions.push("phase");
	}
	if (available && !firstRelease) {
		if (
			phase === "active" &&
			attrs?.totalPauseDuration != null &&
			attrs.totalPauseDuration < 30
		)
			actions.push("pause");
		if (phase === "paused") actions.push("resume");
		if (phase === "active" || phase === "paused") actions.push("complete");
	}
	const percent =
		phase === "complete"
			? 100
			: ([0, 1, 2, 5, 10, 20, 50, 100][attrs?.currentDayNumber ?? 0] ?? 0);
	const observation: PublicStoreObservation = {
		revision: t.build,
		available,
		phase,
		paused: phase === "paused",
		installation: "unknown",
		review: rejected
			? "rejected"
			: available || approved
				? "approved"
				: waiting
					? "waiting"
					: draft && actions.length
						? "draft"
						: "manual",
		manualDownloads: available ? "unrestricted" : "unknown",
		automaticUpdatePercent: available && phase === "none" ? 100 : percent,
	};
	const relation = {
		appStoreVersion: { data: { type: "appStoreVersions", id: t.versionId } },
	};
	return {
		observation,
		actions,
		fingerprint: sha256Digest(
			Buffer.from(
				canonicalJson(cloneAsJson([version, phaseRecord ?? null, actions])),
			),
		),
		async apply(action) {
			if (!actions.includes(action))
				throw new Error("Invalid Apple transition");
			if (action === "submit")
				await request("PATCH", submission, {
					data: {
						type: "reviewSubmissions",
						id: t.submissionId,
						attributes: { submitted: true },
					},
				});
			else if (action === "release")
				await request("POST", "/v1/appStoreVersionReleaseRequests", {
					data: {
						type: "appStoreVersionReleaseRequests",
						relationships: relation,
					},
				});
			else if (action === "phase")
				await request("POST", endpoint, {
					data: {
						type: "appStoreVersionPhasedReleases",
						attributes: { phasedReleaseState: "INACTIVE" },
						relationships: relation,
					},
				});
			else if (phaseId)
				await request("PATCH", `${endpoint}/${phaseId}`, {
					data: {
						type: "appStoreVersionPhasedReleases",
						id: phaseId,
						attributes: {
							phasedReleaseState:
								action === "pause"
									? "PAUSED"
									: action === "resume"
										? "ACTIVE"
										: "COMPLETE",
						},
					},
				});
		},
	};
}

const playRelease = z
	.object({
		versionCodes: z.array(z.string().regex(/^[1-9][0-9]{0,9}$/u)).min(1),
		status: z.enum(["draft", "inProgress", "halted", "completed"]),
		userFraction: z.number().gt(0).lt(1).optional(),
	})
	.catchall(z.json());
const production = z.strictObject({
	track: z.literal("production"),
	releases: z.array(playRelease).default([]),
});
const trackHash = (track: z.infer<typeof production>) =>
	sha256Digest(Buffer.from(canonicalJson(cloneAsJson(track))));
async function playTransition(
	t: z.infer<typeof play>,
	request: StoreRequest,
	firstRelease: boolean,
	inspectionEdit?: string,
	playReview?: PublicStoreObservation["review"],
): Promise<StoreTransition> {
	const root = `/androidpublisher/v3/applications/${t.app}/edits`;
	const trackPath = (edit: string) => `${root}/${edit}/tracks/production`;
	if (t.editId === inspectionEdit)
		throw new Error("An independent Play edit is required");
	const current = production.parse(
		await request("GET", trackPath(id.parse(inspectionEdit))),
	);
	const selected = current.releases.filter((r) =>
		r.versionCodes.includes(t.build),
	);
	const release = selected[0];
	if (selected.length > 1 || (release && release.versionCodes.length !== 1))
		throw new Error("Ambiguous Play release");
	const status = release?.status;
	const partial = status === "inProgress" || status === "halted";
	if (partial && (!release?.userFraction || firstRelease))
		throw new Error("Invalid staged release");
	const actions: StoreAction[] = [];
	if (!release) {
		const older = current.releases.every(
			(r) =>
				r.status === "completed" &&
				r.versionCodes.every((code) => Number(code) < Number(t.build)),
		);
		if (older) actions.push("promote");
	}
	if (status === "draft" || status === "inProgress") {
		actions.push("complete");
		if (!firstRelease) actions.push("rollout");
	}
	if (status === "inProgress") actions.push("halt");
	if (status === "halted") actions.push("resume");
	const observation: PublicStoreObservation = {
		revision: t.build,
		available:
			playReview === "approved" &&
			(status === "inProgress" || status === "completed"),
		paused: status === "halted",
		phase: "none",
		review: status === "draft" ? "draft" : (playReview ?? "manual"),
		installation: "unknown",
		manualDownloads: "unknown",
		eligibleFraction: status === "completed" ? 1 : (release?.userFraction ?? 0),
	};
	const fingerprint = sha256Digest(
		Buffer.from(canonicalJson([trackHash(current), observation.review])),
	);
	return {
		observation,
		actions,
		fingerprint,
		async apply(action, fraction) {
			if (!actions.includes(action)) throw new Error("Invalid Play transition");
			const edit = `${root}/${t.editId}`;
			const check = production.parse(await request("GET", trackPath(t.editId)));
			if (trackHash(check) !== trackHash(current))
				throw new Error("Play track changed");
			const desired = structuredClone(current);
			const item = desired.releases.find((r) =>
				r.versionCodes.includes(t.build),
			);
			if (!item)
				desired.releases.push({ versionCodes: [t.build], status: "draft" });
			else if (action === "complete") {
				item.status = "completed";
				delete item.userFraction;
			} else if (action === "halt") item.status = "halted";
			else {
				item.status = "inProgress";
				if (action === "rollout") {
					if (
						!fraction ||
						fraction <= (item.userFraction ?? 0) ||
						fraction >= 1
					)
						throw new Error("Invalid fraction");
					item.userFraction = fraction;
				}
			}
			const saved = production.parse(
				await request("PUT", trackPath(t.editId), cloneAsJson(desired)),
			);
			if (trackHash(saved) !== trackHash(desired))
				throw new Error("Mismatched update");
			const validated = z.object({ id: z.literal(t.editId) });
			validated.parse(await request("POST", `${edit}:validate`));
			validated.parse(await request("POST", `${edit}:commit`));
		},
	};
}
export function inspectStoreTransition(
	t: PublicStoreTarget,
	request: StoreRequest,
	firstRelease: boolean,
	inspectionEdit?: string,
	playReview?: PublicStoreObservation["review"],
) {
	return t.store === "apple"
		? appleTransition(t, request, firstRelease)
		: playTransition(t, request, firstRelease, inspectionEdit, playReview);
}
