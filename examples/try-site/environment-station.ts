import {
	type DefineStationConfig,
	defineStation,
	type ProviderYard as Yard,
} from "@hobo/stations/yard";

export type EnvironmentStationYard = Yard;
export type EnvironmentStationConfig = Pick<DefineStationConfig, "yards">;

export type EnvironmentStation = {
	readonly kind: "environment-station";
	readonly yards: readonly Yard[];
};

export function environmentStation(
	config: EnvironmentStationConfig,
): EnvironmentStation {
	const { yards } = defineStation("examples", config);
	return Object.freeze({ kind: "environment-station", yards });
}
