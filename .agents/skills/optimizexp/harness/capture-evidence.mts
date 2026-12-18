#!/usr/bin/env node
/**
 * OptimizeXP evidence harness — drive scenarios and capture persona-visible evidence.
 *
 * node --experimental-strip-types .agents/skills/optimizexp/harness/capture-evidence.mts --help
 */
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	statSync,
	writeFileSync,
	rmSync,
} from "node:fs";
import path from "node:path";
import process from "node:process";
import { captureCli } from "./drivers/cli.mts";
import { captureTui } from "./drivers/tui.mts";
import { captureWeb } from "./drivers/web.mts";
import { captureNative } from "./drivers/native.mts";
import {
	clearPrimaryArtifacts,
	fileBytes,
	sha256File,
	tryStitchFrames,
	writeJson,
} from "./lib/media.mts";
import {
	evidenceDirInScope,
	featureDir,
	findFeature,
	listFeatures,
	repoRoot,
	writeScopeFromSelection,
	type FeatureLocation,
} from "./lib/paths.mts";
import { projectSelectionProblem, resolveProjects } from "./lib/projects.mts";
import { normalizeCliOptions } from "./lib/cli-options.mts";
import { optimizexpWriteProblem } from "./lib/write-containment.mts";
import { isPathIdentifier, scenarioSlug } from "./lib/slug.mts";
import { type EvidenceClaim, validateEvidenceArtifact, validateEvidenceReview } from "./lib/evidence-review.mts";

type FeatureMeta = {
	id: string;
	title?: string;
	experiences?: string[];
	personas?: string[];
	interfaces?: string[];
	driver?: string;
	surfaces?: string[];
	tags?: string[];
	generatedFromSeed?: boolean;
	primaryCommand?: string;
	catalogOrigin?: { projectId: string; entryCommand: string };
};

function parseArgs(argv: string[]) {
	const out: Record<string, string> = { mode: "help" };
	for (let i = 0; i < argv.length; i++) {
		const a = argv[i]!;
		if (a === "--help" || a === "-h") out.mode = "help";
		else if (a === "--mode") out.mode = argv[++i] ?? "help";
		else if (a === "--id" || a === "--feature") out.feature = argv[++i] ?? "";
		else if (a === "--scenario") out.scenario = argv[++i] ?? "";
		else if (a === "--driver") out.driver = argv[++i] ?? "";
		else if (a === "--command") out.command = argv[++i] ?? "";
		else if (a === "--cwd") out.cwd = argv[++i] ?? "";
		else if (a === "--url") out.url = argv[++i] ?? "";
		else if (a === "--native-cmd") out.nativeCmd = argv[++i] ?? "";
		else if (a === "--run-id") out.runId = argv[++i] ?? "";
		else if (a === "--personas") out.personas = argv[++i] ?? "";
		else if (a === "--experiences") out.experiences = argv[++i] ?? "";
		else if (a === "--title") out.title = argv[++i] ?? "";
		else if (a === "--reviewer") out.reviewer = argv[++i] ?? "";
		else if (a === "--relevant") out.relevant = argv[++i] ?? "";
		else if (a === "--complete") out.complete = argv[++i] ?? "";
		else if (a === "--covered-claims") out.coveredClaims = argv[++i] ?? "";
		else if (a === "--notes") out.notes = argv[++i] ?? "";
		else if (a === "--project" || a === "--projects") {
			const v = argv[++i] ?? "";
			out.projects = out.projects ? `${out.projects},${v}` : v;
		} else if (a === "--all-projects") out.projects = out.projects ? `${out.projects},all` : "all";
		else if (a === "--strict") out.strict = "1";
		else if (!a.startsWith("-") && out.mode === "help") out.mode = a;
	}
	return out;
}

