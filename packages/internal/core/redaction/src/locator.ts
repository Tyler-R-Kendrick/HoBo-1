import { anyCase } from "./any-case.js";

const SEGMENT = "[A-Za-z0-9._~-]+";

/** A locator's path after `scheme://`: authority, path segments, field. */
export const LOCATOR_PATH = String.raw`${SEGMENT}(?:\/${SEGMENT})+(?:#[A-Za-z0-9._-]+)?`;

/** A whole locator, any scheme. */
export const LOCATOR = String.raw`(?:${anyCase("hobo-token|hobo-secret|secret")}):\/\/${LOCATOR_PATH}|${anyCase("env")}:\/\/[A-Za-z_][A-Za-z0-9_]*`;

/**
 * Where a kept locator ends: at the end of its run, after any closing quotes
 * or brackets around it (`"secret://camp/db"}`), or at an escaped line break
 * (`secret://camp/db\nnext line` in a JSON string), which ends a line of the
 * text it was written in.
 */
export const LOCATOR_END = String.raw`(?:["'}\],)]*(?!\S)|\\[nr])`;
