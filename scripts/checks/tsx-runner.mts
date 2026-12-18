import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { z } from "zod";

export type TsxFinding = { file: string; line: number; text: string };

const DEPENDENCY_FIELDS = [
	"dependencies",
	"devDependencies",
	"optionalDependencies",
	"peerDependencies",
] as const;

const INVOCATIONS: readonly RegExp[] = [
	/--(?:import|loader|experimental-loader|require)(?:=|\s+)["']?tsx(?:\/[\w./-]*)?(?=["'\s,;)\]`]|$)/u,
	/(?<![\w.-])(?:npx|pnpx|bunx|yarn)\s+(?:--\S+\s+)*tsx(?![\w.-])/u,
	/(?<![\w.-])pnpm\s+(?:--\S+\s+)*(?:exec|dlx)\s+(?:--\S+\s+)*tsx(?![\w.-])/u,
	/node_modules\/(?:\.bin\/|\.pnpm\/)?tsx(?:@[\w.-]+)?(?:\/|["'`\s]|$)/u,
	/["'`]tsx\/(?:esm|cjs|dist|cli)[\w./-]*["'`]/u,
	/(?:\bfrom\s+|\bimport\s*\(\s*|\brequire\s*\(\s*|\bresolve\s*\(\s*)["'`]tsx["'`]/u,
	/(?:^|[;&|(`'"]|\bexec\s|\bthen\s|\bdo\s|\brun:\s)\s*tsx\s+(?:watch\s+)?(?:--\S+\s+)*[\w./$-]+\.(?:[cm]?ts|tsx)(?![\w-])/u,
];

const ARGUMENT_PAIR =
	/["'`]--(?:import|loader|experimental-loader|require)["'`]\s*,\s*["'`]tsx(?:\/[\w./-]*)?["'`]/gu;

const EXEMPT: readonly RegExp[] = [
	/^\.optimizexp\/(?:.+\/)?evidence\//u,
	/^\.optimizexp\/(?:backlog\/|personas\/|runs\/|features\/[^/]+\/(?:EXPERIENCE|SEED|README)\.md$)/u,
	/^external\//u,
	/^tools\/oxlint\/anti-slop\//u,
	/^\.(?:agents|claude|cursor|github)\/skills\/impeccable\//u,
	/(?:^|\/)pnpm-lock\.yaml$/u,
	/^scripts\/test\/tsx-runner\.test\.ts$/u,
	/^scripts\/test\/agent-session-policy\.test\.ts$/u,
	/^scripts\/test\/fixtures\/legacy-hobo-fabric\.yml$/u,
];

export function exempt(file: string): boolean {
	return EXEMPT.some((pattern) => pattern.test(file));
}

const Dependencies = z.record(z.string(), z.string()).optional();
const Manifest = z.object({
	dependencies: Dependencies,
	devDependencies: Dependencies,
	optionalDependencies: Dependencies,
	peerDependencies: Dependencies,
});

export function tsxDependencies(file: string, text: string): TsxFinding[] {
	let parsed: z.infer<typeof Manifest>;
	try {
		const result = Manifest.safeParse(JSON.parse(text));
		if (!result.success) return [];
		parsed = result.data;
	} catch {
		return [];
	}
	const findings: TsxFinding[] = [];
	for (const field of DEPENDENCY_FIELDS) {
		if (parsed[field]?.tsx === undefined) continue;
		const index = text.search(
			new RegExp(`"${field}"\\s*:\\s*\\{[^}]*?"tsx"\\s*:`, "u"),
		);
		const line =
			index < 0
				? 1
				: text.slice(0, text.indexOf('"tsx"', index)).split("\n").length;
		findings.push({ file, line, text: `${field}.tsx` });
	}
	return findings;
}

export function tsxInvocations(file: string, text: string): TsxFinding[] {
	const lines = text.split("\n");
	const found = new Set<number>();
	for (const [index, line] of lines.entries())
		if (
			line.includes("tsx") &&
			INVOCATIONS.some((pattern) => pattern.test(line))
		)
			found.add(index);
	for (const match of text.matchAll(ARGUMENT_PAIR))
		found.add(text.slice(0, match.index).split("\n").length - 1);
	return [...found]
		.sort((a, b) => a - b)
		.map((index) => ({
			file,
			line: index + 1,
			text: (lines[index] ?? "").trim(),
		}));
}

export function tsxFindings(file: string, text: string): TsxFinding[] {
	if (exempt(file)) return [];
	return [
		...(basename(file) === "package.json" ? tsxDependencies(file, text) : []),
		...tsxInvocations(file, text),
	];
}

export function trackedTsxFindings(staged: boolean): TsxFinding[] {
	const search = spawnSync(
		"git",
		["grep", ...(staged ? ["--cached"] : []), "-z", "-l", "-I", "-F", "tsx"],
		{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
	);
	if (search.status !== 0 && search.status !== 1)
		throw new Error(`git grep failed: ${search.stderr}`);
	const listed = search.stdout;
	const findings: TsxFinding[] = [];
	for (const file of listed.split("\0").filter(Boolean)) {
		if (exempt(file)) continue;
		const text = staged
			? execFileSync("git", ["show", `:${file}`], {
					encoding: "utf8",
					maxBuffer: 64 * 1024 * 1024,
				})
			: readFileSync(file, "utf8");
		findings.push(...tsxFindings(file, text));
	}
	return findings;
}