function help() {
	console.log(`optimizexp capture-evidence

Modes:
  init-feature   --id <slug> [--title …] [--personas a,b] [--experiences dx] [--driver cli]
  list-scenarios --feature <id>
  capture        --feature <id> --scenario <slug|title> [--driver cli|tui|web|native]
                 [--command '…'] [--url https://…] [--native-cmd '…'] [--run-id …]
                 [--cwd root|project]  Override the command working directory
  review         --feature <id> --scenario <slug> --reviewer <id>
                 [--relevant yes|no] [--complete yes|no] [--covered-claims all|id,…]
  stitch         --feature <id> --scenario <slug>
  validate       [--feature <id>] [--strict]

Evidence is written to:
  .optimizexp/features/<feature>/evidence/<scenario-slug>/   (global)
  or <project>/.optimizexp/features/<feature>/evidence/…    (project-local)
and overwrites the previous primary artifact for that scenario.
`);
}

function resolveFeatureLoc(
	featureId: string,
	root: string,
	projects?: string,
): FeatureLocation {
	const selection = projects ? resolveProjects(projects, root) : undefined;
	const loc = findFeature(featureId, root, {
		selection,
		preferredProjectId: selection?.projects[0]?.id,
	});
	if (!loc || !existsSync(loc.featureJsonPath)) {
		throw new Error(
			`missing feature.json for ${featureId} (searched global + project .optimizexp/features/)`,
		);
	}
	return loc;
}

function initFeature(args: Record<string, string>) {
	const root = repoRoot();
	const id = args.feature || args.id;
	if (!id) {
		console.error("--id required");
		process.exit(2);
	}
	const selection = resolveProjects(args.projects ?? args.project, root);
	const scope = writeScopeFromSelection(selection, root);
	const dir = path.join(scope.optimizexpDir, "features", id);
	mkdirSync(path.join(dir, "evidence"), { recursive: true });
	mkdirSync(path.join(dir, "steps"), { recursive: true });
	const personas = (args.personas || "developer")
		.split(/[,\s]+/)
		.filter(Boolean);
	const experiences = (args.experiences || "dx")
		.split(/[,\s]+/)
		.filter(Boolean);
	const driver = args.driver || "cli";
	const title = args.title || id;
	const meta: FeatureMeta = {
		id,
		title,
		experiences,
		personas,
		interfaces: [driver === "web" ? "gui" : driver],
		driver,
		surfaces: [],
		tags: ["@optimizexp"],
	};
	writeJson(path.join(dir, "feature.json"), meta);
	const featureFile = path.join(dir, `${id}.feature`);
	if (!existsSync(featureFile)) {
		const personaTag = personas.map((p) => `@persona:${p}`).join(" ");
		writeFileSync(
			featureFile,
			`@optimizexp ${personaTag} @interface:${driver}
Feature: ${title}
  As a persona under optimizexp review
  I want a reproducible journey with captured evidence
  So that harms, friction, and uncertainty can be scored against what I see

  Scenario: Placeholder scenario for ${id}
    Given persona "${personas[0]}" is active
    When the surface under test is exercised
    Then evidence is captured under evidence/
`,
			"utf8",
		);
	}
	if (!existsSync(path.join(dir, "README.md"))) {
		writeFileSync(
			path.join(dir, "README.md"),
			`# ${title}\n\nFeature id: \`${id}\`\n\nPersonas: ${personas.join(", ")}\n\nEvidence: \`evidence/<scenario-slug>/\` (one primary recording per scenario; new runs overwrite).\n`,
			"utf8",
		);
	}
	console.log(JSON.stringify({ ok: true, dir, meta }, null, 2));
}

function parseScenarios(featureId: string, root: string, location?: FeatureLocation) {
	const loc = location ?? findFeature(featureId, root);
	const dir = loc?.dir ?? featureDir(featureId, root);
	if (!existsSync(dir)) return [];
	const files = readdirSync(dir).filter((f) => f.endsWith(".feature"));
	const scenarios: { name: string; slug: string; file: string }[] = [];
	for (const f of files) {
		const text = readFileSync(path.join(dir, f), "utf8");
		for (const line of text.split(/\r?\n/)) {
			const m = line.match(/^\s*Scenario(?: Outline)?:\s*(.+)\s*$/);
			if (m) {
				const name = m[1]!.trim();
				scenarios.push({ name, slug: scenarioSlug(name), file: f });
			}
		}
	}
	return scenarios;
}

