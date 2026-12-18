import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OWNER_READ_ATTEMPTS } from "../../../../apps/cli/src/owner-device-failure.js";
import { createModelCheck } from "../../../../scripts/lib/model-check.mts";

const scratch = mkdtempSync(join(tmpdir(), "hobo-owner-model-"));

function model(name: string) {
	const read = (extension: string) =>
		readFileSync(
			new URL("../models/" + name + "." + extension, import.meta.url),
			"utf8",
		);
	const source = read("tla");
	const config = read("cfg");
	const check = createModelCheck(scratch, name);
	return {
		config,
		mutate(label: string, invariant: string, before: string, after: string) {
			assert.equal(source.split(before).length, 2, label);
			check(label, source.replace(before, after), config, invariant);
		},
		witness(unreachable: string) {
			check(
				"Witness" + unreachable,
				source,
				config + "\nINVARIANT " + unreachable + "\n",
				unreachable,
			);
		},
	};
}

try {
	const exchange = model("OwnerExchange");
	assert.equal(
		Number(exchange.config.match(/^CONSTANT Limit = (\d+)$/mu)?.[1]),
		OWNER_READ_ATTEMPTS,
	);
	exchange.mutate(
		"IgnoreLimit",
		"BoundedCalls",
		"calls + 1 = Limit",
		"calls = Limit",
	);
	exchange.mutate(
		"RepeatAction",
		"NoActionReplay",
		"~initial \\/ reply",
		"FALSE \\/ reply",
	);
	exchange.mutate(
		"ReissueDenied",
		"DoubleDenialStops",
		'first = "offline" /\\ reply',
		"TRUE /\\ reply",
	);
	exchange.mutate(
		"SkipLookup",
		"SecondPacket",
		'ELSE "recover"',
		'ELSE "submit"',
	);
	exchange.witness("NoLateProcessing");
	exchange.witness("NoRecoveredReply");
	exchange.witness("NoDoubleDenial");
	const recovery = model("OwnerRecovery");
	assert.equal(
		Number(recovery.config.match(/^CONSTANT Limit = (\d+)$/mu)?.[1]),
		OWNER_READ_ATTEMPTS,
	);
	recovery.mutate(
		"PromptAgain",
		"ReuseOnly",
		'THEN phase ELSE "stopped"',
		'THEN phase ELSE "prompt"',
	);
	recovery.mutate(
		"KeepApproval",
		"FreshConsent",
		"host + 1 /\\ phase' = \"probe\" /\\ approved' = 0",
		"host + 1 /\\ phase' = \"probe\" /\\ approved' = approved",
	);
	for (const outcome of [
		"absent",
		"wrongScope",
		"rotated",
		"corrupt",
		"deleted",
		"expired",
		"revoked",
		"denied",
		"cancelled",
	]) {
		recovery.mutate(
			"Trust" + outcome,
			"OnlyVerified",
			'IF result\' = "ready"',
			'IF result\' \\in {"ready", "' + outcome + '"}',
		);
	}
	recovery.mutate(
		"RetryAll",
		"OnlyTransient",
		'result\' = "busy" /\\ attempts',
		"attempts",
	);
	recovery.mutate(
		"RetryOverflow",
		"BoundedReads",
		"attempts < Limit - 1",
		"attempts < Limit",
	);
	for (const invariant of [
		"NoRestartSuccess",
		"NoExhaustion",
		"NoLateRevocation",
	])
		recovery.witness(invariant);

	const handoff = model("OwnerHandoff");
	handoff.mutate(
		"RecoverAfterExpiry",
		"BoundReply",
		"Recover == /\\ active",
		"Recover == /\\ TRUE",
	);
	handoff.mutate(
		"RecoverAfterPoll",
		"BoundReply",
		"active /\\ awaiting\n",
		"active /\\ TRUE\n",
	);
	handoff.mutate("CrossPeer", "BoundReply", "peer' = epoch", "TRUE");
	handoff.mutate("DifferentBody", "BoundReply", "exactBody' = TRUE", "TRUE");
	handoff.mutate("StaleTicket", "RotatedTicket", "ticketUsed' = epoch", "TRUE");
	handoff.mutate(
		"RepeatAnswer",
		"OneAnswer",
		"answers = 0 /\\ answers'",
		"answers < 2 /\\ answers'",
	);
	handoff.witness("NoRecoveredRotation");

	const delivery = model("PairedDelivery");
	delivery.mutate(
		"ReplayUncertain",
		"NoReplay",
		'TRUE /\\ phase\' = "closed"',
		'TRUE /\\ phase\' = "check"',
	);
	delivery.mutate(
		"IgnoreSession",
		"RequiresActiveSession",
		"IF active' THEN",
		"IF TRUE THEN",
	);
	delivery.mutate(
		"SkipPreview",
		"QualifiedBeforeProduction",
		'phase = "send" /\\ qualified',
		'phase = "send" /\\ TRUE',
	);
	delivery.mutate(
		"OtherFreight",
		"IdenticalFreight",
		"IF matched' THEN",
		"IF TRUE THEN",
	);
	delivery.witness("NoCorrectedPromotion");
	delivery.witness("NoLateAmbiguity");
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
