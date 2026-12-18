import type {
	HostedListPrice,
	HostedListRate,
	RunnerBilling,
	RunnerFinancialModel,
	RunnerOfferCatalog,
	RunnerOfferIdentity,
} from "@hobo/ci-core";

const OBSERVED_AT = "2026-11-09T00:00:00Z";
const VALID_UNTIL = "2027-02-09T00:00:00Z";

const SANDBOXES_OBSERVED_AT = "2026-11-10T00:00:00Z";

function evidence(
	source: string,
	note: string,
	derived = false,
	observedAt = OBSERVED_AT,
): RunnerFinancialModel["evidence"] {
	return {
		source,
		observedAt,
		validUntil: VALID_UNTIL,
		derived,
		note,
	};
}

const HOSTED_VM = {
	privateRepositories: true,
	docker: true,
	isolated: true,
} as const;

export const RUNNER_FINANCIAL_MODELS = [
	{
		id: "hobo-box",
		provider: "hobo-box-worker",
		displayName: "HoBo box worker",
		binding: "inject",

		runsOn: "hobo",
		machine: { vcpus: 4, memoryGb: 16 },
		usdPerMinute: "0",
		billing: "per-second",
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: true,
		},
		evidence: evidence(
			"https://github.com/Hobo-Labs/HoBo/blob/main/packages/internal/ci/core/RUNNER-QUEUE.md",
			"Operator-owned host; a job adds no marginal charge. Slots come from the committed `runnerRouting.box.slots` in `.hobo/ci.json`, not from this model.",
		),
	},
	{
		id: "agent-box",
		provider: "local",
		displayName: "Box of the agent that opened the pull request",
		binding: "label",

		runsOn: "hobo-local-host",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0",
		billing: "per-second",
		eligibility: {
			publicRepositories: "yes",
			privateRepositories: true,
			organizationOnly: false,
			docker: false,
			forkPullRequests: false,
			isolated: false,
		},
		evidence: evidence(
			"https://github.com/Hobo-Labs/HoBo/blob/main/packages/internal/providers/ci/gh-actions/README.md",
			"The agent's session already pays for the machine; a job adds no marginal charge. One job at a time.",
		),
		concurrency: 1,
	},
	{
		id: "arc-remote",
		provider: "kubernetes",
		displayName: "Remote actions-runner-controller scale set",
		binding: "label",

		runsOn: "hobo-arc",
		machine: { vcpus: 4, memoryGb: 16 },
		usdPerMinute: "0",
		billing: "per-second",
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: false,
			isolated: false,
		},
		evidence: evidence(
			"https://docs.github.com/en/actions/tutorials/use-actions-runner-controller/deploy-runner-scale-sets",
			"Operator-owned cluster; a job adds no marginal charge. Concurrency is the scale set's maxRunners, authored in policy.",
		),
	},
	{
		id: "boat",
		provider: "boat",
		displayName: "Boat CI runner",
		binding: "label",

		runsOn: "boat",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0.0006",
		billing: "per-second",
		monthlyFeeUsd: "20.00",
		concurrency: 100,
		eligibility: {
			publicRepositories: "opt-in",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: false,
		},
		evidence: evidence(
			"https://docs.boat.dev/pricing.md",
			"Printed as $0.036 per hour for the default 4 vCPU / 8 GB size; 0.036 / 60 = 0.0006. $20/mo plan allows 100 sandboxes at once.",
			true,
		),
	},
	{
		id: "boat-sandbox",
		provider: "boat",
		displayName: "Boat sandbox (API)",
		binding: "inject",

		runsOn: "hobo",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0.0006",
		billing: "per-second",
		monthlyFeeUsd: "20.00",
		concurrency: 100,
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: true,
		},
		evidence: evidence(
			"https://docs.boat.dev/pricing.md",
			"Same machine and rate as the CI runner, started through POST /api/v1/sandboxes. 12 starts a minute, 200 a day on the $20 plan.",
			true,
		),
	},
	{
		id: "agent37-vm-4vcpu",
		provider: "agent37",
		displayName: "Agent37 VM instance",
		binding: "inject",

		runsOn: "hobo",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0.000522",
		billing: "per-second",
		concurrency: 3,
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: true,
		},
		evidence: evidence(
			"https://www.agent37.com/docs/agents-api/vm-instances.md",
			"Printed as $22.54 a month for 4 vCPU / 8 GB, billed by the minute; 22.54 / 43200 rounded up to the microdollar. Three instances at once until the wallet is topped up. Running the Actions runner there is untested.",
			true,
		),
	},
	{
		id: "jog-4vcpu",
		provider: "jog",
		displayName: "Jog runner",
		binding: "label",

		runsOn: "jog-4vcpu",
		machine: { vcpus: 4, memoryGb: 16 },
		usdPerMinute: "0.0024",
		billing: "per-second",
		monthlyFreeMinutes: "2500",
		eligibility: {
			publicRepositories: "no",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: false,
		},
		evidence: evidence(
			"https://usejog.com/docs/runners/",
			"$0.0024 a minute is printed. The 5,000 free minutes are counted at 2 vCPU and a 4 vCPU minute counts twice, so 2,500 here.",
			true,
		),
	},
	{
		id: "modal-sandbox-4vcpu",
		provider: "modal",
		displayName: "Modal Sandbox",
		binding: "inject",

		runsOn: "hobo",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0.007932",
		billing: "per-second",
		concurrency: 100,
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: true,
		},
		evidence: evidence(
			"https://modal.com/pricing",
			"Printed per second: $0.00003942 a physical core (2 vCPU) and $0.00000667 a GiB. (2 x 0.00003942 + 8 x 0.00000667) x 60 = 0.007932. Starter plan runs 100 containers; Docker needs the VM runtime.",
			true,
		),
	},
	{
		id: "daytona-vm-4vcpu",
		provider: "daytona",
		displayName: "Daytona sandbox (Linux VM)",
		binding: "inject",

		runsOn: "hobo",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0.00552",
		billing: "per-second",
		concurrency: 62,
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: true,
		},
		capabilities: {
			isolation: "vm",
			architectures: ["x64"],
			maxMachine: { vcpus: 4, memoryGb: 8 },
			customImage: false,
			outboundInternet: true,
			egressControl: true,
			selfHostable: true,
			source: "https://www.daytona.io/docs/en/sandboxes.md",
		},
		evidence: evidence(
			"https://www.daytona.io/pricing",
			"Printed per hour: $0.0504 a vCPU and $0.0162 a GiB, billed per second. (4 x 0.0504 + 8 x 0.0162) / 60 = 0.00552. 4 vCPU / 8 GB is the largest Linux sandbox. Modelled at Tier 3 ($500 top-up): 250 vCPU at once, and the first tier whose outbound network is open. The VM class takes no Dockerfile. No maximum runtime is published; auto-stop has to be turned off. Running the Actions runner there is untested.",
			true,
			SANDBOXES_OBSERVED_AT,
		),
	},
	{
		id: "daytona-container-4vcpu",
		provider: "daytona",
		displayName: "Daytona sandbox (container)",
		binding: "inject",

		runsOn: "hobo",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0.00552",
		billing: "per-second",
		concurrency: 62,
		eligibility: {
			publicRepositories: "yes",
			privateRepositories: true,
			organizationOnly: false,
			docker: true,
			forkPullRequests: true,
			isolated: false,
		},
		capabilities: {
			isolation: "container",
			architectures: ["x64"],
			maxMachine: { vcpus: 4, memoryGb: 8 },
			customImage: true,
			outboundInternet: true,
			egressControl: true,
			selfHostable: true,
			source: "https://www.daytona.io/docs/en/linux-sandboxes.md",
		},
		evidence: evidence(
			"https://www.daytona.io/pricing",
			"Same rates and tier as the Linux VM class. The default class: a container that shares the host's kernel, started from an image or Dockerfile, with Docker-in-Docker documented. It is not a machine of its own, so it is never chosen for a public repository or a pull request.",
			true,
			SANDBOXES_OBSERVED_AT,
		),
	},
	{
		id: "e2b-hobby-4vcpu",
		provider: "e2b",
		displayName: "E2B sandbox (Hobby)",
		binding: "inject",

		runsOn: "hobo",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0.00552",
		billing: "per-second",
		concurrency: 10,
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: true,
		},
		capabilities: {
			isolation: "vm",
			architectures: ["x64"],
			maxRuntimeMinutes: 60,
			maxMachine: { vcpus: 8, memoryGb: 8 },
			customImage: true,
			outboundInternet: true,
			egressControl: true,
			selfHostable: true,
			source: "https://docs.e2b.dev/billing.md",
		},
		evidence: evidence(
			"https://e2b.dev/pricing",
			"Printed per second: $0.000014 a vCPU and $0.0000045 a GiB. (4 x 0.000014 + 8 x 0.0000045) x 60 = 0.00552. Hobby: no fee, 10 sandboxes at once, one hour a sandbox. The $100 credit is one-time, so it is not an included allowance here. The pricing page lists custom CPU and RAM under Pro only while the billing page gives Hobby an 8 vCPU ceiling, so this size on Hobby is unconfirmed. Running the Actions runner there is untested.",
			true,
			SANDBOXES_OBSERVED_AT,
		),
	},
	{
		id: "e2b-pro-4vcpu",
		provider: "e2b",
		displayName: "E2B sandbox (Pro)",
		binding: "inject",

		runsOn: "hobo",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0.00552",
		billing: "per-second",
		monthlyFeeUsd: "150.00",
		concurrency: 100,
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: true,
		},
		capabilities: {
			isolation: "vm",
			architectures: ["x64"],
			maxRuntimeMinutes: 1440,
			maxMachine: { vcpus: 8, memoryGb: 8 },
			customImage: true,
			outboundInternet: true,
			egressControl: true,
			selfHostable: true,
			source: "https://docs.e2b.dev/billing.md",
		},
		evidence: evidence(
			"https://e2b.dev/pricing",
			"Same rates as Hobby. Pro: $150 a month, 100 sandboxes at once, 24 hours a sandbox. More than 8 GiB is by request to the vendor. Running the Actions runner there is untested.",
			true,
			SANDBOXES_OBSERVED_AT,
		),
	},
	{
		id: "lizard-sandbox-4vcpu",
		provider: "lizard",
		displayName: "Lizard sandbox (API)",
		binding: "inject",

		runsOn: "hobo",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0.00054",
		billing: "per-second",
		monthlyFeeUsd: "19.00",
		monthlyFreeMinutes: "35185",
		concurrency: 10,
		eligibility: {
			publicRepositories: "yes",
			privateRepositories: true,
			organizationOnly: false,
			docker: false,
			forkPullRequests: true,
			isolated: true,
		},
		capabilities: {
			isolation: "vm",
			maxRuntimeMinutes: 35760,
			maxMachine: { vcpus: 8, memoryGb: 16 },
			customImage: false,
			outboundInternet: true,
			egressControl: false,
			selfHostable: false,
			source: "https://lizard.build/docs/platform/limits.md",
		},
		evidence: evidence(
			"https://lizard.build/docs/platform/limits.md",
			"Printed as $0.0324 an hour for the medium size (4 vCPU / 8 GB); 0.0324 / 60 = 0.00054. Pro ($19 a month, with $19 of usage included) runs 40 vCPU of sandboxes at once, so 10 of this size. A sandbox stops after 596 hours, and a command run through exec after 600 seconds, so a runner has to be started detached. Docker inside a sandbox and its CPU architecture are not published. Running the Actions runner there is untested.",
			true,
			SANDBOXES_OBSERVED_AT,
		),
	},
	{
		id: "northflank-sandbox-4vcpu",
		provider: "northflank",
		displayName: "Northflank sandbox",
		binding: "inject",

		runsOn: "hobo",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0.002222",
		billing: "per-second",
		eligibility: {
			publicRepositories: "yes",
			privateRepositories: true,
			organizationOnly: false,
			docker: false,
			forkPullRequests: true,
			isolated: true,
		},
		capabilities: {
			isolation: "vm",
			maxMachine: { vcpus: 8, memoryGb: 16 },
			customImage: true,
			outboundInternet: false,
			egressControl: false,
			selfHostable: false,
			source:
				"https://northflank.com/docs/v1/application/billing/resource-plans-and-quotas.md",
		},
		evidence: evidence(
			"https://northflank.com/pricing",
			"Printed per hour, billed by the second: $0.01667 a vCPU and $0.00833 a GB. The nf-compute-400 plan is 4 vCPU / 8192 MiB: (4 x 0.01667 + 8 x 0.00833) / 60 = 0.002222. The default quota allows 8 vCPU and 16 GiB an instance. Sandboxes are microVMs for CPU workloads. Docker inside one, outbound network and a limit on sandboxes at once are not stated. Running the Actions runner there is untested.",
			true,
			SANDBOXES_OBSERVED_AT,
		),
	},
	{
		id: "freestyle-vm-4vcpu",
		provider: "freestyle",
		displayName: "Freestyle VM",
		binding: "inject",

		runsOn: "hobo",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0.004408",
		billing: "per-second",
		concurrency: 10,
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: true,
		},
		capabilities: {
			isolation: "vm",
			maxMachine: { vcpus: 4, memoryGb: 8 },
			customImage: false,
			outboundInternet: false,
			egressControl: true,
			selfHostable: false,
			source: "https://www.freestyle.sh/docs/vms/network/firewall.md",
		},
		evidence: evidence(
			"https://www.freestyle.sh/pricing",
			"Printed per hour, metered per second: $0.04032 a vCPU and $0.0129 a GiB. (4 x 0.04032 + 8 x 0.0129) / 60 = 0.004408. The free plan runs 10 VMs at once of at most 4 vCPU / 8 GiB; Hobby ($50 a month) 40 of 8 / 16; Pro ($500) 400 of 32 / 64. MicroVMs with a full kernel, so Docker runs natively. A VM has no outbound network until its firewall allows it, which a runner needs. Running the Actions runner there is untested.",
			true,
			SANDBOXES_OBSERVED_AT,
		),
	},
	{
		id: "blaxel-sandbox-4vcpu",
		provider: "blaxel",
		displayName: "Blaxel sandbox",
		binding: "inject",

		runsOn: "hobo",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0.00552",
		billing: "per-second",
		concurrency: 10,
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: true,
		},
		capabilities: {
			isolation: "vm",
			customImage: true,
			outboundInternet: false,
			egressControl: false,
			selfHostable: false,
			source: "https://docs.blaxel.ai/Sandboxes/Overview.md",
		},
		evidence: evidence(
			"https://blaxel.ai/pricing",
			'Billed on memory alone: "$0.0000115 / GB RAM · second", and "a sandbox with 8 GB memory is allocated 4 CPU cores". 8 x 0.0000115 x 60 = 0.00552. The free tier\'s sandbox limit is 10 (50 at $20 a month, 200 at $50), and standby sandboxes count toward it. MicroVMs; a docker-in-sandbox image is documented. Outbound network and a largest self-serve machine are not stated. Running the Actions runner there is untested.',
			true,
			SANDBOXES_OBSERVED_AT,
		),
	},
	{
		id: "runloop-devbox-4vcpu",
		provider: "runloop",
		displayName: "Runloop Devbox",
		binding: "inject",

		runsOn: "hobo",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0.01056",
		billing: "per-second",
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: true,
		},
		capabilities: {
			isolation: "vm",
			maxMachine: { vcpus: 16, memoryGb: 64 },
			customImage: true,
			outboundInternet: true,
			egressControl: true,
			selfHostable: false,
			source: "https://docs.runloop.ai/docs/devboxes/configuration/sizes.md",
		},
		evidence: evidence(
			"https://runloop.ai/pricing",
			'Printed per second: "$0.00003 / CPU-sec" and "$0.000007 / GB-sec". (4 x 0.00003 + 8 x 0.000007) x 60 = 0.01056. Basic is free plus usage and Pro is $250 a month plus usage; which plan a custom 4 CPU size needs is not printed, so no fee is modelled. A trial account runs 3 devboxes at once; no limit is printed after it. A micro-VM around a container, with Docker-in-Docker blueprints and unrestricted network by default. Running the Actions runner there is untested.',
			true,
			SANDBOXES_OBSERVED_AT,
		),
	},
	{
		id: "blacksmith-4vcpu",
		provider: "blacksmith",
		displayName: "Blacksmith runner",
		binding: "label",

		runsOn: "blacksmith-4vcpu-ubuntu-2404",
		machine: { vcpus: 4, memoryGb: 16 },
		usdPerMinute: "0.008",
		billing: "per-second",
		monthlyFreeMinutes: "1500",
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: true,
			forkPullRequests: false,
		},
		evidence: evidence(
			"https://www.blacksmith.sh/pricing",
			"$0.004 a minute is printed for 2 vCPU and the rate scales with vCPU, so 0.008 here. The 3,000 free minutes are counted at 2 vCPU, so 1,500 here.",
			true,
		),
	},
	{
		id: "depot-4vcpu",
		provider: "depot",
		displayName: "Depot runner",
		binding: "label",

		runsOn: "depot-ubuntu-24.04-4",
		machine: { vcpus: 4, memoryGb: 16 },
		usdPerMinute: "0.012",
		billing: "per-second",
		monthlyFeeUsd: "20.00",
		monthlyFreeMinutes: "1000",
		eligibility: {
			publicRepositories: "opt-in",
			...HOSTED_VM,
			organizationOnly: true,
			forkPullRequests: false,
		},
		evidence: evidence(
			"https://depot.dev/docs/github-actions/runner-types",
			"$0.012 a minute is printed for depot-ubuntu-24.04-4. The $20 plan includes 2,000 minutes counted at 2 vCPU with a 2x multiplier for this size, so 1,000 here.",
		),
	},
	{
		id: "lizard-runner-4vcpu",
		provider: "lizard",
		displayName: "Lizard runner",
		binding: "label",

		runsOn: "lizard-medium-ubuntu-2404",
		machine: { vcpus: 4, memoryGb: 8 },
		usdPerMinute: "0.00054",
		billing: "per-second",
		monthlyFeeUsd: "19.00",
		monthlyFreeMinutes: "35185",
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: true,
			forkPullRequests: false,
		},
		capabilities: {
			isolation: "vm",
			architectures: ["x64"],
			maxMachine: { vcpus: 8, memoryGb: 16 },
			customImage: false,
			outboundInternet: true,
			egressControl: false,
			selfHostable: false,
			source: "https://lizard.build/ci",
		},
		evidence: evidence(
			"https://lizard.build/ci",
			'$0.00054 a minute is printed for the medium runner, billed by the second. The $19 Pro plan "includes usage equal to its price each month": 19 / 0.00054 = 35,185 minutes. Organizations only. Public repositories are read from "keeps a cache disk only for private repositories", which is not an outright statement. "Jobs from forks start on an empty disk" is all that is said about forks, so they are not routed there. The vendor\'s action READMEs write the label as lizard-4vcpu-ubuntu-2404 instead. No limit on jobs at once is published.',
			false,
			SANDBOXES_OBSERVED_AT,
		),
	},
	{
		id: "cloudflare-sandbox-4vcpu",
		provider: "cloudflare-sandbox",
		displayName: "Cloudflare Sandbox",
		binding: "inject",

		runsOn: "hobo",
		machine: { vcpus: 4, memoryGb: 12 },
		usdPerMinute: "0.0066",
		billing: "per-second",
		monthlyFeeUsd: "5.00",
		monthlyFreeMinutes: "93",
		concurrency: 375,
		eligibility: {
			publicRepositories: "yes",
			...HOSTED_VM,
			organizationOnly: false,
			forkPullRequests: true,
		},
		capabilities: {
			isolation: "vm",
			maxMachine: { vcpus: 4, memoryGb: 12 },
			customImage: true,
			outboundInternet: false,
			egressControl: true,
			selfHostable: false,
			source:
				"https://developers.cloudflare.com/containers/platform/limits/index.md",
		},
		evidence: evidence(
			"https://developers.cloudflare.com/containers/pricing/",
			"The standard-4 instance, 4 vCPU / 12 GiB and the largest there is. Printed per second: $0.000020 a vCPU and $0.0000025 a GiB; CPU is charged for active use only, so (4 x 0.00002 + 12 x 0.0000025) x 60 = 0.0066 is the ceiling. The $5 Workers Paid plan includes 375 vCPU-minutes, 93 minutes of this class. 1,500 vCPU at once an account, so 375. Each instance is a Firecracker microVM that is never stopped for running too long, and a Docker-in-Docker guide exists. One page says internet access is on by default and another that it is off. This is not the `cloudflare` policy kind, which is the Cloudflare CI pipeline backend. Running the Actions runner there is untested.",
			true,
			SANDBOXES_OBSERVED_AT,
		),
	},
	{
		id: "github-hosted-public",
		provider: "github",
		displayName: "GitHub-hosted runner (public repository)",
		binding: "label",

		runsOn: "ubuntu-24.04",
		machine: { vcpus: 4, memoryGb: 16 },
		usdPerMinute: "0",
		billing: "per-minute-ceil",
		concurrency: 20,
		eligibility: {
			publicRepositories: "yes",
			privateRepositories: false,
			organizationOnly: false,
			docker: true,
			forkPullRequests: true,
			isolated: true,
		},
		evidence: evidence(
			"https://docs.github.com/en/actions/reference/runners/github-hosted-runners",
			'"Use of the standard GitHub-hosted runners is free and unlimited on public repositories." 20 jobs at once on the Free plan, 40 on Pro, 60 on Team.',
		),
	},
	{
		id: "github-hosted-private",
		provider: "github",
		displayName: "GitHub-hosted runner (private repository)",
		binding: "label",

		runsOn: "ubuntu-24.04",
		machine: { vcpus: 2, memoryGb: 8 },
		usdPerMinute: "0.006",
		billing: "per-minute-ceil",
		concurrency: 20,
		eligibility: {
			publicRepositories: "no",
			privateRepositories: true,
			organizationOnly: false,
			docker: true,
			forkPullRequests: true,
			isolated: true,
		},
		evidence: evidence(
			"https://docs.github.com/en/billing/reference/actions-runner-pricing",
			"$0.006 a minute for the 2-core Linux runner, each job rounded up to the minute. Included plan minutes are an account fact and are supplied as allowance state, not here.",
		),
	},
] as const satisfies readonly RunnerFinancialModel[];

