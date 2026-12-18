import { packingForm } from "../browser/packing.js";
export function todoPage(
	id: string,
	snapshot?: string,
	packing = "",
	agent = false,
) {
	if (
		snapshot !== undefined &&
		(snapshot.length > 265000 ||
			!/^[a-zA-Z0-9_-]{16}\.[a-zA-Z0-9_-]{24,}$/.test(snapshot))
	)
		throw new Error("Invalid encrypted snapshot.");
	if (!/^[a-z0-9-]{1,64}$/iu.test(id)) throw new Error("Invalid deployment id");
	return `<!DOCTYPE html><html lang="en">
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="hobo-build" content="${id}">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' ${packing ? "'wasm-unsafe-eval' https://cdn.jsdelivr.net; worker-src blob:; connect-src https://cdn.jsdelivr.net https://huggingface.co https://*.huggingface.co https://*.hf.co" : ""}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${agent ? "My packing list" : "My to-do list"} · HoBo</title>
<style>
*{box-sizing:border-box}body{margin:8vh auto;max-width:34rem;padding:1.5rem;font:1rem/1.5 system-ui;color:#141414}
main{padding:1.5rem;border:3px solid;border-radius:1.4rem;box-shadow:5px 5px}
form,label{display:flex;gap:.6rem;align-items:center;overflow-wrap:anywhere;margin:1rem 0}
input,button{font:inherit;border:2px solid;border-radius:.5rem;padding:.6rem}
input[type=text]{min-width:0;flex:1}button{background:#111;color:white;cursor:pointer}
input:checked+span{text-decoration:line-through}h1{margin:0}p{color:#555}
summary{cursor:pointer;font-weight:bold}details label{display:grid}details input{width:100%}details [data-note]{font-size:.9rem} @media(max-width:400px){body{padding:1rem}main{padding:.95rem}}
</style>
<main><h1>${agent ? "My packing list" : "My to-do list"}</h1><form><input id="task" aria-label="New task" type="text" required maxlength="160" placeholder="New task"><button>Add task</button></form>
<p role="status" id="notice"></p><div id="tasks" aria-live="polite"></div>
${packing ? "<details" + (agent ? " open" : "") + "><summary>Suggest a packing item</summary><section data-assistant>" + packingForm + "</section></details>" : ""}</main>
<p>Hosted with HoBo. Tasks are saved in this browser at this address.</p>
<script>
const task = document.querySelector('#task'), tasks = document.querySelector('#tasks');
const list = JSON.parse(localStorage.getItem('tasks') || '[]');
function save(){localStorage.setItem('tasks',JSON.stringify(list))}
function add(item){
 const row = document.createElement('label'),box = document.createElement('input'),title = document.createElement('span');
 box.type='checkbox';box.checked=item.done;title.textContent=item.text;
 box.onchange=()=>{item.done=box.checked;save()};
 row.append(box,title);tasks.append(row)
}
const notice=document.querySelector('#notice')
const packed='${snapshot ?? ""}'
const key=new URLSearchParams(location.hash.slice(1)).get('key')
if(key)history.replaceState(null,'',location.pathname)
function bytes(text){return Uint8Array.from(atob(text.replaceAll('-','+').replaceAll('_','/')),x=>x.charCodeAt(0))}
async function restore(){
 if(!key||!packed)return
 if(localStorage.getItem('tasks')){notice.textContent="Kept your existing list on this device.";return}
 const [iv,body]=packed.split('.')
 const secret=await crypto.subtle.importKey('raw',bytes(key),'AES-GCM',false,['decrypt'])
 const plain=await crypto.subtle.decrypt({name:'AES-GCM',iv:bytes(iv)},secret,bytes(body))
 const rows=JSON.parse(new TextDecoder().decode(plain))
 if(!Array.isArray(rows)||rows.length>200||rows.some(t=>typeof t.text!=='string'||typeof t.completed!=='boolean'||t.text.length>160))throw Error()
 if(localStorage.getItem('tasks'))return
 list.push(...rows.map(t=>({text:t.text,done:t.completed})))
 save()
 notice.textContent='Restored '+rows.length+' saved '+(rows.length===1?'task':'tasks')+'.'
}
task.disabled=true
restore().catch(()=>notice.textContent='Could not restore. Check your private list link.').finally(()=>{list.forEach(add);task.disabled=false})
document.querySelector('form').onsubmit=e=>{
 e.preventDefault();const text=task.value.trim();if(!text)return;
 const item={text,done:false};list.push(item);save();add(item);task.value='';task.focus()
}
${packing}
</script></html>`;
}
