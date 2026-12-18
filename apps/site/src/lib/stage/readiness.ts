export const readinessSections = [
	{
		id: "access",
		title: "Access and cost",
		checks: [
			{
				id: "owner",
				title: "A named owner can reverse the change",
				action:
					"Confirm who is on call, how to reach them and that their account can switch traffic back.",
			},
			{
				id: "secrets",
				title: "Secrets stay private",
				action:
					"Check that the app can access only what it needs. Look for exposed values in code and logs. Revoke and replace any you find.",
			},
			{
				id: "cost",
				title: "A spending limit is in place",
				action:
					"Confirm the amount, billing period and what stops spending at the limit. An alert alone won’t stop a charge.",
			},
		],
	},
	{
		id: "traffic",
		title: "Traffic and rollback",
		checks: [
			{
				id: "domain",
				title: "The domain and certificate match",
				action:
					"Verify the intended DNS destination. Check that the TLS certificate covers the public address and will renew before it expires.",
			},
			{
				id: "health",
				title: "A real user task works",
				action:
					"Try a typical task on the new version with test data. Check the health endpoint and confirm the on-call owner receives a test alert.",
			},
			{
				id: "rollback",
				title: "The previous version can take traffic",
				action:
					"Agree on when to roll back. Rehearse switching back in a test environment and repeat the same user task.",
			},
		],
	},
	{
		id: "recovery",
		title: "Data recovery",
		checks: [
			{
				id: "backup",
				title: "A recent backup covers the app’s data",
				action:
					"Find the latest successful backup of each database and file store. Compare its age with the most data you can afford to lose.",
			},
			{
				id: "restore",
				title: "A restore worked within the time limit",
				action:
					"Restore into an isolated copy. Open a known record, check files and compare elapsed time with your downtime limit.",
			},
		],
	},
] as const;

type CheckId = (typeof readinessSections)[number]["checks"][number]["id"];
export type Persistence = "yes" | "no" | "unsure";

interface Review {
	readonly persistence: Persistence | null;
	readonly confirmed: ReadonlySet<CheckId>;
}

const checks = readinessSections.flatMap(({ checks }) => [...checks]);
const recovery = new Set<CheckId>(
	readinessSections
		.filter(({ id }) => id === "recovery")
		.flatMap(({ checks }) => checks.map(({ id }) => id)),
);

export function startReview(): Review {
	return { persistence: null, confirmed: new Set() };
}

export function choosePersistence(
	review: Review,
	persistence: Persistence,
): Review {
	const confirmed = new Set(review.confirmed);
	for (const id of recovery) confirmed.delete(id);
	return { persistence, confirmed };
}

export function confirmCheck(
	review: Review,
	id: CheckId,
	checked: boolean,
): Review {
	if (recovery.has(id) && review.persistence !== "yes") return review;
	const confirmed = new Set(review.confirmed);
	if (checked) confirmed.add(id);
	else confirmed.delete(id);
	return { ...review, confirmed };
}

export function reviewProgress({ persistence, confirmed }: Review) {
	const known = persistence === "yes" || persistence === "no";
	const required = checks.filter(
		({ id }) => persistence !== "no" || !recovery.has(id),
	);
	const remaining = required.filter(({ id }) => !confirmed.has(id));
	return {
		total: required.length + 1,
		verified: required.length - remaining.length + Number(known),
		next: known ? remaining[0]?.id : "persistence",
	};
}
