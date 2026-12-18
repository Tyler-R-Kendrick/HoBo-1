import { checkCdVercelRevision } from "./_generated/cue/hobo/parse.js";

const stagedOptions = new Map([
	["--staged-deployment", "deploymentId"],
	["--staged-project", "projectId"],
	["--staged-team", "teamId"],
	["--staged-sha", "sha"],
	["--from", "previousDeploymentId"],
]);

export function splitCdStagedOptions(tokens: readonly string[]) {
	const args: string[] = [];
	const fields = new Map<string, string>();
	for (let i = 0; i < tokens.length; i++) {
		const token = tokens[i] ?? "";
		const key = tokens[0] === "up" ? stagedOptions.get(token) : undefined;
		if (key === undefined) {
			args.push(token);
			continue;
		}
		const value = tokens[++i];
		if (fields.has(key) || !value || value.startsWith("-")) return undefined;
		fields.set(key, value);
	}
	const selection = checkCdVercelRevision(Object.fromEntries(fields));
	if (fields.size && !selection.ok) return undefined;
	const revision = selection.ok ? selection.value : undefined;
	return { args, revision };
}

export function isStagedCdSelection(values: readonly string[]): boolean {
	const selection = splitCdStagedOptions(["up", ...values]);
	return selection?.revision !== undefined && selection.args.length === 1;
}
