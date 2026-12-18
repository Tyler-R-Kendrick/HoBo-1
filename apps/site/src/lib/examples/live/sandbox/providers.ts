export const SANDBOX_PROVIDERS = [
	{
		id: "agent37",
		label: "Agent 37",
		machine: "Container",
		description:
			"Use a funded workspace for this Linux container. It sleeps after five idle minutes. Storage may still cost money until deletion.",
		kind: "container",
		keyUrl: "https://www.agent37.com/dashboard/cloud/api-keys",
		source: "https://www.agent37.com/docs/agents-api/billing",
		estimatedCents: Math.ceil(4_720_000 / 730 / 60) / 10_000,
	},
	{
		id: "boat",
		label: "Boat.dev",
		machine: "VM",
		description:
			"A small virtual machine that expires after 60 seconds. Use a claimed account with permission to create, run and delete sandboxes.",
		kind: "vm",
		keyUrl: "https://boat.dev/dashboard?tab=api-keys",
		source: "https://docs.boat.dev/pricing",
		estimatedCents: 0.03,
	},
	{
		id: "e2b",
		label: "E2B",
		machine: "MicroVM",
		description:
			"An isolated Code Interpreter microVM with a 60-second timeout and internet access turned off.",
		kind: "vm",
		keyUrl: "https://console.e2b.dev/?tab=keys",
		source: "https://e2b.dev/pricing",
		estimatedCents: ((28 + 9) * 60) / 10_000,
	},
] as const;

export type SandboxProvider = (typeof SANDBOX_PROVIDERS)[number];
export type SandboxId = SandboxProvider["id"];
export type SandboxKind = SandboxProvider["kind"] | "any";