export type RunnerModelId = (typeof RUNNER_FINANCIAL_MODELS)[number]["id"];

export function runnerFinancialModel(
	id: string,
): RunnerFinancialModel | undefined {
	return RUNNER_FINANCIAL_MODELS.find((model) => model.id === id);
}

export const RUNNER_PROVIDER_KINDS: readonly string[] = [
	...new Set(RUNNER_FINANCIAL_MODELS.map((model) => model.provider)),
].sort();

const LIST_PRICES_OBSERVED_AT = "2026-11-17T00:00:00Z";
const LIST_PRICES_VALID_UNTIL = "2027-02-17T00:00:00Z";

function listRate(
	vcpus: number,
	label: string,
	usdPerMinute: string,
	billing: RunnerBilling,
	derived = false,
): HostedListRate {
	return { vcpus, label, usdPerMinute, billing, derived };
}

export const HOSTED_LIST_PRICES: ReadonlyMap<string, HostedListPrice> = new Map<
	string,
	HostedListPrice
>([
	[
		"blacksmith",
		{
			kind: "priced",
			provider: "blacksmith",
			rates: [2, 4, 8, 16, 32].map((vcpus) =>
				listRate(
					vcpus,
					`blacksmith-${vcpus}vcpu-ubuntu-2404`,
					(0.002 * vcpus).toFixed(3),
					"per-second",
					vcpus !== 2,
				),
			),
			source: "https://www.blacksmith.sh/pricing",
			observedAt: LIST_PRICES_OBSERVED_AT,
			validUntil: LIST_PRICES_VALID_UNTIL,
			note: "$0.004 a minute is printed for the 2 vCPU Ubuntu x64 runner and no other size is priced on the page; the rate scales with vCPU, as the `blacksmith-4vcpu` model above reads it. Billed per second, as that model records.",
		},
	],
	[
		"depot",
		{
			kind: "priced",
			provider: "depot",
			rates: [
				listRate(2, "depot-ubuntu-24.04", "0.006", "per-second"),
				listRate(4, "depot-ubuntu-24.04-4", "0.012", "per-second"),
				listRate(8, "depot-ubuntu-24.04-8", "0.024", "per-second"),
				listRate(16, "depot-ubuntu-24.04-16", "0.048", "per-second"),
				listRate(32, "depot-ubuntu-24.04-32", "0.096", "per-second"),
				listRate(64, "depot-ubuntu-24.04-64", "0.192", "per-second"),
			],
			source: "https://depot.dev/docs/github-actions/runner-types",
			observedAt: LIST_PRICES_OBSERVED_AT,
			validUntil: LIST_PRICES_VALID_UNTIL,
			note: "Each label's price per minute is printed in the runner-type table. The page does not say how elapsed time is rounded; per second follows the `depot-4vcpu` model above.",
		},
	],
	[
		"namespace",
		{
			kind: "priced",
			provider: "namespace",
			rates: [2, 4, 8, 16, 32].map((vcpus) =>
				listRate(
					vcpus,
					`nscloud-ubuntu-24.04-amd64-${vcpus}x${vcpus * 2}`,
					(0.0015 * vcpus).toFixed(4),
					"per-minute-ceil",
				),
			),
			source: "https://namespace.so/pricing",
			observedAt: LIST_PRICES_OBSERVED_AT,
			validUntil: LIST_PRICES_VALID_UNTIL,
			note: 'The Linux amd64 table prints the pay-as-you-go rate per shape: $0.003 (2x4), $0.006 (4x8), $0.012 (8x16), $0.024 (16x32) and $0.048 (32x64) a minute; minutes inside a prepaid plan cost less. "We account for a minimum of 1 minute" and the next 15 seconds round down, so rounding up to the minute slightly over-counts.',
		},
	],
	[
		"warpbuild",
		{
			kind: "priced",
			provider: "warpbuild",
			rates: [2, 4, 8, 16, 32].map((vcpus) =>
				listRate(
					vcpus,
					`warp-ubuntu-2404-x64-${vcpus}x`,
					(0.002 * vcpus).toFixed(3),
					"per-minute-ceil",
				),
			),
			source: "https://www.warpbuild.com/pricing",
			observedAt: LIST_PRICES_OBSERVED_AT,
			validUntil: LIST_PRICES_VALID_UNTIL,
			note: 'Linux x86-64 cloud runners are printed at $0.004 (2 vCPU), $0.008 (4), $0.016 (8), $0.032 (16) and $0.064 (32) a minute. "CI runners are billed on a per-minute basis." No free minutes or plan fee for runners is printed.',
		},
	],
	[
		"ubicloud",
		{
			kind: "priced",
			provider: "ubicloud",
			rates: [
				listRate(2, "ubicloud-standard-2", "0.00125", "per-minute-ceil"),
				listRate(4, "ubicloud-standard-4", "0.0025", "per-minute-ceil"),
				listRate(8, "ubicloud-standard-8", "0.005", "per-minute-ceil"),
				listRate(16, "ubicloud-standard-16", "0.01", "per-minute-ceil"),
				listRate(30, "ubicloud-standard-30", "0.01875", "per-minute-ceil"),
			],
			source: "https://www.ubicloud.com/docs/about/pricing",
			observedAt: LIST_PRICES_OBSERVED_AT,
			validUntil: LIST_PRICES_VALID_UNTIL,
			note: 'Standard x64 runners are printed per minute; "we calculate resource consumption at per minute granularity". Every account gets a $2.5 monthly credit, about 1,250 minutes of the 2 vCPU runner, which the list rate does not subtract.',
		},
	],
	[
		"boat",
		{
			kind: "priced",
			provider: "boat",
			rates: [listRate(4, "boat", "0.0006", "per-second", true)],
			source: "https://docs.boat.dev/pricing.md",
			observedAt: OBSERVED_AT,
			validUntil: VALID_UNTIL,
			note: "The `boat` model above: $0.036 an hour for the default 4 vCPU / 8 GB size, 0.036 / 60 = 0.0006. Only the default size has been read.",
		},
	],
	[
		"runs-on",
		{
			kind: "unpriced",
			provider: "runs-on",
			reason:
				'RunsOn charges a flat yearly licence with "no seats, no minute-metering", and AWS bills the machines to the owner\'s own account at spot prices, so there is no per-minute list price to apply.',
			source: "https://runs-on.com/pricing/",
			observedAt: LIST_PRICES_OBSERVED_AT,
		},
	],
]);

export function hostedListRate(
	provider: string,
	label: string,
): HostedListRate | undefined {
	const price = HOSTED_LIST_PRICES.get(provider);
	if (price?.kind !== "priced") return undefined;
	const lower = label.trim().toLowerCase();
	return price.rates.find((entry) => entry.label === lower);
}

export function runnerModelForOffer(
	offer: RunnerOfferIdentity,
): RunnerFinancialModel | undefined {
	if (
		offer.provider === "hobo-box-worker" &&
		offer.backend === "isolated-container"
	)
		return RUNNER_FINANCIAL_MODELS.find((model) => model.id === "hobo-box");
	if (offer.backend !== "gh-actions") return undefined;
	return RUNNER_FINANCIAL_MODELS.find(
		(model) =>
			model.provider === offer.provider &&
			model.binding === "label" &&
			model.runsOn === offer.runsOn,
	);
}

export const runnerOfferCatalog: RunnerOfferCatalog = {
	models: RUNNER_FINANCIAL_MODELS,
	modelForOffer: runnerModelForOffer,
};
