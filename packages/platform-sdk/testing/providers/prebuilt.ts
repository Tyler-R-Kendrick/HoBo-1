import { parseDigest } from "@hobo/cd-core/artifacts";
import { yardBindingRowKey } from "@hobo/manifest-bindings";
import { verifyYardRelease } from "../../providers/prebuilt/artifact.js";
import type {
	YardDelivery,
	YardRelease,
} from "../../providers/prebuilt/contract.js";

export type ConformanceTarget = Readonly<{
	release: YardRelease;
	physicalId: string;
	open: () => readonly YardDelivery[];
}>;

export type PrebuiltConformance = Readonly<{
	previous: ConformanceTarget;
	staging: ConformanceTarget;
	promoted: ConformanceTarget;
	rollback: "reuse" | "restore";
	measure: () => Readonly<{ reads: number; writes: number; builds: number }>;
}>;

async function pin(target: ConformanceTarget) {
	const { release, physicalId } = target;
	const { yard, productId } = release;
	const matches = target
		.open()
		.filter((d) => d.yard === yard && d.productId === productId);
	const [delivery] = matches;
	const rows = yard.bindings.filter((row) => row.productId === productId);
	const [binding] = rows;
	if (
		!physicalId.trim() ||
		!binding ||
		rows.length !== 1 ||
		!delivery ||
		matches.length !== 1 ||
		delivery.mode !== "prebuilt" ||
		!delivery.projectionDigest ||
		delivery.bindingKey !== yardBindingRowKey(binding)
	) {
		throw new Error("Expected one readable, pinned prebuilt registration.");
	}
	verifyYardRelease(release, yard, productId, delivery.kinds);
	const projectionDigest = await delivery.projectionDigest(release);
	if (
		!parseDigest(projectionDigest) ||
		(release.projectionDigest !== undefined &&
			release.projectionDigest !== projectionDigest)
	)
		throw new Error("Provider projection changed.");
	return { delivery, release: { ...release, projectionDigest }, physicalId };
}

function scope({ previous, staging, promoted }: PrebuiltConformance) {
	const a = previous.release;
	const b = staging.release;
	const c = promoted.release;
	if (
		!a.tenant ||
		!c.camp ||
		!b.camp ||
		b.camp === c.camp ||
		a.tenant !== b.tenant ||
		a.tenant !== c.tenant ||
		a.yard !== c.yard ||
		a.station !== c.station ||
		a.junction !== c.junction ||
		a.environment !== c.environment ||
		a.productId !== c.productId ||
		a.camp !== c.camp ||
		a.owner !== c.owner ||
		a.fence >= c.fence ||
		a.app.spec.bindle !== c.app.spec.bindle ||
		a.freight === c.freight ||
		a.artifactDigest === c.artifactDigest ||
		b.app.spec.bindle !== c.app.spec.bindle ||
		b.app.spec.kind !== c.app.spec.kind ||
		b.app.spec.version !== c.app.spec.version ||
		b.freight !== c.freight ||
		b.artifactDigest !== c.artifactDigest ||
		b.image !== c.image
	)
		throw new Error(
			"Expected one retained candidate promoted between Camps and a distinct prior release.",
		);
}

export async function assertPrebuiltConformance(fixture: PrebuiltConformance) {
	scope(fixture);
	const { previous, staging, promoted, measure } = fixture;
	function sample() {
		const { reads, writes, builds } = measure();
		if (
			![reads, writes].every((n) => Number.isSafeInteger(n) && n >= 0) ||
			builds !== 0
		)
			throw new Error("Invalid provider counters or a build was attempted.");
		return { reads, writes };
	}
	const start = sample();
	const prior = await pin(previous);
	const source = await pin(staging);
	const destination = await pin(promoted);
	const rollback = await pin({
		...previous,
		release: { ...prior.release, fence: destination.release.fence + 1n },
	});
	if (sample().writes !== start.writes || sample().reads !== start.reads)
		throw new Error("Discovery must be offline.");

	async function deliver(
		target: ConformanceTarget,
		prepared: Awaited<ReturnType<typeof pin>>,
		writes: number,
	) {
		const before = sample();
		const { release, physicalId, delivery } = prepared;
		const operation = delivery.prepare(release);
		if (sample().writes !== before.writes)
			throw new Error("Provider mutated during preparation.");
		const actual = await operation.apply();
		const applied = sample();
		if (actual !== physicalId || applied.writes !== before.writes + writes)
			throw new Error(
				"Provider changed the target or wrote an unexpected number of times.",
			);
		const recovered = await pin({ ...target, release });
		const receipt = await recovered.delivery
			.prepare(recovered.release)
			.observe();
		const observed = sample();
		if (
			!receipt?.ready ||
			receipt.physicalId !== physicalId ||
			receipt.artifactDigest !== release.artifactDigest ||
			observed.reads <= applied.reads ||
			observed.writes !== applied.writes
		)
			throw new Error(
				"Replay requires fresh, exact readback without additional writes.",
			);
		verifyYardRelease(
			release,
			delivery.yard,
			delivery.productId,
			delivery.kinds,
		);
		return receipt;
	}
	const baseline = await deliver(previous, prior, 1);
	const staged = await deliver(staging, source, 1);
	const promotedReceipt = await deliver(promoted, destination, 1);
	const restored = await deliver(
		previous,
		rollback,
		fixture.rollback === "reuse" ? 0 : 1,
	);
	return { baseline, staged, promoted: promotedReceipt, restored };
}
