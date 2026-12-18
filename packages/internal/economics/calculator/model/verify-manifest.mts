import { readFileSync } from "node:fs";
import {
	parseCommercialRequest,
	parseComparisonRequest,
} from "../dist/index.js";
import { certifyCommercial } from "./verify-commercial.mts";
import { certifyComparison } from "./verify-comparison.mts";

const [kind, ...paths] = process.argv.slice(2);
if (!paths.length || (kind !== "commercial" && kind !== "comparison"))
	throw new Error(
		"Usage: node model/verify-manifest.mts commercial|comparison request.json ...",
	);
for (const path of paths) {
	const input: unknown = JSON.parse(readFileSync(path, "utf8"));
	if (kind === "commercial") {
		const { checks, report } = certifyCommercial(parseCommercialRequest(input));
		console.log(
			JSON.stringify({
				path,
				checks,
				status: report.status,
				visits: report.visits,
				reason: report.status === "rejected" ? report.reason : undefined,
			}),
		);
		if (report.status === "rejected") process.exitCode = 1;
		if (report.status === "incomplete" && process.exitCode !== 1)
			process.exitCode = 2;
	} else {
		const certificate = certifyComparison(parseComparisonRequest(input));
		if ("rejection" in certificate) {
			console.log(
				JSON.stringify({
					path,
					checks: certificate.checks,
					...certificate.rejection,
				}),
			);
			process.exitCode = 1;
			continue;
		}
		const { checks, report } = certificate;
		const offers = report.map(({ id, status }) => ({ id, status }));
		console.log(JSON.stringify({ path, checks, offers }));
		if (process.exitCode !== 1 && offers.some((o) => o.status === "incomplete"))
			process.exitCode = 2;
	}
}
