import assert from "node:assert/strict";
import { it } from "node:test";
import fc from "fast-check";
import { partitionByDuration } from "../ci/cli-shard-by-duration.ts";

it("partitions every selected CLI test once regardless of discovery order", () => {
	fc.assert(
		fc.property(
			fc.array(fc.integer({ min: 1, max: 500 }), { maxLength: 100 }),
			fc.integer({ min: 1, max: 16 }),
			(weights, count) => {
				const files = weights.map((duration, i) => ({
					name: `test/${i}.test.ts`,
					duration,
				}));
				const partition = (selected: typeof files) =>
					partitionByDuration(
						selected,
						count,
						(file) => file.name,
						(file) => file.duration,
					);
				const shards = partition(files);
				assert.equal(shards.length, count);
				assert.deepEqual(shards, partition([...files].reverse()));
				assert.deepEqual(
					shards
						.flat()
						.map((file) => file.name)
						.sort(),
					files.map((file) => file.name).sort(),
				);
				assert.equal(
					shards.filter((shard) => shard.length > 0).length,
					Math.min(count, files.length),
				);
				const loads = shards.map((shard) =>
					shard.reduce((load, file) => load + file.duration, 0),
				);
				assert.ok(
					Math.max(...loads) - Math.min(...loads) <= Math.max(0, ...weights),
				);
			},
		),
	);
});

it("balances expensive files even when consecutive files in discovery order are expensive", () => {
	const weights = [50, 48, 34, 32, 30, 24, 18, 11, 8, 5, 4, 1];
	const shards = partitionByDuration(weights, 4, String, (weight) => weight);
	const loads = shards.map((shard) =>
		shard.reduce((sum, value) => sum + value, 0),
	);
	const minimum = Math.ceil(weights.reduce((sum, value) => sum + value, 0) / 4);
	assert.equal(Math.max(...loads), minimum);
});
