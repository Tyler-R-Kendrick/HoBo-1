export function isMutationRun(overrides: readonly string[]): boolean {
	return overrides.some((name) => process.env[name] !== undefined);
}

export function leavePackageSuiteToWorkspaceTests(
	...overrides: string[]
): void {
	if (isMutationRun(overrides)) return;
	console.log(
		`Package tests run in workspace-tests; set ${overrides.join(" or ")} to run them against a mutant.`,
	);
	process.exit(0);
}
