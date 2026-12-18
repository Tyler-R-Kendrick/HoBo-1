import { isProviderYard } from "@hobo/stations/yard";
import { describe, expect, it } from "vitest";
import deployed from "../station.deploy.js";
import { station } from "../station.js";
import { teamCheckout } from "./fixtures/team-yard.js";

describe("Environment Station registration", () => {
	it("registers Yard values exported by independent modules", () => {
		const team = teamCheckout;
		const result = station({ yards: [...deployed.yards, team] });
		expect(result.yards).toContain(team);
		expect(team.name).toBe("Team edge");
		expect(result.yards.every(isProviderYard)).toBe(true);
	});

	it("rejects a provider ID object in typed and untyped Station declarations", () => {
		expect(() =>
			station({
				// @ts-expect-error
				yards: [{ providerId: "team-infrastructure" }],
			}),
		).toThrow(/configured provider Yard/u);
	});
});