function scenarioClaims(featureId: string, scenario: string, root: string, location?: FeatureLocation): EvidenceClaim[] {
	const loc = location ?? findFeature(featureId, root);
	if (!loc) return [];
	const claims: EvidenceClaim[] = [];
	let active = false;
	for (const file of readdirSync(loc.dir).filter((f) => f.endsWith(".feature"))) {
		const lines = readFileSync(path.join(loc.dir, file), "utf8").split(/\r?\n/);
		for (const line of lines) {
			const scenarioMatch = line.match(/^\s*Scenario(?: Outline)?:\s*(.+)\s*$/);
			if (scenarioMatch) active = scenarioSlug(scenarioMatch[1]!) === scenario;
			if (!active) continue;
			const step = line.match(/^\s*(Given|When|Then|And|But)\s+(.+?)\s*$/);
			if (step) {
				const text = `${step[1]} ${step[2]}`;
				claims.push({ id: `claim-${claims.length + 1}`, text });
			}
		}
	}
	return claims;
}

function listScenarios(featureId: string, projects?: string) {
	const root = repoRoot();
	const location = projects ? resolveFeatureLoc(featureId, root, projects) : undefined;
	const scenarios = parseScenarios(featureId, root, location);
	console.log(JSON.stringify({ featureId, scenarios }, null, 2));
}

function writeReplayPage(
	dir: string,
	featureId: string,
	scenario: string,
	meta: Record<string, unknown>,
): void {
	const primary = (meta.primary ?? {}) as Record<string, unknown>;
	const file = typeof primary.file === "string" ? primary.file : "";
	const kind = typeof primary.kind === "string" ? primary.kind : "transcript";
	const playback = kind === "video"
		? `<video controls preload="metadata" src="${file}"></video>`
		: /^(image|gif)$/i.test(kind)
			? `![Captured evidence](${file})`
			: kind === "recording"
				? `[Open terminal replay](REPLAY.html) ([raw cast](${file}))`
			: file
				? `[Open captured transcript](${file})`
				: "No primary artifact was produced.";
	const screen = meta.screen && typeof meta.screen === "object"
		? `\n### Parsed screen\n\n\`\`\`json\n${JSON.stringify(meta.screen, null, 2)}\n\`\`\`\n`
		: "";
	writeFileSync(path.join(dir, "REPLAY.md"),
		`# Replay: ${featureId} / ${scenario}\n\n` +
		`Captured: ${String(meta.capturedAt ?? "unknown")}  \n` +
		`Driver: ${String(meta.driver ?? "unknown")}  \n` +
		`Run: ${String(meta.runId || "unscoped")}  \n` +
		`Primary SHA-256: ${String(primary.sha256 ?? "unknown")}\n\n` +
		`## Playback\n\n${playback}\n${screen}`,
		"utf8",
	);
}

function writeReplayHtml(dir: string, featureId: string, scenario: string, primaryFile: string, kind: string): void {
	const relative = path.basename(primaryFile);
	if (kind !== "recording") return;
	let frames: unknown[] = [];
	try {
		const lines = readFileSync(primaryFile, "utf8").split(/\r?\n/).filter(Boolean);
		frames = lines.slice(1).map((line) => JSON.parse(line));
	} catch {
		frames = [];
	}
	const replayData = JSON.stringify(frames).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
	writeFileSync(path.join(dir, "REPLAY.html"), `<!doctype html>
<meta charset="utf-8"><title>OptimizeXP replay: ${featureId} / ${scenario}</title>
<style>body{background:#111;color:#eee;font:14px monospace;margin:2rem}pre{background:#000;padding:1rem;min-height:12rem;white-space:pre-wrap}button{padding:.5rem 1rem}</style>
<h1>${featureId} / ${scenario}</h1><p>Replayable terminal capture: <a href="${relative}">${relative}</a></p>
<button type="button" id="play">Play</button> <button type="button" id="stop">Stop</button><pre id="screen"></pre>
<script>
const frames=${replayData};
let timer=0,stopped=false;
const screen=document.querySelector('#screen');
document.querySelector('#stop').onclick=()=>{stopped=true;clearTimeout(timer)};
document.querySelector('#play').onclick=()=>{
  clearTimeout(timer);stopped=false;screen.textContent='';let i=0,previous=0;
  const next=()=>{
    if(stopped||i>=frames.length)return;
    const [timestamp,type,text]=frames[i++];
    const delay=Math.max(0,(timestamp-previous)*1000);previous=timestamp;
    timer=setTimeout(()=>{if(stopped)return;if(type==='o')screen.textContent+=text;next()},delay);
  };
  next();
};
</script>
`, "utf8");
}

