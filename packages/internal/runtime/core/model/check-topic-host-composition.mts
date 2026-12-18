import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModelCheck } from "../../../../../scripts/lib/model-check.mts";

const root = dirname(fileURLToPath(import.meta.url));
const model = readFileSync(join(root, "TopicHostComposition.tla"), "utf8");
const config = readFileSync(join(root, "TopicHostComposition.cfg"), "utf8");
const scratch = mkdtempSync(join(tmpdir(), "hobo-topic-composition-model-"));

const check = createModelCheck(scratch, "TopicHostComposition");

function mutate(before: string, after: string): string {
	if (model.split(before).length !== 2)
		throw new Error("model mutation target changed");
	return model.replace(before, after);
}
try {
	check("TopicHostComposition", model, config);
	for (const witness of [
		"WitnessA",
		"WitnessB",
		"WitnessRevokedPending",
		"WitnessUnknown",
		"WitnessLimits",
		"WitnessTimeout",
		"WitnessClockFailure",
		"WitnessRejectedLifecycle",
		"WitnessRejectedRoutes",
		"WitnessRejectedNesting",
	])
		check(
			`TopicHostComposition${witness}`,
			model,
			`${config}\nINVARIANT ${witness}\n`,
			witness,
		);
	const acceptance = String.raw`/\ decision = "unchecked" /\ sameLifecycle /\ uniqueRoutes /\ flatSources /\ Current`;
	for (const guard of [
		"sameLifecycle",
		"uniqueRoutes",
		"flatSources",
		"Current",
	])
		check(
			`TopicHostAccept${guard}`,
			mutate(acceptance, acceptance.replace(` /\\ ${guard}`, "")),
			config,
			"ValidConstruction",
		);
	const dispatch = String.raw`/\ decision = "accepted" /\ phase = "idle" /\ Current /\ grant`;
	for (const guard of ["Current", "grant"])
		check(
			`TopicHostDispatch${guard}`,
			mutate(dispatch, dispatch.replace(` /\\ ${guard}`, "")),
			config,
			"ValidDispatch",
		);
	const disclose = String.raw`/\ phase = "pending" /\ Current /\ grant`;
	for (const guard of ["Current", "grant"])
		check(
			`TopicHostDisclose${guard}`,
			mutate(disclose, disclose.replace(` /\\ ${guard}`, "")),
			config,
			"ValidDisclosure",
		);
	const limit = String.raw`/\ decision = "accepted" /\ Current /\ checked = 2 /\ sameLimits /\ ~limitsExpired /\ clockOk /\ ~limitsAvailable`;
	for (const guard of [
		"Current",
		"checked = 2",
		"sameLimits",
		"~limitsExpired",
		"clockOk",
	])
		check(
			`TopicHostLimits${guard.replaceAll(/[^A-Za-z0-9]/gu, "")}`,
			mutate(limit, limit.replace(` /\\ ${guard}`, "")),
			config,
			"ValidLimits",
		);
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
