import path from "node:path";
import {
	assertionFailure,
	fullSkillMutants,
	head,
	mutatePackage,
	occurrences,
	replaceOnce,
	tail,
} from "../../../../scripts/checks/mutation-harness.mts";

const cases: readonly (readonly [string, string, string, string, string])[] = [
	[
		"queue-attempt",
		"AND lease_id = ? AND lease_fence = ? AND delivery_attempt = ?",
		"AND lease_id = ? AND lease_fence = ?",
		".run(now, messageId, leaseId, leaseFence, deliveryAttempt);",
		".run(now, messageId, leaseId, leaseFence);"
	],
	[
		"outbox-attempt",
		"AND lease_id = ? AND lease_fence = ? AND attempt_count = ?",
		"AND lease_id = ? AND lease_fence = ?",
		".run(now, outboxId, leaseId, leaseFence, deliveryAttempt);",
		".run(now, outboxId, leaseId, leaseFence);"
	]
];

await fullSkillMutants({
	skill: ".agents/skills/verify-outbox-lease",
	prefix: "hobo-delivery-lease-mutant-",
	cases,
	name: ([name]) => name,
	prepare: (temp, [name, sql, weakerSql, args, weakerArgs]) => {
		const scratch = mutatePackage(
			temp,
			"packages/internal/data/eventstore-sqlite",
			"storage-sqlite",
			"src/journal.ts",
			(original) => {
				if (occurrences(original, sql) !== 1 || occurrences(original, args) !== 1)
					throw new Error(`${name}: mutation sites are not unique`);
				return replaceOnce(replaceOnce(original, sql, weakerSql), args, weakerArgs);
			},
		);
		return {
			STORAGE_VERIFY_PACKAGE_ROOT: scratch,
			STORAGE_VERIFY_SOURCE_ROOT: path.join(scratch, "src"),
		};
	},
	killed: (output) =>
		assertionFailure(output, "FAIL  test/", { parsing: false }),
	report: (name, output) =>
		`${name}: expected a real-code assertion failure:\n${head(output, 8000)}\n...\n${tail(output, 3000)}`,
	timeoutMs: 900_000,
});