function resolveScenarioSlug(
	featureId: string,
	scenarioArg: string,
	root: string,
	location?: FeatureLocation,
): string {
	const slug = scenarioSlug(scenarioArg);
	const known = parseScenarios(featureId, root, location);
	const hit = known.find((s) => s.slug === slug || s.name === scenarioArg);
	return hit?.slug ?? slug;
}

function captureCommandDirectory(input: {
	root: string;
	location: FeatureLocation;
	meta: FeatureMeta;
	projects?: string | undefined;
	command?: string | undefined;
	explicitCommand: boolean;
	override?: string | undefined;
}): { absolute: string; relative: string } {
	if (input.override !== undefined && input.override !== "root" && input.override !== "project") {
		throw new Error("--cwd must be root or project");
	}
	const selection = input.projects ? resolveProjects(input.projects, input.root) : undefined;
	const selected = selection && !selection.allProjects && selection.projects.length === 1
		? selection.projects[0]
		: undefined;
	let projectPath = selected?.path ?? input.location.scope.projectPath;
	const catalog = !input.explicitCommand && input.meta.catalogOrigin?.entryCommand === input.command
		? input.meta.catalogOrigin
		: undefined;
	if (catalog) {
		const origin = resolveProjects(catalog.projectId, input.root);
		const project = !origin.allProjects && origin.projects.length === 1 && !origin.unknown.length
			? origin.projects[0]
			: undefined;
		if (!project || (selected && selected.id !== project.id) || (input.location.scope.projectPath && input.location.scope.projectPath !== project.path)) {
			throw new Error("catalog command does not match the selected project");
		}
		projectPath = project.path;
	}
	if (input.override === "project" && !selected && !projectPath) {
		throw new Error("--cwd=project requires a single selected or project-scoped feature");
	}
	const rootDiscovered = !input.explicitCommand && !catalog && input.meta.generatedFromSeed === true && !!input.command?.trim() && input.meta.primaryCommand === input.command;
	const requested = input.override === "root" || (!input.override && rootDiscovered) ? "" : projectPath;
	const repo = realpathSync(input.root);
	const absolute = path.resolve(repo, requested || ".");
	const relative = path.relative(repo, absolute);
	if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) || realpathSync(absolute) !== absolute || !statSync(absolute).isDirectory()) {
		throw new Error("capture command directory must be a real directory inside the repository");
	}
	return { absolute, relative: relative ? relative.split(path.sep).join("/") : "." };
}

