export const SEMCONV = Object.freeze({
	version: "1.41.0",
	schemaUrl: "https://opentelemetry.io/schemas/1.41.0",
} as const);

export const CD_INSTRUMENTATION_SCOPE = Object.freeze({
	name: "@hobo/cd-core",
	version: "0.0.1",
} as const);

export const CICD = Object.freeze({
	pipelineName: "cicd.pipeline.name",
	pipelineActionName: "cicd.pipeline.action.name",
	pipelineResult: "cicd.pipeline.result",
	pipelineRunId: "cicd.pipeline.run.id",
	pipelineRunState: "cicd.pipeline.run.state",
	pipelineRunUrlFull: "cicd.pipeline.run.url.full",
	pipelineTaskName: "cicd.pipeline.task.name",
	pipelineTaskRunId: "cicd.pipeline.task.run.id",
	pipelineTaskRunResult: "cicd.pipeline.task.run.result",
	pipelineTaskRunUrlFull: "cicd.pipeline.task.run.url.full",
	pipelineTaskType: "cicd.pipeline.task.type",
	systemComponent: "cicd.system.component",
	workerId: "cicd.worker.id",
	workerName: "cicd.worker.name",
	workerState: "cicd.worker.state",
} as const);

// public-contract: other registry keys @hobo/cd sets.
export const DEPLOYMENT_ENVIRONMENT_NAME =
	"deployment.environment.name" as const;
// public-contract: other registry keys @hobo/cd sets.
export const ERROR_TYPE = "error.type" as const;

export const HOBO_ATTR = Object.freeze({
	freightId: "hobo.freight.id",
	freightAlias: "hobo.freight.alias",
	campId: "hobo.camp.id",
	stationId: "hobo.station.id",
	yardId: "hobo.yard.id",
	pipelineNode: "hobo.cd.pipeline.node",
	promotionId: "hobo.cd.promotion.id",
	intent: "hobo.cd.intent",
	fanoutId: "hobo.cd.fanout.id",
	railDigest: "hobo.rail.digest",
	control: "hobo.policy.control",
	condition: "hobo.camp.condition",
	conditionStatus: "hobo.camp.condition.status",
	taintKey: "hobo.camp.taint.key",
	taintEffect: "hobo.camp.taint.effect",
	state: "state",
} as const);

// public-contract: semconv enum values @hobo/cd emits.
export const CICD_ACTION = Object.freeze({
	build: "BUILD",
	run: "RUN",
	sync: "SYNC",
} as const);

export type CicdResult =
	| "success"
	| "failure"
	| "error"
	| "timeout"
	| "cancellation"
	| "skip";

export type CicdRunState = "pending" | "executing" | "finalizing";

export type CicdTaskType = "build" | "test" | "deploy";

export const CICD_METRICS = Object.freeze({
	pipelineRunDuration: "cicd.pipeline.run.duration",
	pipelineRunActive: "cicd.pipeline.run.active",
	pipelineRunErrors: "cicd.pipeline.run.errors",
	systemErrors: "cicd.system.errors",
	workerCount: "cicd.worker.count",
} as const);

// public-contract: HoBo CD metric names (DORA, reconcile, fleet and policy).
export const CD_METRICS = Object.freeze({
	releaseDecision: "hobo.cd.release.decision",
	releaseAlert: "hobo.cd.release.alert",
	releaseExposure: "hobo.cd.release.observed_exposure",
	ingest: "hobo.cd.release.ingest_to_eligible",
	approval: "hobo.cd.release.approve_to_accepted",
	provider: "hobo.cd.release.provider_wait",
	stop: "hobo.cd.release.detection_to_stop",
	doraDeploymentFrequency: "hobo.cd.dora.deployment_frequency",
	doraLeadTime: "hobo.cd.dora.lead_time",
	doraChangeFailureRate: "hobo.cd.dora.change_failure_rate",
	doraTimeToRestore: "hobo.cd.dora.time_to_restore",
	reconcileLag: "hobo.cd.reconcile.lag",
	fanoutCamps: "hobo.cd.fanout.camps",
	failoverCount: "hobo.cd.failover.count",
	complianceNoncompliantRatio: "hobo.cd.compliance.noncompliant_ratio",
	policyShadowDivergence: "hobo.cd.policy.shadow_divergence",
	campCondition: "hobo.cd.camp.condition",
	campTaint: "hobo.cd.camp.taint",
	exportFailures: "hobo.cd.telemetry.export_failures",
	authzDecisions: "hobo.cd.authz.decisions",
	authzRefusals: "hobo.cd.authz.refusals",
} as const);

export const RELEASE_RESOURCE = Object.freeze({
	schema: "hobo.cd.correlation.version",
	service: "service.name",
	version: "service.version",
	environment: DEPLOYMENT_ENVIRONMENT_NAME,
	tenant: "hobo.tenant.id",
	project: "hobo.project.id",
	provider: "cloud.provider",
	region: "cloud.region",
	revision: "hobo.cd.revision",
	digest: "hobo.freight.digest",
	commit: "vcs.ref.head.revision",
	ciRun: CICD.pipelineRunId,
	cohort: "hobo.cd.cohort",
	layer: "hobo.observation.layer",
	trace: "hobo.cd.promotion.trace_id",
	span: "hobo.cd.promotion.span_id",
} as const);
