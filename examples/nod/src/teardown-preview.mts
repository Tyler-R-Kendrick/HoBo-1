import topology from "../local.compose.json" with { type: "json" };

export function previewLocalNodTeardown(mode: "pause" | "delete") {
	return {
		mode,
		volumes: Object.keys(topology.volumes).sort(),
		volumeDisposition: mode === "pause" ? "retain" : "review-before-removal",
		hostCharges: "unknown",
		backupCopies: "owner-review",
		separateModelBilling: "owner-review",
	};
}

if (import.meta.main) {
	const mode = process.argv[2];
	if (process.argv.length !== 3 || (mode !== "pause" && mode !== "delete")) {
		console.error(
			"Choose pause or delete to preview the local Nod storage consequences.",
		);
		process.exitCode = 1;
	} else {
		const plan = previewLocalNodTeardown(mode);
		console.log(`Local Nod ${plan.mode} preview`);
		console.log(
			`Named volumes (${plan.volumeDisposition}): ${plan.volumes.join(", ")}`,
		);
		console.log(
			`Host charges: ${plan.hostCharges}. Review them with the host owner.`,
		);
		console.log(
			"Review separately retained backup copies and any model subscription.",
		);
		console.log("This preview did not change the installation.");
	}
}
