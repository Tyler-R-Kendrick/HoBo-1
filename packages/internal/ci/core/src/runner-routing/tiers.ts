export type RunnerTier = string;

export type RunnerTierState = Readonly<{
	id: string;
	backend: RunnerTier;
	enabled: boolean;
	runsOn: string;
	freeSlots: number;
}>;

export type RunnerTierSelection = Readonly<{
	backend: RunnerTier;
	runsOn: string;
	memberId: string;
	spilled: boolean;
}>;

function selectionOf(
	member: RunnerTierState,
	spilled: boolean,
): RunnerTierSelection {
	return {
		backend: member.backend,
		runsOn: member.runsOn,
		memberId: member.id,
		spilled,
	};
}

function isOverflowBackend(backend: RunnerTier): boolean {
	return backend !== "hobo";
}

export function selectRunnerTier(input: {
	members: readonly RunnerTierState[];
	currentLabels: readonly string[];
	selectedMemberId?: string | undefined;
}): RunnerTierSelection | undefined {
	const labels = new Set(
		input.currentLabels.map((label) => label.trim()).filter(Boolean),
	);
	const bound = input.members.find(
		(member) => isOverflowBackend(member.backend) && labels.has(member.runsOn),
	);
	if (bound) return selectionOf(bound, true);
	if (input.selectedMemberId === undefined) return undefined;
	const selected = input.members.find(
		(member) =>
			member.id === input.selectedMemberId &&
			member.enabled &&
			member.freeSlots > 0,
	);
	return selected
		? selectionOf(selected, isOverflowBackend(selected.backend))
		: undefined;
}

export type RunnerVerificationSelection =
	| Readonly<{ kind: "runner"; runner: RunnerTierSelection }>
	| Readonly<{ kind: "local-signoff" }>
	| Readonly<{ kind: "wait"; reason: "availability-unknown" | "no-capacity" }>;

export function selectRunnerVerification(input: {
	members: readonly RunnerTierState[];
	unknownMembers: readonly string[];
	localSignoffEnabled: boolean;
	selectedMemberId?: string | undefined;
}): RunnerVerificationSelection {
	const tag = Object.prototype.toString;
	if (
		!Array.isArray(input.members) ||
		!Array.isArray(input.unknownMembers) ||
		(input.localSignoffEnabled !== true &&
			input.localSignoffEnabled !== false) ||
		input.members.some(
			(member) =>
				tag.call(member) !== "[object Object]" ||
				(member.enabled !== true && member.enabled !== false) ||
				tag.call(member.id) !== "[object String]" ||
				member.id.trim().length === 0 ||
				(member.enabled &&
					(tag.call(member.backend) !== "[object String]" ||
						member.backend.trim().length === 0 ||
						tag.call(member.runsOn) !== "[object String]" ||
						member.runsOn.trim().length === 0)) ||
				(member.enabled &&
					(!Number.isSafeInteger(member.freeSlots) || member.freeSlots < 0)) ||
				(member.enabled &&
					member.freeSlots > 0 &&
					input.unknownMembers.includes(member.id)),
		)
	)
		return { kind: "wait", reason: "availability-unknown" };
	const ids = new Set(input.members.map((member) => member.id));
	if (
		ids.size !== input.members.length ||
		input.unknownMembers.some((id) => !ids.has(id))
	)
		return { kind: "wait", reason: "availability-unknown" };
	const runner = selectRunnerTier({
		members: input.members,
		currentLabels: [],
		selectedMemberId: input.selectedMemberId,
	});
	if (runner) return { kind: "runner", runner };
	if (input.members.some((member) => member.enabled && member.freeSlots > 0))
		return { kind: "wait", reason: "availability-unknown" };
	if (
		input.members.some(
			(member) => member.enabled && input.unknownMembers.includes(member.id),
		)
	)
		return { kind: "wait", reason: "availability-unknown" };
	return input.localSignoffEnabled
		? { kind: "local-signoff" }
		: { kind: "wait", reason: "no-capacity" };
}
