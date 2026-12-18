import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import * as Effect from "effect/Effect";

export const rejectUnclaimedDockerfile = () =>
	Effect.die(
		new AlchemyIacError(
			"RIVET_SOURCE_MISMATCH",
			"a RivetKit module claim cannot deploy a Dockerfile",
		),
	);
