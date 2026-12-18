import { componentizeHelloBindle } from "../src/componentize.js";
import { createRealComponentize } from "../src/real-componentize.js";
import { sourceDateEpochToUnixSeconds } from "../src/source-date-epoch.js";

export async function unparsedEpochsCannotReachABuilder() {
	// @ts-expect-error
	sourceDateEpochToUnixSeconds("2026-01-01T00:00:00");
	await componentizeHelloBindle({
		sourceRoot: "root",
		// @ts-expect-error
		sourceDateEpoch: "-1",
	});
	const real = await createRealComponentize();
	await real.componentize({
		sourceRoot: "root",
		// @ts-expect-error
		sourceDateEpoch: "2026-02-30T00:00:00Z",
	});
}
