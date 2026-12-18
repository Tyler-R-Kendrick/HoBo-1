import { expect, it } from "vitest";
import { summarizePilot } from "../src/pilot.js";

const owner = {
	slot: 1,
	visitToApprovalMs: 100,
	readyMs: 10,
	accessMs: 20,
	modelMs: 30,
	replyMs: 600000,
	retries: 0,
	outcome: "useful",
	terminalCommands: 0,
	configurationEdits: 0,
	reopened: true,
	understoodEstimate: true,
	cleanedUp: true,
	criticalIncident: false,
} as const;

it("keeps ten owners in the denominator across retries and counts stage samples separately", () => {
	const rows = Array.from({ length: 8 }, (_, index) => ({
		...owner,
		slot: index + 1,
		replyMs: 600000 - index,
	}));
	const result = summarizePilot([
		...rows,
		{ ...owner, slot: 9, retries: 2, outcome: "timeout", replyMs: null },
		{
			...owner,
			slot: 10,
			outcome: "abandoned",
			modelMs: null,
			replyMs: null,
			cleanedUp: false,
		},
	]);
	expect(result).toMatchObject({
		halt: false,
		observed: 10,
		independentReplies: 8,
		retries: 2,
		cleanedUp: 9,
		outcomes: { timeout: 1, abandoned: 1 },
		ready: { count: 10 },
		model: { count: 9 },
		reply: { count: 8, medianMs: 599996.5, p90Ms: 600000 },
		visitToReply: { medianMs: 600096.5 },
	});
});

it("flags a critical incident immediately and excludes coached, manual and late replies", () => {
	expect(
		summarizePilot([
			{ ...owner, criticalIncident: true, outcome: "coached" },
			{ ...owner, slot: 2, terminalCommands: 1 },
			{ ...owner, slot: 3, replyMs: 600001 },
			{ ...owner, slot: 4, configurationEdits: 1 },
		]),
	).toMatchObject({
		halt: true,
		observed: 4,
		independentReplies: 0,
		terminalUsers: 1,
		configurationUsers: 1,
	});
});

it("rejects repeated owners, missing stages and inconsistent outcomes", () => {
	expect(summarizePilot([]).reply).toEqual({
		count: 0,
		medianMs: null,
		p90Ms: null,
	});
	expect(() => summarizePilot([owner, owner])).toThrow();
	for (const row of [
		{ ...owner, slot: 11 },
		{ ...owner, replyMs: null },
		{ ...owner, modelMs: null },
		{ ...owner, readyMs: 21 },
		{ ...owner, retries: -1 },
	])
		expect(() => summarizePilot([row])).toThrow();
});
