import {
	type Account,
	type CiRoutingOptions,
	ciQueueBudgetMs,
	type Lease,
} from "@hobo/ci-core";
import { leaseRunAttempt } from "@hobo/ci-core/store";

export function heldRoutingOptions(
	account: Account,
	lease: Lease,
	at: string,
): Omit<CiRoutingOptions, "providers"> {
	const queueBound = ciQueueBudgetMs(account);
	return {
		phase: "plan",
		attempt: leaseRunAttempt(lease),

		queueDurationMs: Math.max(
			0,
			queueBound !== undefined && lease.queueDeadlineAt
				? queueBound + Date.parse(at) - Date.parse(lease.queueDeadlineAt)
				: Date.parse(at) - Date.parse(lease.createdAt),
		),
	};
}
