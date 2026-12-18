declare module "@hobo/sdk" {
	export type HoboJson =
		| string
		| number
		| boolean
		| null
		| HoboJson[]
		| { [key: string]: HoboJson };

	export interface HoboOptions {
		name: string;
		template:
			| "starter.cli.todo"
			| "starter.cli.api"
			| "starter.cli.agent"
			| "starter.cli.fullstack";
	}

	export interface HoboRequest {
		path: string;
	}

	export interface HoboResponse {
		status: number;
		body: { [key: string]: HoboJson };
	}

	export interface HoboResource<TStore> {
		name: string;
		store: TStore;
	}

	export interface HoboHandler {
		route: string;
		run(request: HoboRequest): Promise<HoboResponse>;
	}

	export interface Hobo {
		resource<TStore>(name: string, store: TStore): HoboResource<TStore>;
		api(
			route: string,
			handler: (request: HoboRequest) => Promise<HoboResponse>,
		): HoboHandler;
	}

	export function createHobo(options: HoboOptions): Hobo;
}
