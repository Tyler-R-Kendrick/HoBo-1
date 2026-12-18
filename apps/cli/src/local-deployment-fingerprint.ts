import { createHash, randomUUID } from "node:crypto";
import {
	chmod,
	mkdir,
	readdir,
	readFile,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import {
	dirname,
	isAbsolute,
	join,
	posix,
	relative,
	resolve,
	sep,
} from "node:path";
import { readStaticAsset, type StaticSite } from "./static-site.js";

const IGNORED_DIRECTORIES = new Set([".git", "node_modules", ".cache"]);

function temporary(name: string): boolean {
	return (
		/\.(?:tmp|temp|swp|swo|log|bak)$/iu.test(name) ||
		name.endsWith("~") ||
		name.startsWith(".#")
	);
}

type LocalDeploymentFingerprint = `sha256:${string}`;

export function isLocalDeploymentFingerprint(
	value: string,
): value is LocalDeploymentFingerprint {
	return /^sha256:[a-f0-9]{64}$/u.test(value);
}

interface DeploymentInput {
	readonly path: string;
	readonly bytes: Buffer;
	readonly mode: number;
}

const EXTENDS_DIRECTORY = ".hobo-extends";
const RELATIVE_EXTENDS = /("extends"\s*:\s*")(\.{1,2}\/[^"]+)(")/u;
const PATH_OPTIONS =
	/"(?:baseUrl|paths|typeRoots|rootDir|rootDirs|outDir|include|files|exclude|references)"\s*:/u;

function outside(project: string, target: string): boolean {
	const path = relative(project, target);
	return path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);
}

function relativeSpecifier(from: string, to: string): string {
	const path = posix.relative(posix.dirname(from), to);
	return path.startsWith("../") ? path : `./${path}`;
}

function byPath(a: DeploymentInput, b: DeploymentInput): number {
	const left = a.path.split("/");
	const right = b.path.split("/");
	for (let index = 0; index < Math.min(left.length, right.length); index++) {
		const x = left[index] ?? "";
		const y = right[index] ?? "";
		if (x !== y) return x < y ? -1 : 1;
	}
	return left.length - right.length;
}

async function withExtendedConfigs(
	project: string,
	inputs: readonly DeploymentInput[],
): Promise<readonly DeploymentInput[]> {
	const byName = new Map(inputs.map((input) => [input.path, input]));
	const copies = new Map<string, string>();
	function add(path: string, bytes: Buffer): void {
		const existing = byName.get(path);
		if (existing && !existing.bytes.equals(bytes))
			throw new Error(
				`${path} is reserved for tsconfig files that the project extends`,
			);
		byName.set(path, { path, bytes, mode: 0o444 });
	}
	function snapshotPath(target: string, chain: readonly string[]) {
		return outside(project, target)
			? copy(target, chain)
			: Promise.resolve(relative(project, target).split(sep).join("/"));
	}
	async function copy(file: string, chain: readonly string[]): Promise<string> {
		const known = copies.get(file);
		if (known !== undefined) return known;
		if (chain.includes(file) || chain.length >= 16)
			throw new Error(`Circular or too deep tsconfig extends at ${file}`);
		let text = await readFile(file, "utf8");
		if (PATH_OPTIONS.test(text))
			throw new Error(
				`${file} is outside the project and sets a path option. Move that option into the project's tsconfig.`,
			);
		const match = RELATIVE_EXTENDS.exec(text);
		if (match?.[2] !== undefined) {
			const target = await snapshotPath(resolve(dirname(file), match[2]), [
				...chain,
				file,
			]);
			text = text.replace(
				RELATIVE_EXTENDS,
				`$1${relativeSpecifier(`${EXTENDS_DIRECTORY}/config.json`, target)}$3`,
			);
		}
		const bytes = Buffer.from(text);
		const path = `${EXTENDS_DIRECTORY}/${createHash("sha256").update(bytes).digest("hex").slice(0, 32)}.json`;
		add(path, bytes);
		copies.set(file, path);
		return path;
	}
	for (const input of inputs) {
		if (!/(?:^|\/)tsconfig[^/]*\.json$/u.test(input.path)) continue;
		const text = input.bytes.toString("utf8");
		const match = RELATIVE_EXTENDS.exec(text);
		if (match?.[2] === undefined) continue;
		const target = resolve(project, dirname(input.path), match[2]);
		if (!outside(project, target)) continue;
		const copied = await copy(target, []);
		byName.set(input.path, {
			...input,
			bytes: Buffer.from(
				text.replace(
					RELATIVE_EXTENDS,
					`$1${relativeSpecifier(input.path, copied)}$3`,
				),
			),
		});
	}
	return [...byName.values()];
}

