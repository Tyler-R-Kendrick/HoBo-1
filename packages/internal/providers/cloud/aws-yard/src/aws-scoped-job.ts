import {
	type JobPort,
	type JobSubmitOutcome,
	type JobSubmitRequest,
	parseJobSubmitRequest,
} from "@hobo/core/job";

const freeze = Object.freeze;
const setPrototype = Object.setPrototypeOf;
function outcome<T extends JobSubmitOutcome>(value: T): T {
	setPrototype(value, null);
	return freeze(value);
}
export function scopeAwsJob(port: JobPort, live: () => boolean): JobPort {
	const permitted = () => {
		try {
			return live() === true;
		} catch {
			return false;
		}
	};
	return freeze({
		async submit(input: JobSubmitRequest): Promise<JobSubmitOutcome> {
			let request: JobSubmitRequest;
			try {
				request = parseJobSubmitRequest(input);
			} catch {
				return outcome({ status: "rejected", code: "invalid-argument" });
			}
			if (!permitted())
				return outcome({ status: "rejected", code: "unauthorized" });
			try {
				const result = await port.submit(request);
				return permitted()
					? result
					: outcome({ status: "unknown", attemptId: request.attemptId });
			} catch {
				return outcome({ status: "unknown", attemptId: request.attemptId });
			}
		},
	});
}
