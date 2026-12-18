import { create } from "@bufbuild/protobuf";
import type { HealthSource } from "@hobo/cd-core";
import {
	cohortSelector,
	credentialFor,
	httpsEndpoint,
	invalid,
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	parseJsonText,
	refuse,
	requestJson,
	type SourceDeps,
	samplesOutcome,
	sampleValue,
} from "@hobo/cd-core/verification/adapter";
import {
	type CloudWatchMetricStat,
	CloudWatchMetricStatSchema,
} from "./_generated/metrics_pb.js";
import { healthSourceIds } from "./health-ids.js";
import { signV4 } from "./sigv4.js";

export const CLOUDWATCH_TARGET = "GraniteServiceVersion20100801.GetMetricData";
const REGIONAL_HOST =
	/^monitoring\.([a-z]{2}(?:-[a-z]+)+-\d)\.amazonaws\.com(?:\.cn)?$/;
const MAX_PAGES = 10;

function parseMetricStat(text: string): CloudWatchMetricStat | undefined {
	const value = parseJsonText(text);
	if (!isJsonObject(value)) return undefined;
	const { namespace, metricName, stat, period, dimensions } = value;
	if (
		!isJsonString(namespace) ||
		!isJsonString(metricName) ||
		!isJsonString(stat)
	)
		return undefined;
	if (!isJsonNumber(period) || !Number.isInteger(period) || period < 1)
		return undefined;
	const dims: Record<string, string> = {};
	if (dimensions !== undefined) {
		if (!isJsonObject(dimensions)) return undefined;
		for (const [name, dim] of Object.entries(dimensions)) {
			if (!isJsonString(dim)) return undefined;
			dims[name] = dim;
		}
	}
	return create(CloudWatchMetricStatSchema, {
		namespace,
		metricName,
		stat,
		period,
		dimensions: dims,
	});
}

export function createCloudWatchSource(deps: SourceDeps): HealthSource {
	return {
		kind: healthSourceIds.CLOUDWATCH,

		async query(input, ctx) {
			const { query } = input;
			const endpoint = httpsEndpoint(query);
			if (!endpoint.ok) return endpoint;
			const region = REGIONAL_HOST.exec(endpoint.value.host)?.[1];
			if (!region)
				return refuse(
					"health-source-endpoint-invalid",
					`${query.name}: endpoint_ref must be https://monitoring.<region>.amazonaws.com`,
					query.name,
				);
			const stat = parseMetricStat(query.query);
			if (!stat)
				return refuse(
					"health-source-query-invalid",
					`${query.name}: query must be a JSON metric stat`,
					query.name,
				);
			const selector = cohortSelector(query, input.cohort);
			if (!selector.ok) return selector;
			const credential = await credentialFor(deps, query, input.campId);
			if (!credential.ok) return credential;
			const { accessKeyId, secretAccessKey, sessionToken } = credential.value;
			if (!accessKeyId || !secretAccessKey) {
				return refuse(
					"health-source-credential-unavailable",
					`${query.name}: credential must hold accessKeyId and secretAccessKey`,
					query.name,
				);
			}
			const dimensions = Object.entries(stat.dimensions)
				.sort(([a], [b]) => (a < b ? -1 : 1))
				.map(([Name, Value]) => ({ Name, Value }));
			if (selector.value)
				dimensions.push({
					Name: selector.value.label,
					Value: selector.value.value,
				});
			const url = new URL("/", endpoint.value);
			const values: number[] = [];
			let nextToken: string | undefined;
			for (let page = 0; page < MAX_PAGES; page += 1) {
				const request = {
					MetricDataQueries: [
						{
							Id: "q0",
							MetricStat: {
								Metric: {
									Namespace: stat.namespace,
									MetricName: stat.metricName,
									Dimensions: dimensions,
								},
								Period: stat.period,
								Stat: stat.stat,
							},
							ReturnData: true,
						},
					],
					StartTime: Math.floor(input.fromMs / 1000),
					EndTime: Math.floor(input.toMs / 1000),
					ScanBy: "TimestampAscending",
					NextToken: nextToken,
				};
				const body = JSON.stringify(request);
				const headers = signV4({
					method: "POST",
					url: url.toString(),
					headers: {
						accept: "application/json",
						"content-type": "application/x-amz-json-1.0",
						"x-amz-target": CLOUDWATCH_TARGET,
					},
					body,
					region,
					service: "monitoring",
					credentials: sessionToken
						? { accessKeyId, secretAccessKey, sessionToken }
						: { accessKeyId, secretAccessKey },
					atMs: ctx.now(),
				});
				const response = await requestJson(deps, {
					method: "POST",
					url,
					headers,
					body,
					subject: query.name,
				});
				if (!response.ok) return response;
				const answer = response.value;
				if (!isJsonObject(answer) || !isJsonArray(answer.MetricDataResults))
					return invalid(
						query.name,
						"CloudWatch answer has no MetricDataResults",
					);
				for (const result of answer.MetricDataResults) {
					if (!isJsonObject(result) || !isJsonArray(result.Values))
						return invalid(query.name, "malformed MetricDataResult");
					if (
						result.StatusCode === "Forbidden" ||
						result.StatusCode === "InternalError"
					) {
						return refuse(
							"health-source-http-error",
							`CloudWatch status ${String(result.StatusCode)}`,
							query.name,
						);
					}
					for (const raw of result.Values) {
						const value = sampleValue(raw);
						if (value !== undefined) values.push(value);
					}
				}
				nextToken =
					isJsonString(answer.NextToken) && answer.NextToken !== ""
						? answer.NextToken
						: undefined;
				if (!nextToken) return samplesOutcome(values, input.fromMs, input.toMs);
			}
			return refuse(
				"health-source-response-invalid",
				`${query.name}: more than ${MAX_PAGES} pages of data; narrow the period`,
				query.name,
			);
		},
	};
}
