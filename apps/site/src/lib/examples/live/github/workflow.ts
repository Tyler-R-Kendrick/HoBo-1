import { RUNNER_FINANCIAL_MODELS } from "@hobo/ci-runner-catalog";
import { chooseOffer } from "../budget.js";
export const filename = "hobo-example.yml";
export const filePath = ".github/workflows/" + filename;
const minutes = 2;

export const workflow = `name: HoBo checkout test
run-name: Checkout discount on \${{ inputs.provider }}
on:
  workflow_dispatch:
    inputs:
      provider:
        type: choice
        required: true
        options: [github, blacksmith]
permissions: {}
jobs:
  test:
    timeout-minutes: ${minutes}
    runs-on: \${{ inputs.provider == 'blacksmith' && 'blacksmith-4vcpu-ubuntu-2404' || 'ubuntu-24.04' }}
    steps:
      - name: Check that a discount applies to the entire cart
        run: |
          # Prices and expected totals are in cents.
          cart=$((200 + 500 + 300))
          total=$((cart * 90 / 100))
          printf '10%% off a $10.00 cart. Expected $9.00, got $%d.%02d.\\n' "$((total / 100))" "$((total % 100))" | tee -a "$GITHUB_STEP_SUMMARY"
          test "$total" -eq 900
`;

export type Repository = {
	repo: string;
	branch: string;
	visibility: "public" | "private";
	ownerType: "organization" | "user";
};

export function editorLink({ repo, branch }: Repository) {
	const url = new URL(
		`https://github.com/${repo}/new/${encodeURIComponent(branch)}`,
	);
	url.searchParams.set("filename", filePath);
	url.searchParams.set("value", workflow);
	return url.href;
}

export function route(
	repository: Pick<Repository, "ownerType" | "visibility">,
	blacksmith: boolean,
	cents: number,
	now: number,
	priority: "github" | "blacksmith" | "price" = "blacksmith",
) {
	const models = RUNNER_FINANCIAL_MODELS.filter(
		(m) =>
			(m.id === "blacksmith-4vcpu"
				? blacksmith && repository.ownerType === "organization"
				: m.id === "github-hosted-" + repository.visibility) &&
			Date.parse(m.evidence.observedAt) <= now &&
			Date.parse(m.evidence.validUntil) > now,
	).sort(
		(a, b) => Number(b.provider === priority) - Number(a.provider === priority),
	);
	const cost = (m: (typeof models)[number]) =>
		Math.ceil(Number(m.usdPerMinute) * minutes * 1000000);
	const selected = chooseOffer(models, cost, cents, priority !== "price");
	if (!selected)
		return {
			message: models.length
				? "No eligible runner fits that budget. Try a limit of at least 2¢."
				: "HoBo needs current runner prices before it can send this job.",
		};
	const runner = selected.provider;
	const label = selected.runsOn;
	if (
		!(runner === "github" && label === "ubuntu-24.04") &&
		!(runner === "blacksmith" && label === "blacksmith-4vcpu-ubuntu-2404")
	)
		return { message: "The workflow no longer matches the runner catalog." };
	const reason =
		priority === "price"
			? "This is the lowest estimate available for this repository."
			: runner === priority
				? "Your preferred runner fits the budget."
				: "Your preferred runner is unavailable or over budget.";
	return {
		choice: {
			runner,
			label,
			costCents: cost(selected) / 10_000,
		},
		message: reason + " Estimate for two minutes before any credits.",
	};
}
