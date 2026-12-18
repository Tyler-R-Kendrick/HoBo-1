import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { runModelCheck } from "../../../../scripts/lib/model-check.mts";

const scratch = mkdtempSync(join(tmpdir(), "hobo-impact-gate-model-"));
try {
	const models = {
		RunnerParity: {
			BindTree: "SameTree",
			BindBase: "SameBase",
			RequireFrozen: "FrozenInstall",
			RequireBuild: "CleanOutputs",
			RequireOwners: "OwnerCoverage",
			RequirePromotion: "FullDiff",
			RequireWide: "WideCoverage",
			ManualOnly: "ManualProof",
			RejectFailure: "NoKnownFailure",
		},
		ImpactGate: {
			CheckSubset: "WorkCannotGrow",
			KeepGate: "Sound",
			UniqueShard: "ExactOnce",
			RequireKnownDiff: "Sound",
			RequireReconstruction: "ReconstructionSafe",
		},
		ColdMergeGate: {
			RequireIdentity: "TrustedScope",
			HonorCache: "UsesCache",
			RequireBuild: "CheckedGeneratedFiles",
			RequireToolchain: "VersionToolReady",
			RequireContracts: "ContractBarrier",
			RequireActionLock: "ActionLockBarrier",
			RequirePlugin: "PluginBarrier",
			EnforceDeadline: "TimeBudget",
		},
		RootTypecheck: {
			RequireCold: "ColdOnly",
			RequireClosure: "ClosedGraph",
			RequireNative: "Prerequisites",
			RequireBatch: "Prerequisites",
			RequireRoot: "FreshRoot",
		},
		CacheReuse: {
			VerifyIdentity: "NoUnsafeReuse",
			RequireSuccess: "NoUnsafeReuse",
			UseEligible: "MaximalReuse",
		},
		ValidationPool: {
			RequirePlan: "ExactAssignment",
			RequireSuccess: "SuccessfulWorkers",
			RequireCoverage: "CoveredSuites",
			RequireIndependent: "SharedSuitesJoined",
			RequireRevision: "SameRevision",
			RequireRuntime: "CompatibleCheckpoint",
		},
		SuiteReuse: {
			RequirePR: "CurrentPullRequest",
			RequireBatch: "SuccessfulBatch",
			RequireWhole: "CompleteSuite",
			RequireEquivalent: "PreserveOtherChecks",
		},
		WorkspaceCheckpoints: {
			BuildBarrier: "NoTestBeforeBuild",
			CompleteEvidence: "NoIncompleteCheckpoint",
			RetainGate: "PreserveChecks",
			IndependentScratch: "NoUnsafeScratch",
			NoBlindCache: "NoStaleTestCache",
			ShareBuild: "OneSharedBuild",
			RespectCapacity: "WorkerCapacity",
		},
		FabricRunLifecycle: {
			RequireUniqueArtifact: "NoUnsafeReuse",
			RequireGreenSource: "NoUnsafeReuse",
			RequireBinding: "NoUnsafeReuse",
			RetainPlanOnTimeout: "KeepPlanOnUnavailableEvidence",
			RequireSuccessfulRun: "NoSuccessAfterFailure",
			RequireSuccessfulCheckpoint: "NoCheckpointAfterFailure",
			RequireCompleteRun: "SuccessRequiresCoverage",
		},
		McpReleaseHandoff: {
			VerifyCli: "VerifiedCli",
			RequireChecks: "PreservesLiveChecks",
			SkipWorkspaceSetup: "NoWorkspaceSetup",
			VerifyLoadedImage: "MatchingImage",
			ReuseMatchingImage: "MaximalImageReuse",
			PreserveHostedPins: "HostedRunnerCanBuild",
		},
		StableReleaseFanout: {
			CheckAllResults: "EveryJournalSettled",
			RequirePass: "FailuresPreventTag",
			IsolateJournals: "SharedJournalsSerialize",
			CheckCapacity: "BoundedFanout",
		},
		SkipPropagation: {
			PartsStatusFunction: "MergeGroupSound",
			GateStatusFunction: "MergeGroupSound",
			GateAlways: "GateSound",
			GateReadsPlan: "GateSound",
			GateReadsParts: "GateSound",
		},
		ReleaseStage: {
			KeepAffectedCandidate: "AffectedCandidate",
			KeepHarnessManual: "ManualIsolation",
			RequireScheduledQualification: "ProductionAdmission",
			BindReleaseRevision: "CandidateRevision",
			RequireCandidatePass: "CandidateRequired",
			RequireAllReports: "ReportCompletion",
			PreserveLegacyConclusion: "QueueAdmission",
			RequirePackAfterCandidate: "PackedCandidate",
		},
	};
	for (const [model, invariants] of Object.entries(models)) {
		const filename = `${model}.tla`;
		copyFileSync(
			fileURLToPath(new URL(`../models/${filename}`, import.meta.url)),
			join(scratch, filename),
		);
		for (const [badFlag, invariant] of Object.entries(invariants)) {
			const flags = Object.keys(invariants).map(
				(flag) => `${flag} = ${flag !== badFlag ? "TRUE" : "FALSE"}`,
			);
			writeFileSync(
				join(scratch, "Mutant.cfg"),
				`CONSTANTS ${flags.join("\n")}\nSPECIFICATION Spec\nINVARIANT ${invariant}\nCHECK_DEADLOCK FALSE\n`,
			);
			const result = runModelCheck(
				[
					"-workers",
					"1",
					"-metadir",
					join(scratch, `${model}-${badFlag}-states`),
					"-config",
					"Mutant.cfg",
					filename,
				],
				{ cwd: scratch },
			);
			if (result.error) throw result.error;
			assert.equal(result.signal, null);
			assert.notEqual(result.status, 0);
			assert.match(
				result.stdout,
				new RegExp(`Invariant ${invariant} is violated`, "u"),
				`${badFlag} exited ${result.status ?? result.signal}\n${result.stdout}\n${result.stderr}`,
			);
			console.log(`Expected counterexample for ${badFlag}: ${invariant}`);
		}
	}
} finally {
	rmSync(scratch, { recursive: true, force: true });
}
