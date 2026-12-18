import { Resource } from "alchemy/Resource";
import * as Effect from "effect/Effect";

type TeamService = Resource<
	"Team.Service",
	{ endpoint: string },
	{ url: string }
>;
export const TeamService = Resource<TeamService>("Team.Service");

export const mappings = {
	service: {
		build: (endpoint: string) =>
			Effect.gen(function* () {
				const service = yield* TeamService("service", { endpoint });
				return {
					primary: service,
					resources: [service],
					boundDependencies: [],
				};
			}),
	},
};