async function capture(args: Record<string, string>) {
	const root = repoRoot();
	const featureId = args.feature;
	if (!featureId) {
		console.error("--feature required");
		process.exit(2);
	}
	const loc = resolveFeatureLoc(featureId, root, args.projects);
	const meta = JSON.parse(
		readFileSync(loc.featureJsonPath, "utf8"),
	) as FeatureMeta;
	const scenario = resolveScenarioSlug(
		featureId,
		args.scenario || "default",
		root,
		loc,
	);
	const driver = (args.driver || meta.driver || "cli").toLowerCase();
	const command = args.command || meta.primaryCommand || meta.surfaces?.[0];
	const url = args.url || meta.surfaces?.[0];
	if ((driver === "cli" || driver === "tui") && !command?.trim()) {
		console.error(`--command required for ${driver} driver`);
		process.exit(2);
	}
	if (driver === "web") {
		try {
			if (!url?.trim()) throw new Error("missing URL");
			new URL(url);
		} catch {
			console.error("--url must be an absolute URL for web driver");
			process.exit(2);
		}
	}
	if (!["cli", "tui", "web", "native"].includes(driver)) {
		console.error(`unknown driver: ${driver}`);
		process.exit(2);
	}
	if (driver === "web" && args.cwd) {
		console.error("--cwd applies to CLI, TUI, and native commands");
		process.exit(2);
	}
	const cwd = driver === "web"
		? { absolute: root, relative: "." }
		: captureCommandDirectory({
			root, location: loc, meta, projects: args.projects,
			command: driver === "native" ? args.nativeCmd : command,
			explicitCommand: driver === "native" ? !!args.nativeCmd : !!args.command,
			override: args.cwd,
		});
	const outDir = evidenceDirInScope(featureId, scenario, loc.scope);
	mkdirSync(outDir, { recursive: true });
	const hadPrevious = clearPrimaryArtifacts(outDir);
	// clear stale handoff scripts
	for (const f of readdirSync(outDir)) {
		if (f.startsWith("_")) rmSync(path.join(outDir, f), { force: true });
	}

	const runId = args.runId || "";
	const personaIds = meta.personas || [];
	const claims = scenarioClaims(featureId, scenario, root, loc);

	let primaryFile = "";
	let kind = "transcript";
	let screen: Record<string, unknown> = {};
	let degraded = false;
	let notes: string[] = [];
	let exitCode: number | null = null;
	let repro: Record<string, unknown> = {};
	let timing: Record<string, unknown> | undefined;
	let frameStats: Record<string, unknown> | undefined;

	if (driver === "cli") {
		const r = await captureCli(outDir, { command: command ?? "", cwd: cwd.absolute });
		primaryFile = r.primaryFile;
		kind = r.kind;
		screen = r.screen;
		exitCode = r.exitCode;
		degraded = r.degraded;
		notes = r.notes;
		timing = r.timing as unknown as Record<string, unknown>;
		repro = { command, cwd: cwd.relative };
	} else if (driver === "tui") {
		const r = await captureTui(outDir, { command: command ?? "", cwd: cwd.absolute });
		primaryFile = r.castFile || r.primaryFile;
		kind = r.castFile ? "recording" : r.kind;
		screen = r.screen;
		exitCode = r.exitCode;
		degraded = r.degraded;
		notes = r.notes;
		timing = r.timing as unknown as Record<string, unknown>;
		if (r.frameStats) {
			frameStats = r.frameStats as unknown as Record<string, unknown>;
		}
		repro = { command, cwd: cwd.relative };
	} else if (driver === "web") {
		const r = captureWeb(outDir, { url: url ?? "", cwd: root, video: true });
		primaryFile = r.primaryFile;
		kind = r.kind;
		screen = r.screen;
		degraded = r.degraded;
		notes = r.notes;
		repro = { url };
	} else if (driver === "native") {
		const r = captureNative(outDir, {
			command: args.nativeCmd,
			cwd: cwd.absolute,
		});
		primaryFile = r.primaryFile;
		kind = r.kind;
		screen = r.screen;
		exitCode = r.exitCode;
		degraded = r.degraded;
		notes = r.notes;
		repro = { nativeCmd: args.nativeCmd || process.env.OPTIMIZEXP_NATIVE_CAPTURE || process.env.OPTIMIZEXP_COMPUTER_USE_CAPTURE, cwd: cwd.relative };
	}

	const primaryName = path.basename(primaryFile);
	// ensure primary.* naming
	if (!primaryName.startsWith("primary.")) {
		const dest = path.join(
			outDir,
			`primary${path.extname(primaryFile) || ".bin"}`,
		);
		if (primaryFile !== dest && existsSync(primaryFile)) {
			writeFileSync(dest, readFileSync(primaryFile));
			primaryFile = dest;
		}
	}

	const metaOut = {
		featureId,
		scenarioSlug: scenario,
		personaIds,
		interface: driver,
		driver,
		capturedAt: new Date().toISOString(),
		runId,
		screen,
		primary: {
			file: path.basename(primaryFile),
			kind,
			bytes: fileBytes(primaryFile),
			sha256: existsSync(primaryFile) ? sha256File(primaryFile) : null,
		},
		claims,
		frames: existsSync(path.join(outDir, "frames"))
			? readdirSync(path.join(outDir, "frames"))
			: [],
		repro: {
			...repro,
			// Stamp: assert-complete requires harness capture, not handwritten primary only
			via: "capture-evidence",
		},
		exitCode,
		...(timing !== undefined ? { timing } : {}),
		...(frameStats !== undefined ? { frameStats } : {}),
		degraded,
		notes,
	};
	writeJson(path.join(outDir, "meta.json"), metaOut);
	writeJson(path.join(outDir, "review.json"), {
		status: "pending",
		reviewer: "",
		relevance: "pending",
		completeness: "pending",
		coverageMode: "single-state",
		coveredClaims: [],
		artifactSha256: metaOut.primary.sha256,
		reviewedAt: "",
		notes: "Playback review required before this evidence can support a score.",
	});
	writeJson(path.join(outDir, "manifest.json"), {
		scenarioSlug: scenario,
		primaryPath: path.basename(primaryFile),
		kind,
		updatedAt: metaOut.capturedAt,
		overridesPrevious: hadPrevious,
	});
	writeReplayPage(outDir, featureId, scenario, metaOut);
	writeReplayHtml(outDir, featureId, scenario, primaryFile, kind);

	console.log(
		JSON.stringify(
			{
				ok: true,
				featureId,
				scenario,
				path: path.relative(root, outDir),
				primary: path.relative(root, primaryFile),
				kind,
				overridesPrevious: hadPrevious,
				degraded,
				notes,
			},
			null,
			2,
		),
	);
}

