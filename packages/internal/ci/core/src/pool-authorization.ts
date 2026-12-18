type ObservedPool = Readonly<{
	label: string;
	tier: string;
	priceClass?: "free" | "prepaid" | undefined;
	health: string;
	freeSlots: number;
}>;

export async function authorizeObservedPools<Pool extends ObservedPool>(
	pools: readonly Pool[],
	authorize: ((runner: string) => Promise<boolean>) | undefined,
): Promise<Array<Pool | (Omit<Pool, "health"> & { health: "down" })>> {
	return Promise.all(
		pools.map(async (pool) => {
			const paid =
				pool.priceClass !== "free" ||
				["agent37", "boat", "external"].includes(pool.tier);
			if (!paid) return pool;
			try {
				if (authorize && (await authorize(pool.label))) return pool;
			} catch {}
			return { ...pool, health: "down" as const, freeSlots: 0 };
		}),
	);
}
