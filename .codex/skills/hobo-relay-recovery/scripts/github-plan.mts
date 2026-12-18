export type Installation =
	| "unknown"
	| "absent"
	| "uninstalled"
	| "suspended"
	| "installed"
	| "wrong-owner"
	| "ambiguous";

export interface Facts {
	readonly installation: Installation;
	readonly writer: boolean;
	readonly user: "unknown" | "required" | "authorized";
	readonly pending: "create" | "install" | "authorize" | "none";
	readonly uncertain: boolean;
}

export type GithubAction =
	| "check"
	| "connect-store"
	| "create"
	| "install"
	| "manage"
	| "authorize"
	| "reuse"
	| "wait"
	| "reconcile";

export function githubPlan(facts: Facts): GithubAction {
	if (facts.uncertain) return "reconcile";
	if (facts.pending !== "none") return "wait";
	switch (facts.installation) {
		case "absent":
			return facts.writer ? "create" : "connect-store";
		case "uninstalled":
			return "install";
		case "suspended":
			return "manage";
		case "installed":
			if (facts.user === "authorized") return "reuse";
			if (facts.user === "required") return "authorize";
			return "check";
		default:
			return "check";
	}
}
