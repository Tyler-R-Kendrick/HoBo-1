import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { GIT_OUTPUT_MAX_BUFFER } from "../lib/git-output.ts";
import {
	applyTextEdit,
	loadSpecsManifest,
	type TlaSpecsManifest,
} from "../lib/tla-model-runner.mts";

function escapeRegExp(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function definesOperator(tlaSource: string, name: string): boolean {
	return new RegExp(
		`^\\s*${escapeRegExp(name)}\\s*(?:\\([^)]*\\))?\\s*==`,
		"mu",
	).test(tlaSource);
}

function listTrackedFiles(
	repoRoot: string,
	pattern: string,
): readonly string[] {
	const output = execFileSync("git", ["ls-files", pattern], {
		cwd: repoRoot,
		encoding: "utf8",
		maxBuffer: GIT_OUTPUT_MAX_BUFFER,
	});
	return output
		.split("\n")
		.map((line) => line.trim())
		.filter(Boolean);
}

function referencedTlaModules(
	repoRoot: string,
	scriptPath: string,
): ReadonlySet<string> {
	const full = join(repoRoot, scriptPath);
	if (!existsSync(full)) return new Set();
	const source = readFileSync(full, "utf8");
	const modules = new Set<string>();
	for (const match of source.matchAll(/["']([A-Za-z0-9_-]+)(?:\.tla)?["']/gu)) {
		if (match[1]) modules.add(match[1]);
	}
	return modules;
}

export function checkSpecsDrift(repoRoot: string): string[] {
	const issues: string[] = [];
	let manifest: TlaSpecsManifest;
	try {
		manifest = loadSpecsManifest(repoRoot);
	} catch (error) {
		return [error instanceof Error ? error.message : String(error)];
	}

	const seenIds = new Set<string>();
	const seenTlas = new Set<string>();

	for (const spec of manifest.specs) {
		if (seenIds.has(spec.id)) {
			issues.push(`Duplicate spec id: ${spec.id}`);
		}
		seenIds.add(spec.id);

		if (seenTlas.has(spec.tla)) {
			issues.push(`Duplicate spec tla path: ${spec.tla}`);
		}
		seenTlas.add(spec.tla);

		const tlaFull = join(repoRoot, spec.tla);
		const cfgFull = join(repoRoot, spec.cfg);
		if (!existsSync(tlaFull)) {
			issues.push(`${spec.id}: missing TLA+ file ${spec.tla}`);
			continue;
		}
		if (!existsSync(cfgFull)) {
			issues.push(`${spec.id}: missing CFG file ${spec.cfg}`);
			continue;
		}

		const origTla = readFileSync(tlaFull, "utf8");
		const origCfg = readFileSync(cfgFull, "utf8");
		const moduleHeader = new RegExp(
			`^-+\\s*MODULE\\s+${escapeRegExp(spec.module)}\\s*-+`,
			"mu",
		);
		if (!moduleHeader.test(origTla)) {
			issues.push(
				`${spec.id}: ${spec.tla} does not declare MODULE ${spec.module}`,
			);
		}

		for (const mutation of spec.mutations) {
			if (
				mutation.expectPass !== true &&
				!definesOperator(origTla, mutation.invariant)
			) {
				issues.push(
					`${spec.id}#${mutation.label}: invariant ${mutation.invariant} is not defined in ${spec.tla}`,
				);
			}
			let mutatedTla = origTla;
			try {
				for (const edit of mutation.edits) {
					mutatedTla = applyTextEdit(
						mutatedTla,
						edit,
						`${spec.id}#${mutation.label} (tla)`,
					);
				}
			} catch (error) {
				issues.push(error instanceof Error ? error.message : String(error));
			}

			let mutatedCfg = mutation.cfgOverride ?? origCfg;
			try {
				for (const edit of mutation.cfgEdits ?? []) {
					mutatedCfg = applyTextEdit(
						mutatedCfg,
						edit,
						`${spec.id}#${mutation.label} (cfg)`,
					);
				}
			} catch (error) {
				issues.push(error instanceof Error ? error.message : String(error));
			}
			if (mutation.cfgAppend !== undefined) {
				mutatedCfg = `${mutatedCfg}\n${mutation.cfgAppend}\n`;
			}

			if (mutatedTla === origTla && mutatedCfg === origCfg) {
				issues.push(
					`${spec.id}#${mutation.label}: mutation edits produced no change`,
				);
			}
		}

		for (const witness of spec.witnesses) {
			if (!definesOperator(origTla, witness)) {
				issues.push(
					`${spec.id}: witness ${witness} is not defined in ${spec.tla}`,
				);
			}
		}
	}

	const iacRefs = referencedTlaModules(
		repoRoot,
		"scripts/checks/iac-models.ts",
	);
	const topicRefs = referencedTlaModules(
		repoRoot,
		"scripts/checks/durable-topic-model.ts",
	);
	const journalRefs = referencedTlaModules(
		repoRoot,
		"packages/internal/providers/iac/alchemy/model/journal.mts",
	);

	for (const tlaFile of listTrackedFiles(repoRoot, "packages/**/model/*.tla")) {
		if (seenTlas.has(tlaFile)) continue;
		const moduleName = basename(tlaFile, ".tla");
		if (
			iacRefs.has(moduleName) ||
			topicRefs.has(moduleName) ||
			journalRefs.has(moduleName)
		)
			continue;
		issues.push(`Unregistered TLA+ model file: ${tlaFile}`);
	}

	for (const legacyScript of listTrackedFiles(
		repoRoot,
		"packages/**/model/check-*.mts",
	)) {
		const source = readFileSync(join(repoRoot, legacyScript), "utf8");
		if (
			source.includes("model-check.mts") &&
			/[A-Za-z0-9_-]+\.tla["'`]/u.test(source)
		) {
			issues.push(
				`Legacy model check script should be removed: ${legacyScript}`,
			);
		}
	}

	return issues;
}

if (
	process.argv[1] !== undefined &&
	pathToFileURL(process.argv[1]).href === import.meta.url
) {
	const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
	const issues = checkSpecsDrift(repoRoot);
	if (issues.length > 0) {
		for (const issue of issues) {
			process.stderr.write(`${issue}\n`);
		}
		process.exit(1);
	}
	const manifest = loadSpecsManifest(repoRoot);
	process.stdout.write(
		`specs:drift OK (${manifest.specs.length} specs verified)\n`,
	);
}
