import { FeatureFlagStore } from "@hobo/identity-core";

export type ProgressiveFlagPort = {
	define(input: {
		readonly key: string;
		readonly percentage: number;
		readonly metadata?: Readonly<Record<string, string>>;
	}): void;
};

export function createProgressiveFlagPort(
	now: () => string,
): ProgressiveFlagPort {
	const store = new FeatureFlagStore({ now });
	return {
		define(input) {
			store.define(input);
		},
	};
}
