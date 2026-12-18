import { resolveHoboHome } from "@hobo/core/hobo-home";

export function defaultHoboHome(env: NodeJS.ProcessEnv = process.env): string {
	return resolveHoboHome(env);
}
