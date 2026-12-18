import { join } from "node:path";
import { type CampId, CampManagement, type FreightId } from "@hobo/cd-core";
import { parseDigest, sha256Digest } from "@hobo/cd-core/artifacts";
import { freightIdentity, releaseId as identity } from "@hobo/cd-core/freight";
import {
	checkControllerTarget,
	checkId,
} from "./_generated/cue/controller/parse.js";
import { readApplication } from "./cd-application.js";
import { applicationServices } from "./cd-application-services.js";
import { parseApplicationGrant } from "./cd-application-target.js";
import { readProductionFile } from "./cd-production-authority.js";
import { yardFiles, yardSelection } from "./cd-production-yard.js";
import type { CdRuntime } from "./cd-runtime.js";
import { loadTopologyFiles } from "./cd-topology.js";
import { resolveYardBinding } from "./cd-yard-release.js";
import { checkYardCapacity } from "./cd-yard-selection.js";
import { trailLabel } from "./cd-yard-trail.js";

function unavailable(): never {
	throw new Error("No matching Yard enrollment.");
}

function validFreight(value: string): value is FreightId {
	return !!parseDigest(value);
}

export async function inspectYard(
	{ cd, ctx }: Pick<CdRuntime, "cd" | "ctx">,
	home: string,
	campId: CampId,
	releaseId: string,
	memberKey: string,
	station?: string,
	trusted?: { topologyDigest: string; grantsDigest: string },
) {
	const { tenant } = ctx;
	if (
		!parseDigest(releaseId) ||
		![campId, memberKey, tenant].every((id) => checkId(id).ok)
	)
		return unavailable();
	const view = await cd.releases.get(releaseId, ctx);
	const member = view?.release?.members.find((m) => m.key === memberKey);
	const binding = view?.bindings.find((m) => m.key === memberKey);
	const sourceEvidence = binding?.evidenceRefs[0];
	if (
		!view?.release ||
		view.withdrawal ||
		identity(view.release) !== releaseId ||
		member?.subject.case !== "content" ||
		!binding ||
		!validFreight(binding.freightId) ||
		!sourceEvidence ||
		!parseDigest(sourceEvidence) ||
		!(await cd.releases.isEligible(releaseId, ctx))
	)
		return unavailable();
	const { freightId } = binding;
	const { manifest } = (await cd.freight.get(freightId)) ?? {};
	if (!manifest || freightIdentity(manifest).freightId !== freightId)
		return unavailable();
	const app = await readApplication(manifest, cd.artifacts);
	const { kind, bindle, version, arch, platform } = app.spec;
	if (
		view.release.app !== bindle ||
		member.type !== kind ||
		!checkId(version).ok
	)
		return unavailable();
	const bytes = 8 * 1024 * 1024;
	const grants = await readProductionFile(
		join(home, "release-yard-grants.json"),
		bytes,
	);
	const grant = parseApplicationGrant(
		grants.toString("utf8"),
		tenant,
		campId,
		freightId,
	);
	const { delivery } = grant;
	if (
		grant.bindle !== bindle ||
		delivery.type !== "yard" ||
		(station && station !== delivery.station)
	)
		return unavailable();
	const selection = yardSelection.parse({
		kind,
		topologyDigest: sha256Digest(
			await readProductionFile(join(home, "release-yard.mjs"), bytes),
		),
		grantsDigest: sha256Digest(grants),
	});
	if (
		trusted &&
		(trusted.topologyDigest !== selection.topologyDigest ||
			trusted.grantsDigest !== selection.grantsDigest)
	)
		return unavailable();
	const files = yardFiles(home, selection);
	const loaded = await loadTopologyFiles([files.path], {
		cwd: home,
		tenant,
		stationId: delivery.station,
		importModule: files.importModule,
	});
	if (!loaded.ok) return unavailable();
	const route = loaded.routes?.get(campId);
	const camp = loaded.value.find((c) => c.campId === campId);
	if (
		!route ||
		!camp ||
		camp.management !== CampManagement.MANAGED ||
		camp.yardId !== route.yard.name ||
		camp.stationId !== delivery.station
	)
		return unavailable();
	const target = {
		app: bindle,
		campId,
		provider: "yard",
		account: camp.stationId,
		project: route.junction,
		resourceId: camp.yardId,
		environment: camp.envType === "production" ? "production" : "candidate",
	} as const;
	if (
		!checkControllerTarget(target).ok ||
		[...Object.values(target), tenant, memberKey, version].some(
			(id) => trailLabel(id) !== id,
		)
	)
		return unavailable();
	const services = applicationServices(app);
	if (
		!services.length ||
		(delivery.products && delivery.products.length !== services.length) ||
		(route.traffic &&
			!services.some(
				(s) => (s.resource ?? "application") === route.traffic?.resource,
			))
	)
		return unavailable();
	const pins = [];
	for (const service of services) {
		const { pin } = await resolveYardBinding(
			delivery,
			route,
			delivery.station,
			service,
			freightId,
			tenant,
			campId,
			ctx.now(),
		);
		pins.push(pin);
	}
	checkYardCapacity(pins);
	const current = await cd.desired.current(campId);
	if (
		current &&
		(current.tenant !== tenant ||
			current.campId !== campId ||
			!/^set_[a-f0-9]{32}$/u.test(current.setId))
	)
		return unavailable();
	await files.verify();
	return {
		tenant,
		releaseId,
		memberKey,
		sourceEvidence,
		target,
		revision: version,
		os: platform,
		arch,
		predecessorId: current?.setId ?? "none",
		selectionJson: JSON.stringify(selection),
	};
}
