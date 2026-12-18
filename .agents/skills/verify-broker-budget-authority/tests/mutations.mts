import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	killCodeMutants,
	killModelMutants,
} from "../../../../scripts/checks/mutation-harness.mts";
import { checkProofs } from "../../../../scripts/checks/z3-proof.mts";

const skill = (relative: string) => fileURLToPath(new URL(`../${relative}`, import.meta.url));
const seconds = (name: string, fallback: number) => Number(process.env[name] ?? fallback) * 1000;

const commitResult = (flags: string) => ({ model: "BrokerCommitResult", constants: flags });
const entitlement = (flags: string) => ({ model: "BrokerEntitlement", constants: flags });
killModelMutants(
	skill("models"),
	[
		{
			label: "ambiguous commit result",
			...commitResult(
				"RejectAmbiguous = FALSE\n          FenceUncertain = TRUE\n          FenceThrown = TRUE\n          SeparateCommitFailure = TRUE",
			),
			invariant: "NoPrematureAcknowledgement",
		},
		{
			label: "reuse after ambiguous commit",
			...commitResult(
				"RejectAmbiguous = TRUE\n          FenceUncertain = FALSE\n          FenceThrown = TRUE\n          SeparateCommitFailure = TRUE",
			),
			invariant: "NoUseAfterAmbiguousCommit",
		},
		{
			label: "reuse after thrown commit",
			...commitResult(
				"RejectAmbiguous = TRUE\n          FenceUncertain = TRUE\n          FenceThrown = FALSE\n          SeparateCommitFailure = TRUE",
			),
			invariant: "NoUseAfterThrownCommit",
		},
		{
			label: "commit failure reported as denial",
			...commitResult(
				"RejectAmbiguous = TRUE\n          FenceUncertain = TRUE\n          FenceThrown = TRUE\n          SeparateCommitFailure = FALSE",
			),
			invariant: "NoCommitFailureAsDenial",
		},
		{
			label: "reentrant admission",
			model: "BrokerCommit",
			constants: "GuardReentry = FALSE",
			invariant: "NoOverlappingAdmissions",
		},
		{
			label: "active entitlement scope",
			...entitlement(
				"PreserveScope = FALSE\n          CheckReplayScope = TRUE\n          FenceUncertain = FALSE\n          AllowTerminalScopeRetarget = FALSE",
			),
			invariant: "ActiveClaimKeepsScope",
		},
		{
			label: "replayed entitlement scope",
			...entitlement(
				"PreserveScope = TRUE\n          CheckReplayScope = FALSE\n          FenceUncertain = FALSE\n          AllowTerminalScopeRetarget = FALSE",
			),
			invariant: "ReplayRejectsMismatch",
		},
		{
			label: "unused evidence",
			model: "BrokerBudget",
			constants: "Requests = {1, 2}",
			invariant: "ReleaseNeedsEvidence",
			before: "/\\ ~claimed[r] /\\ unusedEvidence[r] /\\ ~evidence[r]",
			after: "/\\ ~claimed[r]",
		},
		{
			label: "final evidence",
			model: "BrokerBudget",
			constants: "Requests = {1, 2}",
			invariant: "SettlementNeedsEvidence",
			before: '/\\ phase[r] \\in {"held", "uncertain"} /\\ claimed[r] /\\ evidence[r]',
			after: '/\\ phase[r] \\in {"held", "uncertain"} /\\ claimed[r]',
		},
		{
			label: "signed settlement",
			model: "BrokerFence",
			invariant: "SettledRequiresClaimAndProofs",
			before: '/\\ phase \\in {"held", "uncertain"} /\\ claimed /\\ Valid(candidate)',
			after: '/\\ phase \\in {"held", "uncertain"} /\\ claimed',
		},
		{
			label: "claimed release",
			model: "BrokerFence",
			invariant: "NoClaimedRelease",
			before: '/\\ phase \\in {"held", "uncertain"} /\\ ~claimed /\\ unusedWitness',
			after: '/\\ phase \\in {"held", "uncertain"}',
		},
	],
	{ baseline: true, timeoutMs: seconds("BROKER_MUTATION_TIMEOUT_SEC", 120) },
);

const properties = "test/budget-authority.property.test.ts";
const denials = "test/budget-admission-denial.test.ts";
const fenced = "test/fenced-budget-settlement.test.ts";
const admission = "admits only when every existing and requested exposure fits";
const dimensions = "keeps provider and entitlement exposure within their separate limits";
const claimed = "retains claimed or uncertain holds through replay until evidence-backed settlement";
const commit = "does not acknowledge an operation when its journal commit fails";
const reentry = "serializes journal callbacks that attempt another admission";
const ambiguous = "fails closed after a commit returns an asynchronous or ambiguous result";
const scope = "preserves the scope of active zero-unit entitlement claims";
const signed = "receiver-bound budget settlement generated histories";
const authority = "src/budget-authority.ts";
const settlement = "src/budget-fence-settlement.ts";
const property = (output: string) => output.includes("Property failed after");
const assertion = (output: string) =>
	output.includes("AssertionError") || output.includes("Property failed after");
