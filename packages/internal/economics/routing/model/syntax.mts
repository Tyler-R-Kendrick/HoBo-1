import { readFileSync } from "node:fs";
export const read = (name: string) =>
	readFileSync(new URL(name, import.meta.url), "utf8");
export { bind, parse } from "../../calculator/model/bind.mts";
