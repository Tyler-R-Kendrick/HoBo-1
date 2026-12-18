import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	allowedMethod,
	type Gh,
	land,
	type MergeMethod,
	type Pull,
	parseArgs,
	plan,
	stacks,
} from "../dev/land-stacks.mts";

const pull = (number: number, base: string, draft = false): Pull => ({
	number,
	title: `layer ${number}`,
	branch: `layer-${number}`,
	base,
	head: `${number}`.padStart(40, "a"),
	draft,
});

const chain = (...numbers: number[]) =>
	numbers.map((number, index) =>
		pull(number, index === 0 ? "main" : `layer-${numbers[index - 1]}`),
	);

function fake(pulls: Pull[], method: MergeMethod, segments: number[] = []) {
	let open = [...pulls];
	const landed: Array<{
		number: number;
		head: string;
		method?: MergeMethod | undefined;
	}> = [];
	const gh: Gh = {
		pulls: () => open,
		mergeMethod: () => method,
		landStack(top, how) {
			landed.push({ number: top.number, head: top.head, method: how });
			if (top.base === "main") return { status: "enqueued", message: "queued" };
			return {
				status: "pending",
				message: "started",
				request: `r${top.number}`,
			};
		},
		settle(top) {
			const start = Math.max(
				...segments.filter((first) => first <= top.number),
			);
			const below = open.find((candidate) => candidate.number === start - 1);
			open = open
				.filter(
					(candidate) =>
						candidate.number < start || candidate.number > top.number,
				)
				.map((candidate) =>
					candidate === below
						? { ...candidate, head: `${top.number}`.padStart(40, "f") }
						: candidate,
				);
			return { status: "merged", message: "merged" };
		},
	};
	return { gh, landed };
}

describe("stack discovery", () => {
	it("follows each chain from its main-based bottom and stops at forks", () => {
		const pulls = [
			...chain(1, 2, 3),
			pull(4, "layer-3"),
			pull(5, "layer-3"),
			pull(6, "main"),
		];
		assert.deepEqual(
			stacks(pulls).map((stack) => [
				stack.bottom.number,
				stack.layers.map((layer) => layer.number),
			]),
			[
				[1, [2, 3]],
				[6, []],
			],
		);
	});

	it("lands only the ready layers below the first draft", () => {
		const [bottom, ...layers] = chain(1, 2, 3, 4);
		assert.ok(bottom);
		const drafted = layers.map((layer) =>
			layer.number === 3 ? { ...layer, draft: true } : layer,
		);
		const result = plan({ bottom, layers: drafted });
		assert.deepEqual(
			result.ready.map((layer) => layer.number),
			[2],
		);
		assert.deepEqual(
			result.held.map((layer) => layer.number),
			[3, 4],
		);
		assert.equal(plan({ bottom, layers }, 1).ready.length, 1);
		assert.deepEqual(
			plan({ bottom: { ...bottom, draft: true }, layers }).ready,
			[],
		);
	});
});

