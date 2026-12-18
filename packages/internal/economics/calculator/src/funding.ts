import type {
	Bundle,
	Grant,
	ProviderOffer,
} from "./_generated/cue/data_models/types.js";
import {
	addDecimal as add,
	compareDecimal as cmp,
	type Decimal,
	formatDecimal as fmt,
	maxDecimal,
	multiplyDecimal,
	subtractDecimal as sub,
	DECIMAL_ZERO as zero,
} from "./decimal.js";
import { amount } from "./rates.js";

export function active(
	window: { starts?: number; expires?: number },
	at: number,
) {
	const start = window.starts ?? 0;
	const end = window.expires ?? Infinity;
	if (end <= start) throw new RangeError("empty pricing window");
	return start <= at && at < end;
}

type Assets = Map<string, Decimal>;
export function accrue(assets: Assets, asset: string, value: Decimal) {
	assets.set(asset, add(assets.get(asset) ?? zero, value));
}
function* formatted(assets: Assets) {
	for (const [id, value] of assets) yield [id, fmt(value)] as const;
}
export function amounts(assets: Assets) {
	return Object.fromEntries(formatted(assets));
}
function grant(assets: Assets, grants: readonly Grant[], at: number) {
	for (const g of grants) {
		if (g.asset === "cash")
			throw new RangeError("cash cannot be issued as a grant");
		if (active(g, at)) accrue(assets, g.asset, amount(g.amount));
	}
}

type Wallet = {
	cash: Decimal;
	assets: Assets;
	purchases: {
		id: string;
		count: number;
		cash: string;
		rewards: Record<string, string>;
	}[];
};

type DeficitNode = Map<string, DeficitNode>;
function deficitIndex(needed: Assets) {
	const root: DeficitNode = new Map();
	return (assets: Assets) => {
		let node = root;
		for (const [id, n] of needed) {
			const key = fmt(maxDecimal(zero, sub(n, assets.get(id) ?? zero)));
			let child = node.get(key);
			if (!child) {
				child = new Map();
				node.set(key, child);
			}
			node = child;
		}
		return node;
	};
}
function merge(left: Assets, right: Assets) {
	const sum = new Map(left);
	for (const [id, v] of right) accrue(sum, id, v);
	return sum;
}

function validate(bundle: Bundle) {
	if (bundle.purchased > bundle.limit || bundle.stages[0].after !== 0)
		throw new RangeError("invalid bundle schedule");
	let prior = -1;
	for (const stage of bundle.stages) {
		if (stage.after <= prior)
			throw new RangeError("purchase thresholds must increase");
		prior = stage.after;
	}
}

export function fund(usage: Assets, offer: ProviderOffer, at: number) {
	const balances: Assets = new Map();
	grant(balances, offer.balances ?? [], at);
	const needed = new Map(usage);
	grant(needed, offer.reserves ?? [], at);
	const deficits = deficitIndex(needed);
	const funded = deficits(needed);
	const initial = deficits(balances);
	let frontier = new Map<DeficitNode, Wallet>([
		[initial, { cash: zero, assets: balances, purchases: [] }],
	]);
	let work = 0;
	const ids = new Set<string>();
	for (const bundle of offer.bundles ?? []) {
		if (ids.has(bundle.id)) throw new RangeError("duplicate bundle");
		ids.add(bundle.id);
		validate(bundle);
		if (!active(bundle, at)) continue;
		const next = new Map(frontier);
		const price = amount(bundle.price);
		const rewards: Assets = new Map();
		let cash = zero,
			index = 0;
		let stage = bundle.stages[0];
		const pending = new Map(frontier);
		pending.delete(funded);
		for (
			let count = 1;
			pending.size && count <= bundle.limit - bundle.purchased;
			count++
		) {
			work += pending.size;
			if (work > 100000) return { status: "incomplete" } as const;
			while (
				(bundle.stages[index + 1]?.after ?? Infinity) <=
				bundle.purchased + count - 1
			) {
				const change = bundle.stages[++index];
				if (change) stage = change;
			}
			work += stage.rewards.length;
			if (work > 100000) return { status: "incomplete" } as const;
			cash = add(
				cash,
				multiplyDecimal(price, {
					coefficient: BigInt(10000 - stage.discountBps),
					scale: 4,
				}),
			);
			grant(rewards, stage.rewards, at);
			const purchase = {
				id: bundle.id,
				count,
				cash: fmt(cash),
				rewards: amounts(rewards),
			};
			for (const [key, wallet] of pending) {
				const assets = merge(wallet.assets, rewards);
				const state = deficits(assets);
				if (state === funded) pending.delete(key);
				const cost = add(wallet.cash, cash);
				const best = next.get(state);
				if (!best || cmp(cost, best.cash) < 0)
					next.set(state, {
						cash: cost,
						assets,
						purchases: [...wallet.purchases, purchase],
					});
			}
		}
		frontier = next;
	}
	const best = frontier.get(funded);
	if (!best) return { status: "insufficient-credits" } as const;
	const remaining = new Map(best.assets);
	for (const [id, value] of usage)
		remaining.set(id, sub(remaining.get(id) ?? zero, value));
	return {
		status: "funded",
		cash: best.cash,
		purchases: best.purchases,
		remaining: amounts(remaining),
	} as const;
}
