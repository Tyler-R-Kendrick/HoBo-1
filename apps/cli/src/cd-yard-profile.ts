import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";
import { planIdentity } from "@hobo/cd-core/promotion";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import {
	checkYardProfile,
	parseCdController,
	parseYardRecord,
} from "./_generated/cue/controller/parse.js";
import type {
	YardAssignment,
	YardProfile,
	YardRecord,
} from "./_generated/cue/controller/types.js";
import { readProductionFile } from "./cd-production-authority.js";

export function yardRecordPath(home: string) {
	return join(home, "release-yard-enrollment.json");
}

function invalid(): never {
	throw new Error("Invalid Yard enrollment.");
}

export async function readYardRecord(home: string): Promise<YardRecord> {
	const directory = await lstat(home);
	if (
		!directory.isDirectory() ||
		directory.mode & 0o022 ||
		(process.getuid && directory.uid !== process.getuid()) ||
		(await realpath(home)) !== home
	)
		return invalid();
	try {
		const bytes = await readProductionFile(yardRecordPath(home));
		const record = parseYardRecord(
			parseBudgetPolicyDocumentJson(bytes.toString("utf8")),
		);
		if (!record.sequence || (!record.current && !record.previous))
			return invalid();
		return record;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return { v: 1, sequence: 0 };
		throw error;
	}
}

export function yardScope(
	{ tenant, yard }: YardProfile,
	assignment: Omit<YardAssignment, "scopeDigest">,
) {
	const { policy, ...selection } = yard;
	return planIdentity([
		tenant,
		selection,
		policy.stepId,
		policy.credentialRef,
		assignment,
	]);
}

export function yardController(profile: YardProfile, current?: YardAssignment) {
	const { tenant, yard } = profile;
	if (!current) return parseCdController({ v: 1, tenant });
	const { scopeDigest, kind, ...assignment } = current;
	if (
		scopeDigest !== yardScope(profile, { kind, ...assignment }) ||
		assignment.tenant !== tenant ||
		assignment.memberKey !== yard.memberKey ||
		assignment.target.provider !== "yard" ||
		assignment.target.app !== yard.app ||
		assignment.target.campId !== yard.campId ||
		/^owner:\/\/HOBO_CD_(?:OPERATOR|RELEASE|SVID)/iu.test(
			yard.policy.credentialRef,
		)
	)
		return invalid();
	const { topologyDigest, grantsDigest, requireProbe } = yard;
	return parseCdController({
		v: 1,
		tenant,
		active: {
			...yard.policy,
			...assignment,
			selectionJson: JSON.stringify({
				topologyDigest,
				grantsDigest,
				kind,
				requireProbe,
			}),
		},
	});
}

export async function readControllerRegistration(
	home: string,
	tenant: string,
	token: string,
) {
	const input = parseBudgetPolicyDocumentJson(token);
	const profile = checkYardProfile(input);
	if (!profile.ok) return parseCdController(input);
	if (profile.value.tenant !== tenant) return invalid();
	return yardController(profile.value, (await readYardRecord(home)).current);
}