describe("landing", () => {
	it("previews without landing anything", () => {
		const { gh, landed } = fake(chain(1, 2, 3), "merge");
		assert.match(
			land(gh, { apply: false }).join("\n"),
			/#1\.\.#3 land as one unit/u,
		);
		assert.deepEqual(landed, []);
	});

	it("asks GitHub to land each stack once, from its top ready layer at its reviewed head", () => {
		const { gh, landed } = fake([...chain(1, 2, 3), pull(9, "main")], "merge");
		land(gh, { apply: true });
		assert.deepEqual(landed, [
			{ number: 3, head: "3".padStart(40, "a"), method: "merge" },
			{ number: 9, head: "9".padStart(40, "a"), method: "merge" },
		]);
	});

	it("follows GitHub's native stack segments down to the queue", () => {
		const { gh, landed } = fake(chain(1, 2, 3, 4, 5), "squash", [2, 4]);
		const report = land(gh, { apply: true });
		assert.deepEqual(
			landed.map((entry) => [entry.number, entry.head.slice(-1)]),
			[
				[5, "5"],
				[3, "5"],
				[1, "3"],
			],
		);
		assert.match(report.join("\n"), /#1: enqueued/u);
	});

	it("skips a stack whose bottom is a draft and limits landing to a named stack", () => {
		const drafted = chain(1, 2).map((layer, index) =>
			index === 0 ? { ...layer, draft: true } : layer,
		);
		const { gh, landed } = fake([...drafted, ...chain(7, 8)], "squash");
		land(gh, { apply: true });
		assert.deepEqual(
			landed.map((entry) => entry.number),
			[8],
		);
		const named = fake([...chain(1, 2), ...chain(7, 8)], "squash");
		land(named.gh, { apply: true, only: 2 });
		assert.deepEqual(
			named.landed.map((entry) => entry.number),
			[2],
		);
	});
});

describe("arguments", () => {
	it("accepts only known flags", () => {
		assert.deepEqual(parseArgs(["--pr=4", "--max=3", "--apply"]), {
			apply: true,
			only: 4,
			maxLayers: 3,
			repo: "Hobo-Labs/HoBo",
		});
		assert.throws(() => parseArgs(["--force"]));
	});

	it("ignores the separator pnpm passes through from `pnpm run stack:land -- …`", () => {
		assert.deepEqual(parseArgs(["--", "--pr=5", "--apply"]), {
			apply: true,
			only: 5,
			maxLayers: undefined,
			repo: "Hobo-Labs/HoBo",
		});
	});
});

describe("layer merge commits under a squash-only main", () => {
	const layered = (
		pulls: Pull[],
		allowsMergeCommits: boolean,
		refuse: number[] = [],
	) => {
		let open = [...pulls];
		const calls: string[] = [];
		const gh: Gh = {
			pulls: () => open,
			mergeMethod: () => "squash",
			allowsMergeCommits: () => allowsMergeCommits,
			mergeLayer(layer) {
				calls.push(`merge #${layer.number} at ${layer.head.slice(-2)}`);
				if (refuse.includes(layer.number))
					return { status: "failed", message: "Head branch was modified" };
				open = open
					.filter((candidate) => candidate !== layer)
					.map((candidate) =>
						candidate.branch === layer.base
							? { ...candidate, head: `${layer.number}`.padStart(40, "m") }
							: candidate,
					);
				return {
					status: "merged",
					message: "Pull Request successfully merged",
				};
			},
			landStack(top, how) {
				calls.push(
					`land #${top.number} ${how ?? "queue"} at ${top.head.slice(-2)}`,
				);
				return { status: "enqueued", message: "queued" };
			},
			settle: () => ({ status: "failed", message: "unused" }),
		};
		return { gh, calls };
	};

	it("merges each layer into the one below with a merge commit, top down, then queues only the bottom", () => {
		const { gh, calls } = layered(chain(1, 2, 3), true);
		const report = land(gh, { apply: true });
		assert.deepEqual(calls, [
			"merge #3 at a3",
			"merge #2 at m3",
			"land #1 squash at m2",
		]);
		assert.match(report.join("\n"), /#1: enqueued/u);
	});

	it("keeps GitHub's stacked merge when the repository forbids merge commits", () => {
		const { gh, calls } = layered(chain(1, 2, 3), false);
		land(gh, { apply: true });
		assert.deepEqual(calls, ["land #3 squash at a3"]);
	});

	it("stops before queueing when a layer merge is refused", () => {
		const { gh, calls } = layered(chain(1, 2, 3), true, [2]);
		const report = land(gh, { apply: true });
		assert.deepEqual(calls, ["merge #3 at a3", "merge #2 at m3"]);
		assert.match(report.join("\n"), /#2: failed Head branch was modified/u);
	});

	it("previews without merging any layer", () => {
		const { gh, calls } = layered(chain(1, 2, 3), true);
		land(gh, { apply: false });
		assert.deepEqual(calls, []);
	});
});

describe("GitHub refusals", () => {
	const scripted = (
		answers: Array<(top: Pull, how?: MergeMethod) => string>,
	) => {
		const calls: string[] = [];
		const gh: Gh = {
			pulls: () => chain(1, 2, 3, 4),
			mergeMethod: () => "squash",
			landStack(top, how) {
				calls.push(`#${top.number} ${how ?? "queue"}`);
				const answer = answers.shift()?.(top, how) ?? "enqueued";
				return answer === "enqueued"
					? { status: "enqueued", message: "queued" }
					: { status: "failed", message: answer };
			},
			settle: () => ({ status: "failed", message: "unused" }),
		};
		return { gh, calls };
	};

	it("lands the layers under one that is not a descendant of its parent", () => {
		const { gh, calls } = scripted([
			() =>
				"Stack needs to be rebased: PR #3's branch is not a linear descendant of PR #2's branch.",
		]);
		const report = land(gh, { apply: true });
		assert.deepEqual(calls, ["#4 squash", "#2 squash"]);
		assert.match(report.join("\n"), /#3 is not a descendant/u);
	});

	it("lets the merge queue choose the method for the segment that reaches main", () => {
		const { gh, calls } = scripted([
			() =>
				"Custom merge params are not supported when merging via a merge queue",
		]);
		land(gh, { apply: true });
		assert.deepEqual(calls, ["#4 squash", "#4 queue"]);
	});
});

describe("merge method", () => {
	const rules = (methods: string[]) =>
		JSON.stringify([
			{ type: "pull_request", parameters: { allowed_merge_methods: methods } },
		]);
	it("uses merge commits only when the repository and the main ruleset both allow them", () => {
		assert.equal(allowedMethod(true, rules(["merge"])), "merge");
		assert.equal(allowedMethod(true, rules(["squash"])), "squash");
		assert.equal(allowedMethod(false, rules(["merge"])), "squash");
		assert.equal(allowedMethod(true, "[]"), "merge");
	});
});
