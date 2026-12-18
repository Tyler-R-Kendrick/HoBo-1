import type { ReleaseTrail } from "@hobo/cd-core/service";
import { escapeHtml } from "./dashboard-html.js";

const titles = {
	"promotion.requested": "Promotion requested",
	"gate.decided": "Policy gate evaluated",
	"promotion.failed": "Promotion failed",
	"promotion.superseded": "Promotion superseded",
	"promotion.promoted": "Promoted",
	"recovery.applied": "Recovery applied",
	"trail.Planned": "Delivery planned",
	"trail.Validated": "Revision verified",
	"deployment.ReconcileBlocked": "Reconciliation blocked",
	"deployment.Converged": "Resources converged",
	"traffic.requested": "Traffic shift requested",
	"traffic.observed": "Traffic shift confirmed",
	"traffic.restored": "Stable traffic restored",
	"data.verified": "Data verified",
	"data.held": "Data handover held",
	"data.restored": "Source authority restored",
	"data.transferred": "Data authority transferred",
	"data.failed": "Data handover failed",
};
function field(name: string, value: string | undefined) {
	return value
		? `<div><dt>${name}</dt><dd>${escapeHtml(value)}</dd></div>`
		: "";
}
export function migrationHistory(
	entries: readonly ReleaseTrail[],
	when: (iso: string) => string,
) {
	if (!entries.length) return "";
	const positions = new Map<string, string>();
	const rows = entries
		.map((entry) => {
			const source = entry.sourceSetId ?? entry.predecessorSetId;
			const prior = source && positions.get(source);
			if (entry.setId && !positions.has(entry.setId))
				positions.set(entry.setId, entry.position);
			const change = [entry.sourceCamp, entry.camp].filter(Boolean).join(" → ");
			const outcome = [
				entry.reason,
				entry.percent === undefined ? undefined : `${entry.percent}%`,
				entry.authority && `Authority · ${entry.authority}`,
				entry.generation === undefined
					? undefined
					: `Generation ${entry.generation}`,
			]
				.filter(Boolean)
				.join(" · ");
			const name = [entry.memberKey, entry.service, entry.productId]
				.filter(Boolean)
				.join(" · ");
			return `<li id="trail-${entry.position}" tabindex="-1">
 ${when(entry.at)}<strong>${titles[entry.type]}</strong> · ${escapeHtml(name)}
 <p>${escapeHtml(change)}${outcome ? ` · ${escapeHtml(outcome)}` : ""}</p>
 ${prior ? `<a href="#trail-${prior}">Go to source Set</a>` : ""}
 <details><summary>Route and evidence · ${entry.position}</summary>
 <dl class="facts">
 ${field("Step", entry.stepId)}
 ${field("Station", entry.station)}
 ${field("Junction", entry.junction)}
 ${field("Source Yard", entry.sourceYard)}
 ${field("Target Yard", entry.yard)}
 ${field("Provider", entry.provider)}
 ${field("Binding digest", entry.binding)}
 ${field("Required steps", entry.dependencyIds?.join(", "))}
 ${field("Required services", entry.dependsOn?.join(", "))}
 ${field("Plan", entry.planId)}
 ${field("Target", entry.targetId)}
 ${field("Source Set", entry.sourceSetId)}
 ${field("Previous Set", entry.predecessorSetId)}
 ${field("Set", entry.setId)}
 ${field("Set plan", entry.planHash)}
 ${field("Gate decision", entry.gateDecisionId)}
 ${field("Freight", entry.freightId)}
 ${field("Artifact", entry.artifactDigest)}
 ${field("Physical resource digest", entry.physicalIdHash)}
 ${field("Trail", entry.trailHash)}
 ${field("Migration", entry.migration)}
 </dl></details></li>`;
		})
		.join("");
	const latest = entries.at(-1);
	return `<section aria-labelledby="migration-history"><h2 id="migration-history">Migration history</h2>
 <p>Up to 200 recorded events for this release, in journal order. <a href="#trail-${latest?.position}">Jump to latest</a></p>
 <ol class="history">${rows}</ol></section>`;
}
