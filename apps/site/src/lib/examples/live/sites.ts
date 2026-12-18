import { showClass } from "../booking.js";
import { campBinary } from "./build-worker.js";

function site(id: string, title: string, content: string, script: string) {
	if (!/^[a-z0-9-]{1,64}$/iu.test(id))
		throw new Error("Invalid deployment id.");
	return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="hobo-build" content="${id}"><meta name="referrer" content="no-referrer"><title>${title} · HoBo</title>
<style>*{box-sizing:border-box}body{font:1rem/1.5 system-ui;color:#192d28;margin:8vh auto;padding:1.1rem;max-width:46rem}
main{border:3px solid;border-radius:1.4rem;padding:clamp(1rem,4vw,2rem);box-shadow:5px 5px}
h1,h2,p{margin:0 0 .65rem;line-height:1.2}h2{font-size:1.2rem}section{padding-top:1rem;border-top:2px solid;margin-top:1rem}
button{background:#192d28;color:white;font:inherit;font-weight:bold;cursor:pointer;border:2px solid #192d28;border-radius:.6rem;padding:.6rem .8rem;margin:.4rem .2rem .15rem 0}
button+button{background:white;color:inherit}button:disabled{opacity:.5}button[aria-pressed=true]{background:#ffc363;color:inherit}
canvas{width:100%;image-rendering:pixelated;border:2px solid;border-radius:1rem}footer{margin-top:1rem;font-size:.9rem}</style>
<main><h1>${title}</h1>${content}<footer role="status"></footer></main><script type="module">
const note=document.querySelector("footer")
${script}
</script></html>`;
}
function validate(n: number, max: number) {
	if (!Number.isInteger(n) || n < 0 || n > max)
		throw new Error("Invalid starting state.");
	return n;
}
export function bookingWorker(id: string, seed: number[]) {
	const initial = {
		"/early": validate(seed[0] ?? 0, 8),
		"/late": validate(seed[1] ?? 0, 8),
	};
	const page = site(
		id,
		"Book a seat",
		"<p>These bookings are shared. Anyone with this demo link can book or reset seats.</p>" +
			["Matinee", "Evening"]
				.map(
					(name, i) =>
						`<section data-show="/${i ? "late" : "early"}"><h2>${name}</h2><p>Checking seats…</p><button disabled>Book a seat</button><button disabled>Reset</button></section>`,
				)
				.join(""),
		`for(const row of document.querySelectorAll("section")){
 const [reserve,clear]=row.querySelectorAll("button")
 async function change(action){
  reserve.disabled=clear.disabled=true
  try {
   const response=await fetch(row.dataset.show+"?action="+action,{method:"POST",headers:{"X-Booking":"1"}})
   if(!response.ok)throw Error()
   const {seats}=await response.json()
   row.querySelector("p").textContent=seats+" of 8 booked"
   reserve.disabled=seats===8;clear.disabled=!seats
  } catch {note.textContent="Couldn’t check the seats. Refresh before trying again."}
 }
 reserve.onclick=()=>change("reserve")
 clear.onclick=()=>change("clear")
 change("read")
 }`,
	);
	return (
		showClass +
		`
 const initial=${JSON.stringify(initial)}
 export default {fetch(request,env){
  if(new URL(request.url).pathname==="/")return new Response(${JSON.stringify(page)},{headers:{"Content-Type":"text/html;charset=utf-8","Cache-Control":"no-store"}})
  if(request.method!=="POST"||request.headers.get("X-Booking")!=="1")return new Response(null,{status:403})
  return booking(request,env)
 }}`
	);
}
export function campSite(id: string, cloud: boolean, seed: number[]) {
	const page = site(
		id,
		"Pack for camp",
		'<p>Pack all three items to light the tent.</p><canvas width="320" height="150" aria-label="Camp checklist"></canvas>' +
			["Tent", "Water", "Map"]
				.map((item) => "<button disabled>" + item + "</button>")
				.join(""),
		`const buttons=[...document.querySelectorAll("button")]
 const ctx=document.querySelector("canvas").getContext("2d")
 let mask=${validate(seed[0] ?? 0, 7)}
 const render=async mask=>{
 ${
		cloud
			? `const r=await fetch("/frame/"+mask)
 if(!r.ok)throw Error()
 return new Uint8ClampedArray(await r.arrayBuffer())`
			: `const bytes=Uint8Array.from(atob("${campBinary().toString("base64")}"),c=>c.charCodeAt(0))
 const {instance}=await WebAssembly.instantiate(bytes)
 const {render,memory}=instance.exports
 return new Uint8ClampedArray(memory.buffer,render(mask),320*150*4)`
 }
 }
 async function draw(next){
 buttons.forEach(b=>b.disabled=true)
 try{
 const pixels=await render(next)
 ctx.putImageData(new ImageData(pixels,320,150),0,0)
 mask=next
 buttons.forEach((b,i)=>b.setAttribute("aria-pressed",String(!!(mask&(1<<i)))))
 note.textContent="${cloud ? "Rendered on Cloudflare" : "Hosted on Netlify · Rendered on this device"} · C / WebAssembly"
 }catch{note.textContent="Couldn’t open the display. Please reload."}
 buttons.forEach(b=>b.disabled=false)
 }
 buttons.forEach((b,i)=>b.onclick=()=>draw(mask^(1<<i)))
 document.onkeydown=e=>{if(!e.repeat&&/^[123]$/.test(e.key))buttons[Number(e.key)-1].click()}
 draw(mask)`,
	);
	if (!cloud) return page;
	return `import binary from "./app.wasm"
 export default {fetch(request){
 const path=new URL(request.url).pathname
 if(path==="/")return new Response(${JSON.stringify(page)},{headers:{"Content-Type":"text/html;charset=utf-8"}})
 if(!/^\\/frame\\/[0-7]$/.test(path))return new Response(null,{status:404})
 const {memory,render}=new WebAssembly.Instance(binary).exports
 return new Response(new Uint8Array(memory.buffer,render(Number(path.at(-1))),320*150*4),{headers:{"Content-Type":"application/octet-stream"}})
 }}`;
}
