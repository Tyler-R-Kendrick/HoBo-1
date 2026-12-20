import { writeFileSync } from "node:fs";

const [out, status] = process.argv.slice(2);
if (out !== undefined) writeFileSync(out, JSON.stringify({ env: process.env }));
process.exit(Number(status ?? "0"));