async function walkLocalDeploymentInputs(
	projectDir: string,
	hoboHome: string,
	visitor: {
		readonly site?: StaticSite | undefined;
		readonly file: (
			path: string,
			bytes: Buffer,
			mode: number,
		) => Promise<void> | void;
	},
): Promise<LocalDeploymentFingerprint> {
	const project = resolve(projectDir);
	const home = resolve(hoboHome);
	if (project === home)
		throw new Error(
			"HOBO_HOME must be separate from the application project directory",
		);
	const ancestors = new Set<string>();
	const collected: DeploymentInput[] = [];
	async function visit(directory: string): Promise<void> {
		const actual = await realpath(directory);
		if (visitor.site && directory !== actual)
			throw new Error("Unexpected asset directory link");
		if (ancestors.has(actual))
			throw new Error(`Circular deployment input directory: ${directory}`);
		ancestors.add(actual);
		try {
			const entries = await readdir(directory, { withFileTypes: true });
			for (const entry of entries) {
				const file = join(directory, entry.name);
				const path = relative(project, file).split(sep).join("/");
				const generated = /^\.hobo\/(?:build|generated)(?:\/|$)/u.test(path);
				if (
					!generated &&
					(IGNORED_DIRECTORIES.has(entry.name) ||
						temporary(entry.name) ||
						entry.name === ".hobo-codegen.lock" ||
						entry.name.startsWith(".hobo-codegen-"))
				)
					continue;
				if (resolve(file) === home) continue;
				if (path.startsWith(".hobo/") && !generated) continue;
				const info = await stat(file);
				if (info.isDirectory()) await visit(file);
				else if (info.isFile())
					collected.push({
						path,
						bytes: visitor.site
							? await readStaticAsset(file, visitor.site.assets.get(path))
							: await readFile(file),
						mode: info.mode & 0o777,
					});
				else throw new Error(`Unsupported deployment input: ${path}`);
			}
		} finally {
			ancestors.delete(actual);
		}
	}
	await visit(project);
	const inputs = visitor.site
		? collected
		: await withExtendedConfigs(project, collected);
	const hash = createHash("sha256");
	for (const { path, bytes, mode } of [...inputs].sort(byPath)) {
		hash.update(JSON.stringify([path, bytes.length, mode & 0o555]));
		hash.update(bytes);
		await visitor.file(path, bytes, mode);
	}
	return `sha256:${hash.digest("hex")}`;
}

export async function fingerprintLocalDeployment(
	projectDir: string,
	hoboHome: string,
	site?: StaticSite,
	file: (path: string, bytes: Buffer) => void = () => {},
): Promise<`sha256:${string}`> {
	let files = 0;
	const digest = await walkLocalDeploymentInputs(projectDir, hoboHome, {
		site,
		file: (path, bytes) => {
			files++;
			file(path, bytes);
		},
	});
	if (site && files !== site.assets.size)
		throw new Error("Unexpected site inventory");
	return digest;
}

export function localDeploymentSnapshotDirectory(
	projectDir: string,
	fingerprint: LocalDeploymentFingerprint,
): string {
	if (!isLocalDeploymentFingerprint(fingerprint))
		throw new Error("Invalid local deployment fingerprint");
	return join(
		resolve(projectDir),
		".hobo",
		"local-deployment-work",
		fingerprint.slice("sha256:".length),
	);
}

export async function materializeLocalDeploymentSnapshot(
	projectDir: string,
	hoboHome: string,
	expectedFingerprint: LocalDeploymentFingerprint,
): Promise<string> {
	const destination = localDeploymentSnapshotDirectory(
		projectDir,
		expectedFingerprint,
	);
	try {
		const existing = await fingerprintLocalDeployment(destination, hoboHome);
		if (existing !== expectedFingerprint)
			throw new Error("Approved local deployment snapshot is corrupted");
		return destination;
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
			throw error;
	}

	const parent = join(resolve(projectDir), ".hobo", "local-deployment-work");
	await mkdir(parent, { recursive: true });
	const temporaryDirectory = `${destination}.${randomUUID()}.tmp`;
	await mkdir(temporaryDirectory);
	try {
		const actualFingerprint = await walkLocalDeploymentInputs(
			projectDir,
			hoboHome,
			{
				file: async (path, bytes, mode) => {
					const file = join(temporaryDirectory, path);
					await mkdir(dirname(file), { recursive: true });
					await writeFile(file, bytes, { mode });
					await chmod(file, mode & 0o555);
				},
			},
		);
		if (actualFingerprint !== expectedFingerprint)
			throw new Error(
				"Local project inputs changed while creating the approved execution snapshot",
			);
		try {
			await rename(temporaryDirectory, destination);
		} catch (error) {
			if (
				!(
					error instanceof Error &&
					"code" in error &&
					(error.code === "EEXIST" || error.code === "ENOTEMPTY")
				)
			)
				throw error;
			const existing = await fingerprintLocalDeployment(destination, hoboHome);
			if (existing !== expectedFingerprint)
				throw new Error("Approved local deployment snapshot is corrupted");
		}
		if (
			(await fingerprintLocalDeployment(destination, hoboHome)) !==
			expectedFingerprint
		)
			throw new Error("Approved local deployment snapshot is corrupted");
		return destination;
	} finally {
		await rm(temporaryDirectory, { recursive: true, force: true });
	}
}
