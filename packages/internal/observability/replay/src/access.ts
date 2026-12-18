import type { IsolationClass, SessionRecord } from "./types.js";

export type AccessDecision = Readonly<{
	allowed: boolean;
	reason:
		| "same-station"
		| "elevated-capability"
		| "federation-grant"
		| "station-mismatch"
		| "isolation-mismatch"
		| "production-requires-elevation"
		| "erased";
	audit: Readonly<{
		action: "replay.view" | "replay.export";
		sessionId: string;
		viewerStationId: string;
		elevated: boolean;
	}>;
}>;

export type AccessRequest = Readonly<{
	session: SessionRecord;
	viewerStationId: string;
	viewerIsolationClass?: IsolationClass;
	elevatedCapability?: Readonly<{
		scope: "replay.view" | "replay.export";
		stationId: string;
		expiresAt: string;
		now?: string;
	}>;
	federationGrant?: Readonly<{
		fromStationId: string;
		toStationId: string;
		scope: "replay.view";
	}>;
	action?: "replay.view" | "replay.export";
}>;

function holdsElevatedCapability(
	req: AccessRequest,
	action: "replay.view" | "replay.export",
): boolean {
	const cap = req.elevatedCapability;
	if (!cap || cap.scope !== action || cap.stationId !== req.viewerStationId) {
		return false;
	}
	const expiresAt = Date.parse(cap.expiresAt);
	const now = cap.now === undefined ? Date.now() : Date.parse(cap.now);
	return Number.isFinite(expiresAt) && Number.isFinite(now) && expiresAt > now;
}

function holdsFederationGrant(
	req: AccessRequest,
	action: "replay.view" | "replay.export",
): boolean {
	const grant = req.federationGrant;
	return (
		grant !== undefined &&
		grant.fromStationId === req.session.correlation.stationId &&
		grant.toStationId === req.viewerStationId &&
		grant.scope === action
	);
}

export function evaluateReplayAccess(req: AccessRequest): AccessDecision {
	const action = req.action ?? "replay.view";
	const audit = Object.freeze({
		action,
		sessionId: req.session.id,
		viewerStationId: req.viewerStationId,
		elevated: Boolean(req.elevatedCapability),
	});

	if (req.session.status === "erased") {
		return Object.freeze({
			allowed: false,
			reason: "erased",
			audit,
		});
	}

	const sameStation = req.session.correlation.stationId === req.viewerStationId;
	if (!sameStation && !holdsFederationGrant(req, action)) {
		if (
			req.viewerIsolationClass &&
			req.viewerIsolationClass !== req.session.correlation.isolationClass
		) {
			return Object.freeze({
				allowed: false,
				reason: "isolation-mismatch",
				audit,
			});
		}
		return Object.freeze({
			allowed: false,
			reason: "station-mismatch",
			audit,
		});
	}

	const isolation = req.session.correlation.isolationClass;
	if (isolation === "production" || isolation === "staging") {
		if (holdsElevatedCapability(req, action)) {
			return Object.freeze({
				allowed: true,
				reason: "elevated-capability",
				audit: Object.freeze({ ...audit, elevated: true }),
			});
		}
		return Object.freeze({
			allowed: false,
			reason: "production-requires-elevation",
			audit,
		});
	}

	return Object.freeze({
		allowed: true,
		reason: sameStation ? "same-station" : "federation-grant",
		audit,
	});
}
