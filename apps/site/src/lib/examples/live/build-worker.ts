import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { build, type OutputFile } from "esbuild";

function compiled(files: OutputFile[]) {
	const [output] = files;
	if (!output) throw new Error("No example code was compiled.");
	return output.text;
}

export async function compileRelay() {
	return compile("relay");
}

export async function compile(target: "relay" | "browser") {
	const bundle = await build({
		stdin: {
			contents:
				target === "browser"
					? 'export {priceQuestion,runGateway,loadOffers,planQuestion} from "./gateway/index.ts";'
					: `export {relay} from "./worker.ts";`,
			resolveDir: dirname(fileURLToPath(import.meta.url)),
		},
		bundle: true,
		...(target === "browser"
			? { format: "esm" as const }
			: { format: "iife" as const, globalName: "HoBo" }),
		platform: "browser",
		target: "es2022",
		minify: true,
		write: false,
	});
	return compiled(bundle.outputFiles);
}

export async function compilePacking() {
	const dir = dirname(fileURLToPath(import.meta.url));
	const worker = await build({
		entryPoints: [dir + "/../browser/model.worker.ts"],
		bundle: true,
		format: "esm",
		target: "es2022",
		write: false,
		minify: true,
	});
	const model = compiled(worker.outputFiles);
	const helper = await build({
		stdin: {
			resolveDir: dir,
			contents: `
 import {mountPacking} from "../browser/packing.ts"
 const source=URL.createObjectURL(new Blob([${JSON.stringify(model)}],{type:"text/javascript"}))
 const end=new AbortController()
 mountPacking(document.querySelector("[data-assistant]"),source,
 ()=>list.map(item=>({text:item.text,completed:item.done})),
 async text=>{
 if(list.length>=200)throw new Error("The list is full.")
 const item={text,done:false}
 list.push(item);save();add(item)
 },end.signal)
 `,
		},
		format: "iife",
		bundle: true,
		platform: "browser",
		target: "es2022",
		write: false,
		minify: true,
	});
	return compiled(helper.outputFiles);
}

export function campBinary() {
	return readFileSync(
		new URL("../../../../public/examples/native/pack.wasm", import.meta.url),
	);
}

export function greetingHandlers() {
	return readFileSync(
		new URL(
			"../../../../../../examples/try-site/apps/hello-world/handlers.txt",
			import.meta.url,
		),
		"utf8",
	);
}
