import {
	createDispatcherRegistry,
	createReservationLedger,
	decideDispatch,
	replayDispatchDecision,
} from "../../src/dispatcher.js";
import { decideQuotedDispatch } from "../../src/quoted-dispatch.js";
import {
	dispatchQuoteScenario,
	staleDispatchQuoteScenario,
} from "../quoted-dispatch-fixtures.js";

const ids = ["z", "ä"];
const registration =
	process.env.HOBO_TEST_REVERSE === "1" ? [...ids].reverse() : ids;
const registry = createDispatcherRegistry(
	registration.map((providerId) => ({
		providerId,
		category: "runner",
		listUnitCost: 1,
	})),
);
const ledgerView = {
	view: "CreditLedgerView",
	seq: 0,
	accounts: ids.map((providerId) => ({
		providerId,
		dimension: "runner.minutes",
		listUnitCost: 1,
		freeHeadroom: 0,
		budgetCap: 5,
		spendToDate: 0,
	})),
};
const decision = decideDispatch({
	registry,
	ledgerView,
	category: "runner",
	dispatchId: "locale",
	units: 1,
});
if (!decision.ok) throw new Error("missing decision");
const replayInput = { ...decision.replayInput };
const replay = replayDispatchDecision(
	process.env.HOBO_TEST_REPLAY_INPUT
		? JSON.parse(process.env.HOBO_TEST_REPLAY_INPUT)
		: replayInput,
);
const quoted = decideQuotedDispatch({
	dispatchId: "quoted-locale",
	category: "runner",
	candidates: registration.map((providerId) => ({
		providerId,
		scenario: dispatchQuoteScenario("same", "0.1"),
	})),
});
if (!quoted.ok) throw new Error("missing quoted decision");
const rejected = decideQuotedDispatch({
	dispatchId: "quoted-rejected",
	category: "runner",
	candidates: registration.map((providerId) => ({
		providerId,
		scenario: staleDispatchQuoteScenario("same"),
	})),
});
const ledger = createReservationLedger({
	view: "CreditLedgerView",
	seq: 0,
	asOf: "2026-01-01T00:00:00Z",
	accounts: [
		{
			providerId: "p",
			dimension: "runner.minutes",
			listUnitCost: 1,
			freeHeadroom: 2,
			credits: registration.map((creditId) => ({
				creditId,
				freeHeadroom: 1,
				expiresAt: "2027-01-01T00:00:00Z",
			})),
		},
	],
});
const reserved = ledger.reserve({
	providerId: "p",
	dimension: "runner.minutes",
	reservationId: "credit",
	units: 1,
	expectedSeq: 0,
});
if (!reserved.ok) throw new Error("missing reservation");
console.log(
	JSON.stringify({
		locale: Intl.Collator().resolvedOptions().locale,
		event: decision.dispatchEvent,
		replayInput,
		replayEvent: replay.dispatchEvent,
		quotedSelected: quoted.selectedProvider,
		quotedOrder: quoted.ranking.map((candidate) => candidate.providerId),
		rejectedOrder: rejected.rejectedCandidates.map(
			(candidate) => candidate.providerId,
		),
		consumed: reserved.reservation.consumption?.credits.map(
			(credit) => credit.creditId,
		),
	}),
);
