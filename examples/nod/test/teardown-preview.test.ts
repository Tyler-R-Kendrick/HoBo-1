import { expect, it } from "vitest";
import { previewLocalNodTeardown } from "../src/teardown-preview.mts";

it("previews retained local volumes and leaves outside costs for the owner", () => {
	const paused = previewLocalNodTeardown("pause");
	expect(paused).toEqual({
		mode: "pause",
		volumes: [
			"browser-data",
			"postgres-data",
			"server-data",
			"workspace-data",
			"workspace-tools",
		],
		volumeDisposition: "retain",
		hostCharges: "unknown",
		backupCopies: "owner-review",
		separateModelBilling: "owner-review",
	});
	expect(previewLocalNodTeardown("delete")).toEqual({
		...paused,
		mode: "delete",
		volumeDisposition: "review-before-removal",
	});
	expect(previewLocalNodTeardown("pause")).toEqual(paused);
});