const mutant = (
	label: string,
	source: string,
	before: string,
	after: string,
	test: string,
	pattern: string,
	propertyRun: boolean,
) => ({ label, source, before, after, test, pattern, killed: propertyRun ? property : assertion });

killCodeMutants({
	pkg: "packages/internal/economics/broker",
	config: skill("models/vitest.config.mts"),
	restore: [properties, denials, fenced],
	timeoutMs: seconds("BROKER_MUTATION_TIMEOUT_SEC", 600),
	env: (directory) => {
		const cache = path.join(directory, "vitest-cache");
		mkdirSync(cache);
		return { BROKER_MUTANT_CACHE: cache };
	},
	cases: [
		mutant("ambiguous commit result", authority, "committed !== null && Object(committed) === committed", "committed instanceof Promise", properties, ambiguous, true),
		mutant("uncertain commit reuse", authority, "if (commitOutcomeUncertain)", "if (false && commitOutcomeUncertain)", properties, ambiguous, true),
		mutant("thrown commit reuse", authority, "} catch (error) {\n\t\t\tcommitOutcomeUncertain = true;\n\t\t\tthrow new Error", "} catch (error) {\n\t\t\tcommitOutcomeUncertain = false;\n\t\t\tthrow new Error", denials, "rejects reuse after a durable commit failure while retaining its cause", false),
		mutant("commit failure reported as denial", authority, 'throw new Error("budget commit outcome uncertain; reopen the authority", {\n\t\t\t\tcause: error,\n\t\t\t});', "throw error;", denials, "does not classify a commit exception as a denial", true),
		mutant("unresolved exposure", authority, "snapshot.unresolvedMicros,\n\t\t\tsnapshot.recoveryReserveMicros", "0,\n\t\t\tsnapshot.recoveryReserveMicros", properties, admission, true),
		mutant("provider holds", authority, "account.reservedMicros,\n\t\t\t\taccount.externalCommittedMicros", "0,\n\t\t\t\taccount.externalCommittedMicros", properties, dimensions, true),
		mutant("entitlement holds", authority, "add(bucket.reservedUnits, claim.units)", "add(0, claim.units)", properties, dimensions, true),
		mutant("claimed release", authority, 'status === "released" && existing.executionDigest', 'status === "released" && false', properties, claimed, true),
		mutant("commit before state", authority, "\t\tcommitting = true;", "\t\tcurrent = clone(BudgetLedgerSnapshotSchema, next);\n\t\treservations = new Map(rows);\n\t\tcommitting = true;", properties, commit, true),
		mutant("reentrant commit", authority, 'if (committing) throw new Error("budget authority mutation during commit");', 'if (false) throw new Error("budget authority mutation during commit");', properties, reentry, true),
		mutant("zero-unit configuration", authority, "active().some((row) =>\n\t\t\t\t\t\t\trow.entitlementClaims.some((claim) =>\n\t\t\t\t\t\t\t\tsameEntitlementScope(claim, old),\n\t\t\t\t\t\t\t),\n\t\t\t\t\t\t)", "false", properties, scope, false),
		mutant("replayed unit", authority, "[row.kind, row.bucketId, row.unit]);", "[row.kind, row.bucketId]);", properties, scope, false),
		mutant("replayed period", authority, "(row.identity === undefined ||\n\t\t\t\t\t\t\t\t\tbucket.periodId === row.identity.periodId),", "true,", properties, scope, false),
		mutant("receiver signature", settlement, "!verify(\n\t\t\t\tnull,\n\t\t\t\tBuffer.from(canonicalFenceOperationReceipt(body)),", "false && !verify(\n\t\t\t\tnull,\n\t\t\t\tBuffer.from(canonicalFenceOperationReceipt(body)),", fenced, signed, true),
		mutant("finance signature", settlement, "!verify(\n\t\t\t\tnull,\n\t\t\t\tBuffer.from(payload),", "false && !verify(\n\t\t\t\tnull,\n\t\t\t\tBuffer.from(payload),", fenced, signed, true),
	],
});

const proof = (name: string) => skill(`proof/${name}`);
await checkProofs(
	[
		{ proof: proof("broker_induction.mts") },
		{ proof: proof("scope_induction.mts") },
		...([
			["broker_induction.mts", "BROKER_PROOF_MUTATION", "omit-unresolved", "FAIL admit complete liability bound"],
			["scope_induction.mts", "BROKER_SCOPE_PROOF_MUTATION", "omit-unit", "FAIL revise scope while retaining active claims"],
			["scope_induction.mts", "BROKER_SCOPE_PROOF_MUTATION", "omit-period", "FAIL revise scope while retaining active claims"],
		 ] as const).map(([name = "", variable = "", value = "", fails]) => ({
			proof: proof(name),
			env: { [variable]: value },
			expect: "counterexample" as const,
			label: value,
			fails,
		})),
	],
	{ unset: ["BROKER_PROOF_MUTATION", "BROKER_SCOPE_PROOF_MUTATION"] },
);
