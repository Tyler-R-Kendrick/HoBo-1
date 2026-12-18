import {
	type SlotCatalog,
	type YardBindingRow,
	yardBindingRows,
} from "@hobo/core/provider-mapping";

import { DEFAULT_REGIONS } from "./manifest.js";
import {
	amplifyHosting,
	apiGateway,
	appRunner,
	auroraServerlessPostgres,
	cloudfrontSite,
	dynamodb,
	dynamodbDocument,
	ebsVolume,
	ec2Instance,
	ecs,
	eks,
	elasticacheRedis,
	lambda,
	rds,
	s3,
	secretsManager,
	sns,
	sqs,
	sqsFifo,
	ssmParameterStore,
} from "./slots.js";

export type AwsSlotCatalog = SlotCatalog;
export type AwsYardBindingRow = YardBindingRow;
export interface AwsYardSpec {
	readonly provider: "aws";
	readonly regions: readonly string[];
	readonly bindings: readonly AwsYardBindingRow[];
}

export interface AwsYardSpecOptions {
	readonly regions?: readonly string[];
}

export const AWS_DEFAULT_BINDINGS: AwsSlotCatalog = Object.freeze({
	web: Object.freeze([
		appRunner(),
		ecs.service(),
		eks.deployment(),
		amplifyHosting(),
		cloudfrontSite(),
	]),
	api: Object.freeze([apiGateway()]),
	service: Object.freeze([ec2Instance(), lambda(), ecs.task()]),
	data: Object.freeze([
		rds.postgres(),
		rds.mysql(),
		auroraServerlessPostgres(),
		dynamodbDocument(),
	]),
	kv: Object.freeze([dynamodb(), elasticacheRedis()]),
	bucket: Object.freeze([ebsVolume(), s3()]),
	queue: Object.freeze([sqs(), sqsFifo()]),
	topic: Object.freeze([sns()]),
	secretRef: Object.freeze([secretsManager(), ssmParameterStore()]),
});

export function awsYardSpec(options?: AwsYardSpecOptions): AwsYardSpec {
	return Object.freeze({
		provider: "aws",
		regions: Object.freeze([...(options?.regions ?? DEFAULT_REGIONS)]),
		bindings: yardBindingRows(AWS_DEFAULT_BINDINGS),
	});
}