function review(args: Record<string, string>) {
	const root = repoRoot();
	if (!args.feature || !args.scenario || !args.reviewer) {
		console.error("--feature, --scenario, and --reviewer required");
		process.exit(2);
	}
	const loc = resolveFeatureLoc(args.feature, root, args.projects);
	const scenario = resolveScenarioSlug(args.feature, args.scenario, root, loc);
	const dir = evidenceDirInScope(args.feature, scenario, loc.scope);
	const metaPath = path.join(dir, "meta.json");
	if (!existsSync(metaPath)) {
		console.error("capture evidence before reviewing it");
		process.exit(1);
	}
	const artifactProblems = validateEvidenceArtifact(dir, root);
	if (artifactProblems.length > 0) {
		console.log(JSON.stringify({ ok: false, accepted: false, problems: artifactProblems }, null, 2));
		process.exitCode = 1;
		return;
	}
	const meta = JSON.parse(readFileSync(metaPath, "utf8")) as { claims?: EvidenceClaim[]; primary?: { sha256?: string } };
	const relevantInput = args.relevant || "";
	const completeInput = args.complete || "";
	if (!/^(yes|true|relevant|no|false|irrelevant)$/i.test(relevantInput) || !/^(yes|true|complete|no|false|partial)$/i.test(completeInput)) {
		console.log(JSON.stringify({ ok: false, accepted: false, problems: ["review_relevance_or_completeness_invalid"] }, null, 2));
		process.exitCode = 1;
		return;
	}
	const relevant = /^(yes|true|relevant)$/i.test(relevantInput);
	const complete = /^(yes|true|complete)$/i.test(completeInput);
	const all = (Array.isArray(meta.claims) ? meta.claims : []).map((claim) => claim?.id).filter((id): id is string => typeof id === "string");
	const covered = args.coveredClaims === "all" || !args.coveredClaims
		? all
		: args.coveredClaims.split(/[,.\s]+/).filter(Boolean);
	const accepted = relevant && complete;
	const proposedReview = {
		status: accepted ? "accepted" : "rejected",
		reviewer: args.reviewer,
		relevance: relevant ? "relevant" : "irrelevant",
		completeness: complete ? "complete" : "partial",
		coverageMode: complete ? "full-journey" : "single-state",
		coveredClaims: covered,
		artifactSha256: meta.primary?.sha256 ?? "",
		reviewedAt: new Date().toISOString(),
		notes: args.notes || "",
	} as const;
	const problems = validateEvidenceReview(dir, root, proposedReview);
	if (problems.length > 0) {
		console.log(JSON.stringify({ ok: false, accepted: false, problems }, null, 2));
		process.exitCode = 1;
		return;
	}
	writeJson(path.join(dir, "review.json"), proposedReview);
	const decisionProblems = accepted ? [] : validateEvidenceReview(dir, root);
	console.log(JSON.stringify({ ok: accepted, accepted, problems: decisionProblems }, null, 2));
	if (!accepted) process.exitCode = 1;
}

