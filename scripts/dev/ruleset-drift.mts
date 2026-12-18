import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

type Rule = Readonly<{
	type: string;
	parameters?: Readonly<{
		allowed_merge_methods?: readonly string[];
		merge_method?: string;
	}>;
}>;
type Ruleset = Readonly<{ rules: readonly Rule[] }>;

export type Landing = Readonly<{
	linearHistory: boolean;
	allowedMergeMethods: readonly string[];
	queueMergeMethod: string | undefined;
}>;

export function landing(ruleset: Ruleset): Landing {
	const rule = (type: string) =>
		ruleset.rules.find((candidate) => candidate.type === type)?.parameters;
	return {
		linearHistory: ruleset.rules.some(
			(candidate) => candidate.type === "required_linear_history",
		),
		allowedMergeMethods: [
			...(rule("pull_request")?.allowed_merge_methods ?? []),
		].sort(),
		queueMergeMethod: rule("merge_queue")?.merge_method,
	};
}

export function drift(
	desired: Landing,
	live: Landing,
	allowMergeCommit: boolean,
): string[] {
	const problems: string[] = [];
	if (live.linearHistory !== desired.linearHistory)
		problems.push(
			desired.linearHistory
				? "turn on Require linear history"
				: "turn off Require linear history",
		);
	if (live.queueMergeMethod !== desired.queueMergeMethod)
		problems.push(
			`set the merge queue's merge method to ${desired.queueMergeMethod} (now ${live.queueMergeMethod})`,
		);
	if (
		live.allowedMergeMethods.join(",") !== desired.allowedMergeMethods.join(",")
	)
		problems.push(
			`allow only ${desired.allowedMergeMethods.join(", ")} merges (now ${live.allowedMergeMethods.join(", ")})`,
		);
	if (desired.allowedMergeMethods.includes("merge") && !allowMergeCommit)
		problems.push("turn on Allow merge commits in the repository settings");
	return problems;
}

if (
	process.argv[1] &&
	import.meta.url === pathToFileURL(process.argv[1]).href
) {
	const repo = process.argv[2] ?? "Hobo-Labs/HoBo";
	const api = (...args: string[]) =>
		execFileSync("gh", ["api", ...args], { encoding: "utf8" });
	const desired: Ruleset = JSON.parse(
		readFileSync(".github/rulesets/main.json", "utf8"),
	);
	const id = api(
		`repos/${repo}/rulesets`,
		"--jq",
		'.[] | select(.name == "main") | .id',
	).trim();
	const live: Ruleset = JSON.parse(api(`repos/${repo}/rulesets/${id}`));
	const allowMergeCommit =
		api(`repos/${repo}`, "--jq", ".allow_merge_commit").trim() === "true";
	const problems = drift(landing(desired), landing(live), allowMergeCommit);
	for (const problem of problems) console.log(problem);
	if (problems.length) {
		console.log(
			"Import .github/rulesets/main.json under Settings > Rules > Rulesets, or make the changes above.",
		);
		process.exitCode = 1;
	}
}
