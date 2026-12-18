import type { JsonValue } from "../json.js";

export interface IacProviderPort<
	Program,
	Diff,
	Outputs,
	Drift,
	Destroy = void,
> {
	readonly id: string;
	preview(program: Program): Promise<Diff>;
	apply(program: Program): Promise<Outputs>;
	refresh(program: Program): Promise<Drift>;
	destroy(program: Program): Promise<Destroy>;
}

export type JsonIacProvider = IacProviderPort<
	JsonValue,
	JsonValue,
	JsonValue,
	JsonValue,
	JsonValue
>;

export interface IacDiff {
	summary: string;
	changes: number;
}

export interface IacDriftReport {
	drift: boolean;
	observed: Record<string, string>;
}

export type IacExecutionProvider<Program> = IacProviderPort<
	Program,
	IacDiff,
	Record<string, string>,
	IacDriftReport
>;