function stitch(args: Record<string, string>) {
	const root = repoRoot();
	const featureId = args.feature;
	if (!featureId || !args.scenario) {
		console.error("--feature and --scenario required");
		process.exit(2);
	}
	const loc = resolveFeatureLoc(featureId, root, args.projects);
	const scenario = resolveScenarioSlug(featureId, args.scenario, root, loc);
	const outDir = evidenceDirInScope(featureId, scenario, loc.scope);
	const framesDir = path.join(outDir, "frames");
	const result = tryStitchFrames(framesDir, path.join(outDir, "_stitch"));
	if (!result) {
		console.error("no frames to stitch or stitch failed");
		process.exit(1);
	}
	const ext = path.extname(result.file) || ".bin";
	const primary = path.join(outDir, `primary${ext}`);
	const bytes = readFileSync(result.file);
	clearPrimaryArtifacts(outDir);
	writeFileSync(primary, bytes);
	if (result.file.startsWith(path.join(outDir, "_stitch"))) {
		rmSync(result.file, { force: true });
	}
	const metaPath = path.join(outDir, "meta.json");
	const meta = existsSync(metaPath)
		? (JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>)
		: {};
	meta.primary = {
		file: path.basename(primary),
		kind: result.kind,
		bytes: fileBytes(primary),
		sha256: sha256File(primary),
	};
	meta.capturedAt = new Date().toISOString();
	writeJson(metaPath, meta);
	writeJson(path.join(outDir, "manifest.json"), {
		scenarioSlug: scenario,
		primaryPath: path.basename(primary),
		kind: result.kind,
		updatedAt: meta.capturedAt,
		overridesPrevious: true,
	});
	console.log(
		JSON.stringify(
			{ ok: true, primary: path.relative(root, primary), kind: result.kind },
			null,
			2,
		),
	);
}

function validate(args: Record<string, string>) {
	const root = repoRoot();
	const selection = resolveProjects(args.projects ?? "all", root);
	const strict = args.strict === "1" || args.strict === "true";
	const locations = args.feature
		? (() => {
				const hit = findFeature(args.feature, root, { selection });
				return hit ? [hit] : [];
			})()
		: listFeatures(root, selection);
	if (locations.length === 0) {
		const problems = args.feature ? [`feature not found: ${args.feature}`] : [];
		console.log(JSON.stringify({ ok: problems.length === 0, features: 0, problems, missing: [] }));
		if (problems.length) process.exitCode = 1;
		return;
	}
	const problems: string[] = [];
	const missing: string[] = [];
	for (const loc of locations) {
		const id = loc.id;
		const scenarios = parseScenarios(id, root, loc);
		const scenarioSlugs = new Set(scenarios.map((scenario) => scenario.slug));
		for (const s of scenarios) {
			const dir = evidenceDirInScope(id, s.slug, loc.scope);
			const man = path.join(dir, "manifest.json");
			if (!existsSync(man)) {
				missing.push(`${loc.scope.id}:${id}/${s.slug}`);
				if (strict) {
					problems.push(
						`${loc.scope.id}:${id}/${s.slug}: missing evidence/manifest.json`,
					);
				}
				continue;
			}
			const m = JSON.parse(readFileSync(man, "utf8")) as {
				primaryPath?: string;
			};
			if (!m.primaryPath || !existsSync(path.join(dir, m.primaryPath))) {
				problems.push(`${loc.scope.id}:${id}/${s.slug}: primary missing`);
			}
			if (strict) {
				problems.push(
					...validateEvidenceReview(dir, root).map(
						(p) => `${loc.scope.id}:${id}/${s.slug}: ${p}`,
					),
				);
			}
			const primaries = existsSync(dir)
				? readdirSync(dir).filter((f) => f.startsWith("primary."))
				: [];
			if (primaries.length > 1) {
				problems.push(
					`${loc.scope.id}:${id}/${s.slug}: multiple primary.* files: ${primaries.join(",")}`,
				);
			}
		}
		// also validate any evidence dirs that exist without scenarios
		const eRoot = path.join(loc.dir, "evidence");
		if (existsSync(eRoot)) {
			for (const slug of readdirSync(eRoot)) {
				const dir = path.join(eRoot, slug);
				const man = path.join(dir, "manifest.json");
				if (!existsSync(man)) {
					problems.push(
						`${loc.scope.id}:${id}/${slug}: evidence dir without manifest.json`,
					);
				} else if (strict && !scenarioSlugs.has(slug)) {
					problems.push(`${loc.scope.id}:${id}/${slug}: evidence does not match a declared scenario`);
				}
			}
		}
	}
	const ok = problems.length === 0;
	console.log(
		JSON.stringify(
			{
				ok,
				features: locations.length,
				scopes: [...new Set(locations.map((l) => l.scope.id))],
				problems,
				missing,
				strict,
			},
			null,
			2,
		),
	);
	if (!ok) process.exitCode = 1;
}

