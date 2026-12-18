import assert from "node:assert/strict";
import { deliverPaired } from "../../../../apps/cli/src/owner-device-delivery.js";
import { OwnerDeviceFailure } from "../../../../apps/cli/src/owner-device-failure.js";

const endings = [
	"qualified",
	"declined",
	"expired",
	"lost",
	"in-progress",
	"other-target",
	"unbound",
	"different-freight",
	"contradictory",
] as const;
type Target = "preview" | "production";

async function check(
	target: Target,
	corrections: number,
	ending: (typeof endings)[number],
) {
	const sent: Target[] = [];
	const approved: boolean[] = [];
	const promoted: string[] = [];
	let connected = true;
	let remaining = corrections;
	const send: Parameters<typeof deliverPaired>[5] = async (current) => {
		sent.push(current);
		const receipt = {
			node: current,
			state: "PROMOTED",
			freightId: "candidate",
		};
		const promoted = {
			ok: true,
			tool: "ci",
			status: "ok",
			code: "HOBO_CI_DEPLOYED",
			output: { data: { delivery: receipt } },
		};
		if (current !== target || remaining < 0) return promoted;
		const refused = {
			ok: false,
			tool: "ci",
			status: "error",
			code: "HOBO_CI_SECRET_STORE_NOT_CONNECTED",
			output: null,
		};
		if (remaining-- > 0) return refused;
		switch (ending) {
			case "lost":
				throw Error("synthetic");
			case "declined":
				return refused;
			case "expired":
				connected = false;
				break;
			case "in-progress":
				receipt.state = "IN_PROGRESS";
				break;
			case "other-target":
				return {
					...promoted,
					output: { data: { delivery: { ...receipt, node: "other" } } },
				};
			case "unbound":
				receipt.freightId = " ";
				break;
			case "different-freight":
				receipt.freightId = "other";
				break;
			case "contradictory":
				return { ...refused, output: promoted.output };
		}
		return promoted;
	};
	const result = await deliverPaired(
		async (_method, params) => {
			approved.push(params.retry === true);
			return {
				action: ending === "declined" && remaining < 0 ? "decline" : "accept",
				content: {},
			};
		},
		new AbortController().signal,
		(status) => {
			if (status === "completed") promoted.push(sent.at(-1) ?? "");
		},
		async () => {},
		() => connected,
		send,
	).then(
		() => "completed",
		(error) => {
			assert(error instanceof OwnerDeviceFailure);
			return error.code;
		},
	);

	const qualified = ending === "qualified";
	const earlier: Target[] = target === "production" ? ["preview"] : [];
	const expected =
		ending === "declined"
			? "HOBO_OWNER_DELIVERY_STOPPED"
			: ending === "expired"
				? "HOBO_OWNER_SESSION_CLOSED"
				: qualified
					? "completed"
					: "HOBO_OWNER_DELIVERY_UNCERTAIN";
	assert.equal(result, expected);
	assert.deepEqual(sent, [
		...earlier,
		...Array(corrections + 1).fill(target),
		...(qualified && target === "preview" ? ["production"] : []),
	]);
	assert.deepEqual(promoted, qualified ? ["preview", "production"] : earlier);
	assert.deepEqual(approved, [
		...Array(corrections).fill(true),
		...(qualified || ending === "expired" ? [] : [ending === "declined"]),
	]);
}

let traces = 0;
for (const target of ["preview", "production"] as const) {
	for (const corrections of [0, 1, 2]) {
		for (const ending of endings) {
			if (ending === "different-freight" && target === "preview") continue;
			await check(target, corrections, ending);
			traces++;
		}
	}
}
console.log("Verified", traces, "approval, receipt and delivery traces");
