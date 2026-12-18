import { strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";

const induction = new URL(
	"./Prove/internal/Induction.js",
	import.meta.resolve("@alchemy.run/domain/Prove"),
);
async function fullAgreement() {
	let loaded = false;
	const hooks = registerHooks({
		load(url, context, next) {
			if (url !== induction.href) return next(url, context);
			const source = readFileSync(induction, "utf8");
			const guard = "compared < MAX_COMPARED";
			strictEqual(source.split(guard).length, 3);
			loaded = true;
			return {
				format: "module",
				shortCircuit: true,
				source: source.replace(guard, "compared < MAX_PATHS"),
			};
		},
	});
	try {
		const prover = await import("@alchemy.run/domain/Prove");
		strictEqual(loaded, true);
		return prover;
	} finally {
		hooks.deregister();
	}
}
export const Prove = await fullAgreement();
