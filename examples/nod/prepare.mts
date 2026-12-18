import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
	chmod,
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	open,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

import { revision } from "./src/images.ts";
import { prepareImages } from "./src/prepare-images.mts";

const proxy = {
	name: "docker-proxy.mjs",
	bytes: 10_606,
	sha256: "8322d873d2070e98066ebf79e85fa9454fba6a03744e1a6b3073aa294b262107",
	url: `https://raw.githubusercontent.com/n8n-io/nod/${revision}/deployment/self-host/docker-proxy.mjs`,
};
const model = {
	name: "Qwen3.5-2B-Q4_K_M.gguf",
	bytes: 1_280_835_840,
	sha256: "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223",
	url: "https://huggingface.co/unsloth/Qwen3.5-2B-GGUF/resolve/f6d5376be1edb4d416d56da11e5397a961aca8ae/Qwen3.5-2B-Q4_K_M.gguf",
};

async function digest(path: string) {
	const file = await lstat(path);
	const readBit = file.uid === 1000 ? 0o400 : file.gid === 1000 ? 0o040 : 0o004;
	if (!file.isFile() || !(file.mode & readBit))
		throw new Error("Expected a regular file readable by container user 1000.");
	const hash = createHash("sha256");
	for await (const bytes of createReadStream(path)) hash.update(bytes);
	return hash.digest("hex");
}

async function privateDirectory(path: string) {
	await mkdir(path, { recursive: true, mode: 0o700 });
	const dir = await lstat(path);
	if (
		!dir.isDirectory() ||
		dir.uid !== process.getuid?.() ||
		(dir.mode & 0o077) !== 0
	)
		throw new Error("Use a private directory owned by your account.");
}

async function verify(path: string, asset: typeof model) {
	if (
		(await lstat(path)).size !== asset.bytes ||
		(await digest(path)) !== asset.sha256
	)
		throw new Error(`Restore the verified ${asset.name} before retrying.`);
}

async function download(asset: typeof model, path: string) {
	console.log(`Downloading ${asset.name}.`);
	const response = await fetch(asset.url, {
		signal: AbortSignal.timeout(900_000),
	});
	if (!response.ok || !response.body || !response.url.startsWith("https://"))
		throw new Error(`Could not download ${asset.name}.`);
	const file = await open(path, "wx", 0o600);
	try {
		let count = 0;
		for await (const bytes of response.body) {
			count += bytes.byteLength;
			if (count > asset.bytes)
				throw new Error(`Unexpected size for ${asset.name}.`);
			await file.writeFile(bytes);
		}
	} finally {
		await file.close();
	}
}

async function ensureAsset(
	asset: typeof model,
	directory: string,
	offline: boolean,
	copyFrom?: string,
) {
	const target = join(directory, asset.name);
	try {
		await lstat(target);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
			throw error;
		if (offline && !copyFrom)
			throw new Error(`Missing offline asset ${asset.name}.`);
		const temporary = await mkdtemp(join(directory, ".download-"));
		try {
			const path = join(temporary, asset.name);
			if (copyFrom) {
				await verify(copyFrom, asset);
				await copyFile(copyFrom, path);
			} else await download(asset, path);
			await chmod(path, 0o644);
			await verify(path, asset);
			await rename(path, target);
			return target;
		} finally {
			await rm(temporary, { recursive: true, force: true });
		}
	}
	await verify(target, asset);
	return target;
}

function outsideProject(projectDir: string, target: string) {
	const delta = relative(projectDir, target);
	return delta === ".." || delta.startsWith("../");
}

async function main() {
	const { values } = parseArgs({
		options: {
			"approve-local": { type: "boolean" },
			home: { type: "string" },
			model: { type: "string" },
			proxy: { type: "string" },
			offline: { type: "boolean", default: false },
		},
	});
	if (!values["approve-local"] || !values.home || !isAbsolute(values.home))
		throw new Error(
			"Review the local deployment and use --approve-local --home <absolute HoBo home>.",
		);

	const projectDir = await realpath(import.meta.dirname);
	const home = resolve(values.home);
	if (!outsideProject(projectDir, home))
		throw new Error("Choose a HoBo home outside the project.");
	await mkdir(home, { recursive: true, mode: 0o700 });
	if ((await realpath(home)) !== home)
		throw new Error("Use the canonical path to the HoBo home.");
	const approvals = join(home, "local-containers");
	await privateDirectory(approvals);
	const assets = join(projectDir, ".assets");
	await privateDirectory(assets);

	const modelPath = values.model
		? await realpath(values.model)
		: await ensureAsset(model, approvals, values.offline);
	if (!outsideProject(projectDir, modelPath) || modelPath.includes("$"))
		throw new Error(
			"Supply the model from outside the project using a path without interpolation.",
		);
	if (values.model) await verify(modelPath, model);
	await ensureAsset(proxy, assets, values.offline, values.proxy);
	const projectId = createHash("sha256").update(projectDir).digest("hex");
	const files = [
		"./src/ingress.mts",
		"./src/model-api.mts",
		"./owner.md",
		"./.assets/docker-proxy.mjs",
	];
	const scratch = await mkdtemp(join(tmpdir(), "nod-build-"));
	const temporary = join(approvals, `.${randomUUID()}`);
	try {
		const approval = {
			schemaVersion: "hobo.local-containers/v1",
			projectDir,
			composeSha256: await digest(join(projectDir, "local.compose.json")),
			images: await prepareImages(scratch, values.offline),
			files: Object.fromEntries(
				await Promise.all(
					files.map(async (path) => [
						path,
						await digest(join(projectDir, path)),
					]),
				),
			),
			assets: { MODEL_PATH: { path: modelPath, sha256: model.sha256 } },
			socketService: "runtime",
			secrets: {
				NOD_AUTH_TOKEN: "hex",
				NOD_VAULT_KEY: "base64",
				NOD_POSTGRES_PASSWORD: "hex",
			},
		};
		await writeFile(temporary, JSON.stringify(approval), {
			flag: "wx",
			mode: 0o600,
		});
		await rename(temporary, join(approvals, `${projectId}.json`));
	} finally {
		await rm(temporary, { force: true });
		await rm(scratch, { recursive: true, force: true });
	}
	console.log("Local assets verified. Use hobo up to deploy.");
	console.log(
		`Owner sign-in entry: HOBO_${projectId.slice(0, 16).toUpperCase()}_NOD_AUTH_TOKEN`,
	);
}

await main();
