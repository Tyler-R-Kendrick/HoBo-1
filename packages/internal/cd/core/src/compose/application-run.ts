import type { JsonObject } from "@hobo/core";
import { sha256Digest } from "../artifacts/digest.js";
import type {
	ArtifactStore,
	CdContext,
	CiArtifactReader,
	CiEventReader,
	Digest,
} from "../ports.js";
import {
	CI_RESULT_EVENT,
	CI_SCAN_LIMIT,
	ciOutputs,
} from "../sources/drivers/hobo-ci.js";
import {
	field,
	isRecord,
	isText,
	list,
	parseJson,
	text,
} from "../sources/json.js";

export type SuccessfulRun = Readonly<{
	repository: string;
	pipelineId: string;
	branch: string;
	runId: string;
	attempt: number;
	outputs: ReadonlyMap<string, Digest>;
}>;
type RunReaders = Readonly<{
	readCiEvents?: CiEventReader;
	readCiArtifact?: CiArtifactReader;
	artifacts: Pick<ArtifactStore, "get">;
}>;

function successfulLease(data: JsonObject, run: SuccessfulRun) {
	const detail = field(data, "detail");
	const lease = isText(detail) ? parseJson(detail) : data;
	if (!isRecord(lease)) return;
	const result = field(lease, "result");
	if (!isRecord(result)) return;
	const status = text(result, "status");
	const id = status === "succeeded" ? text(lease, "id") : text(result, "id");
	const repository = text(lease, "repository");
	const branch = text(lease, "headBranch") ?? text(lease, "branch");
	const pipeline = text(lease, "pipelineId");
	const attempt = field(lease, "runAttempt") ?? field(lease, "attempt");
	if (
		id !== run.runId ||
		(status !== "succeeded" && status !== "passed") ||
		(repository && repository !== run.repository) ||
		(!repository && !run.pipelineId) ||
		(run.pipelineId && pipeline !== run.pipelineId) ||
		(branch && branch !== run.branch) ||
		(status === "succeeded" && pipeline && text(result, "id") !== pipeline) ||
		attempt !== run.attempt
	)
		return;
	const outputs = ciOutputs(
		{
			repository: run.repository,
			result: {
				id,
				status: "passed",
				artifacts: [...list(result, "artifacts")],
			},
		},
		run.repository,
	);
	for (const [path, digest] of run.outputs) {
		const matches = outputs.filter((output) => output.path === path);
		if (
			matches.length !== 1 ||
			matches[0]?.runId !== id ||
			`sha256:${matches[0].sha256}` !== digest
		)
			return;
		if (
			list(result, "artifacts").filter(
				(artifact) => text(artifact, "path") === path,
			).length !== 1
		)
			return;
	}
	return result;
}

async function readOutput(
	readers: RunReaders,
	result: JsonObject,
	runId: string,
	path: string,
	digest: Digest,
) {
	if (readers.readCiArtifact) return readers.readCiArtifact(runId, path);
	const item = list(result, "artifacts").find(
		(artifact) => text(artifact, "path") === path,
	);
	const inline = text(item, "data");
	if (inline === undefined) return readers.artifacts.get(digest);
	if (inline.length > 1398104) return;
	const bytes = Buffer.from(inline, "base64");
	if (bytes.byteLength > 1048576 || bytes.toString("base64") !== inline) return;
	return bytes;
}

export async function successfulRunBytes(
	readers: RunReaders,
	run: SuccessfulRun,
	ctx: CdContext,
): Promise<ReadonlyMap<string, Uint8Array> | undefined> {
	if (!readers.readCiEvents) return;
	const signal = ctx.signal ?? new AbortController().signal;
	let scanned = 0;
	for await (const event of readers.readCiEvents(undefined, signal)) {
		if (signal.aborted || ++scanned > CI_SCAN_LIMIT) return;
		if (event.type !== CI_RESULT_EVENT) continue;
		const result = successfulLease(event.data, run);
		if (!result) continue;
		const assets = new Map<string, Uint8Array>();
		let remaining = 256 * 1024 * 1024;
		for (const [path, digest] of run.outputs) {
			signal.throwIfAborted();
			const bytes = await readOutput(readers, result, run.runId, path, digest);
			if (
				!bytes?.byteLength ||
				bytes.byteLength > remaining ||
				sha256Digest(bytes) !== digest
			)
				return;
			remaining -= bytes.byteLength;
			assets.set(path, Uint8Array.from(bytes));
		}
		return assets;
	}
	return;
}