function main() {
	const input = normalizeCliOptions(process.argv.slice(2), {
		values: ["--mode", "--id", "--feature", "--scenario", "--driver", "--command", "--cwd", "--url", "--native-cmd", "--run-id", "--personas", "--experiences", "--title", "--reviewer", "--relevant", "--complete", "--covered-claims", "--notes", "--project", "--projects"],
		flags: ["--help", "-h", "--all-projects", "--strict"],
	});
	if (input.error) {
		console.error(input.error);
		process.exit(2);
	}
	if (
		input.positionals.length > 1 ||
		input.positionals.some((value) => !["init-feature", "list-scenarios", "capture", "review", "stitch", "validate"].includes(value)) ||
		(input.positionals.length > 0 && input.argv.includes("--mode"))
	) {
		console.error("Expected at most one positional capture mode");
		process.exit(2);
	}
	const args = parseArgs(input.argv);
	const mode = args.mode || "help";
	if (mode === "help") return help();
	if (args.feature && !isPathIdentifier(args.feature)) {
		console.error(`Invalid feature id: ${args.feature}`);
		process.exit(2);
	}
	if (args.cwd !== undefined && args.cwd !== "root" && args.cwd !== "project") {
		console.error("--cwd must be root or project");
		process.exit(2);
	}
	if (args.cwd !== undefined && mode !== "capture") {
		console.error("--cwd is only valid for capture mode");
		process.exit(2);
	}
	const root = repoRoot();
	const selection = resolveProjects(args.projects, root);
	const problem = projectSelectionProblem(selection);
	if (problem) {
		console.error(problem);
		process.exit(2);
	}
	if (args.scenario) {
		const value = args.scenario;
		const traversal = path.isAbsolute(value) || path.win32.isAbsolute(value) || /(^|[\\/])\.\.([\\/]|$)/.test(value);
		const loc = args.feature && ["capture", "review", "stitch"].includes(mode)
			? findFeature(args.feature, root, {
				selection: args.projects ? selection : undefined,
				preferredProjectId: args.projects ? selection.projects[0]?.id : undefined,
			})
			: null;
		const knownTitle = loc ? parseScenarios(args.feature!, root, loc).find((scenario) => scenario.name === value) : undefined;
		if (traversal || !(knownTitle ? isPathIdentifier(knownTitle.slug) : isPathIdentifier(value))) {
			console.error(`Invalid scenario: ${value}`);
			process.exit(2);
		}
		if (knownTitle) args.scenario = knownTitle.slug;
	}
	if (["init-feature", "capture", "review", "stitch"].includes(mode)) {
		const writeProblem = optimizexpWriteProblem(root, ["", ...selection.projects.map((project) => project.path)]);
		if (writeProblem) {
			console.error(writeProblem);
			process.exit(2);
		}
	}
	if (mode === "init-feature") return initFeature(args);
	if (mode === "list-scenarios") {
		if (!args.feature) {
			console.error("--feature required");
			process.exit(2);
		}
		return listScenarios(args.feature, args.projects);
	}
	if (mode === "capture") {
		void capture(args).catch((err) => {
			console.error(err instanceof Error ? err.message : String(err));
			process.exit(1);
		});
		return;
	}
	if (mode === "review") return review(args);
	if (mode === "stitch") return stitch(args);
	if (mode === "validate") return validate(args);
	console.error(`unknown mode: ${mode}`);
	help();
	process.exit(2);
}

main();
