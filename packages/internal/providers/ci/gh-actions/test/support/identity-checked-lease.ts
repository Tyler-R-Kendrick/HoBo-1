import { clone } from "@bufbuild/protobuf";
import { type Lease, LeaseSchema } from "@hobo/ci-core";
import {
	type LeaseProgress,
	leaseFinancialIdentity,
	repinnedLease,
} from "@hobo/ci-core/store";
import { vi } from "vitest";

export function identityCheckedLeaseWrites(lease: Lease) {
	return {
		transition: vi.fn(
			async (
				id: string,
				expected: readonly string[],
				update: (entry: LeaseProgress) => void,
				_event: string,
				_at: string,
			) => {
				if (id !== lease.id || !expected.includes(lease.state))
					return undefined;
				const next = clone(LeaseSchema, lease);
				update(next);
				if (leaseFinancialIdentity(next) !== leaseFinancialIdentity(lease))
					throw new Error("lease financial identity is immutable");
				return Object.assign(lease, next);
			},
		),
		repinRun: vi.fn(
			async (id: string, fromRunId: number, toRunId: number, _at: string) =>
				Object.assign(
					lease,
					repinnedLease(
						id === lease.id ? lease : undefined,
						fromRunId,
						toRunId,
					),
				),
		),
	};
}
