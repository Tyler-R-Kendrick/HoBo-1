import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

const seconds: Record<string, number> = JSON.parse(
	readFileSync(new URL("./cli-shard-seconds.json", import.meta.url), "utf8"),
);

export function partitionByDuration<T>(
	items: readonly T[],
	count: number,
	key: (item: T) => string,
	duration: (item: T) => number,
	exclusive?: (item: T) => boolean,
): T[][] {
	if (count > 1 && exclusive) {
		const first = items.filter(exclusive);
		if (first.length)
			return [
				first,
				...partitionByDuration(
					items.filter((item) => !exclusive(item)),
					count - 1,
					key,
					duration,
				),
			];
	}
	const shards = Array.from({ length: count }, () => ({
		seconds: 0,
		items: [] as T[],
	}));
	const sorted = items.map((item) => ({
		item,
		key: key(item),
		seconds: duration(item),
	}));
	sorted.sort(
		(a, b) =>
			b.seconds - a.seconds || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
	);
	for (const { item, seconds } of sorted) {
		const shard = shards.reduce((best, candidate) =>
			candidate.seconds < best.seconds ? candidate : best,
		);
		shard.items.push(item);
		shard.seconds += seconds;
	}
	return shards.map((shard) => shard.items);
}

export class DurationBasedSequencer extends BaseSequencer {
	protected isExclusive?: (file: string) => boolean;
	protected seconds: Readonly<Record<string, number>> = seconds;

	override async shard(
		files: TestSpecification[],
	): Promise<TestSpecification[]> {
		const { root, shard } = this.ctx.config;
		if (!shard) return files;

		const path = (file: TestSpecification) =>
			relative(root, file.moduleId).replaceAll("\\", "/");
		const exclusive = (file: TestSpecification) =>
			this.isExclusive?.(path(file)) ?? false;
		if (files.length < shard.count && !files.some(exclusive))
			return super.shard(files);
		const parts = partitionByDuration(
			files,
			shard.count,
			(file) => `${path(file)}\0${file.project.name}\0${file.pool}`,
			(file) => this.seconds[path(file)] ?? 0.2,
			exclusive,
		);
		return parts[shard.index - 1] ?? [];
	}
}
