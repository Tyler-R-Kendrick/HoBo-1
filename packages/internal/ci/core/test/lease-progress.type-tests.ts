import { create } from "@bufbuild/protobuf";
import { SandboxAllowanceSchema } from "../src/_generated/ci_pb.js";
import type { LeaseProgress } from "../src/store.js";

export const financialProgressEditsDoNotCompile: ((
	lease: LeaseProgress,
) => void)[] = [
	(lease) => {
		lease.state = "dispatching";
		lease.runnerDeletionConfirmed = true;
		lease.usageCompletedAt = "2026-10-30T12:00:06Z";
	},
	(lease) => {
		// @ts-expect-error
		lease.providerAccountId = "another-team";
	},
	(lease) => {
		// @ts-expect-error
		lease.runsOn = "unfunded-runner";
	},
	(lease) => {
		// @ts-expect-error
		lease.reservedPaidMicros += 10;
	},
	(lease) => {
		// @ts-expect-error
		lease.reservedFreeMinutes++;
	},
	(lease) => {
		// @ts-expect-error
		lease.freeValidUntil = "2026-11-05T00:00:00Z";
	},
	(lease) => {
		// @ts-expect-error
		lease.priceMicrosPerMinute++;
	},
	(lease) => {
		if (!lease.sandboxPricing) return;
		// @ts-expect-error
		lease.sandboxPricing.proxyFixedMicros++;
	},
	(lease) => {
		// @ts-expect-error
		delete lease.sandboxPricing;
	},
	(lease) => {
		// @ts-expect-error
		lease.sandboxUsedAllowance = create(SandboxAllowanceSchema, {
			creations: 1,
		});
	},
	(lease) => {
		if (!lease.sandboxUsedAllowance) return;
		// @ts-expect-error
		lease.sandboxUsedAllowance.creations = 0;
	},
	(lease) => {
		if (!lease.sandboxReservedAllowance) return;
		// @ts-expect-error
		lease.sandboxReservedAllowance.creations++;
	},
	(lease) => {
		// @ts-expect-error
		delete lease.sandboxReservedAllowance;
	},
	(lease) => {
		// @ts-expect-error
		lease.sandboxReservedAllowance = create(SandboxAllowanceSchema, {
			creations: 1,
		});
	},
	(lease) => {
		// @ts-expect-error
		lease.paidMicros = 0;
	},
	(lease) => {
		// @ts-expect-error
		lease.billedMinutes = 0;
	},
	(lease) => {
		// @ts-expect-error
		lease.billedFreeMinutes++;
	},
	(lease) => {
		// @ts-expect-error
		lease.settledAt = "2026-10-30T12:00:00Z";
	},
	(lease) => {
		// @ts-expect-error
		lease.budgetReleaseEvidenceRef = "invented";
	},
	(lease) => {
		// @ts-expect-error
		lease.runnerName = "hobo-runner";
	},
	(lease) => {
		// @ts-expect-error
		lease.jobId = 1;
	},
	(lease) => {
		// @ts-expect-error
		lease.originalRunId = 11;
	},
];
