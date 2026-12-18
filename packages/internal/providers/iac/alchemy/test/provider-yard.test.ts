import {
	defineStation,
	isProviderYard,
	yardToContract,
} from "@hobo/yards/provider-contract";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import { configureYard } from "../src/yard.js";
import { mappings, TeamService } from "./fixtures/provider-yard.js";

it("carries a custom resource and its provider through Station registration", () => {
	const provider = configureYard({
		name: "Team host",
		mappings,
		providers: () =>
			Provider.succeed(TeamService, {
				reconcile: ({ news }) => Effect.succeed({ url: news.endpoint }),
				delete: () => Effect.void,
			}),
	});
	const [registered] = defineStation("team", { yards: [provider] }).yards;
	expect(registered).toBe(provider);
	expect(registered?.mappings.service).toBe(mappings.service);
	expect(isProviderYard(provider)).toBe(true);
	expect(
		Effect.isEffect(provider.mappings.service.build("https://team.example")),
	).toBe(true);
	expect(Layer.isLayer(provider.providers())).toBe(true);
	expect(isProviderYard(yardToContract(provider))).toBe(false);
});
