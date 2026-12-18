import { createHash } from "node:crypto";
import type { ServerResponse } from "node:http";
import { dashboardCss } from "./topology-page.js";

const styles =
	dashboardCss +
	`
body{overflow-wrap:anywhere}main{max-width:56rem}
section{margin:1.15rem 0}
select{font:inherit;min-height:2.75rem;border:2px solid var(--ink);color:var(--ink);background:var(--paper);border-radius:5px;padding:.4rem;width:100%;min-width:0}
form[hidden],[hidden]{display:none}
#prompt{margin:0;padding:1.2rem 0}
.facts{display:block;overflow-wrap:anywhere}
.facts div{display:grid;grid-template-columns:minmax(7rem,23%) minmax(0,1fr);gap:.8rem;padding:.65rem 0;border-bottom:1px solid var(--line)}
.facts div:last-child{border:0}
dt{font-weight:bold}
#status{border-inline-start:4px solid var(--accent);padding:.5rem 1rem}
#status:focus{outline:3px solid var(--accent);outline-offset:4px}
#receipt p{font-family:ui-monospace,monospace;font-size:.95rem}
button:disabled{cursor:wait}
@media(max-width:34rem){.facts div{display:block}form>button{width:100%}}
`;

const script = `
const find=id=>document.getElementById(id);
const node=(tag,text)=>{const n=document.createElement(tag);n.textContent=text;return n};
const menu=find('actions'),panel=find('selection'),form=find('confirm'),reason=find('reason'),prompt=find('prompt'),submit=find('apply'),receipt=find('receipt'),statusLine=find('status'),refresh=find('refresh');
const title=verb=>verb[0].toUpperCase()+verb.slice(1).replaceAll('-',' ');
const headers={'x-requested-with':'HoBo-CD'};
const digest=value=>/^sha256:[0-9a-f]{64}$/.test(value);
let choices=[],selected,busy=false,epoch=0;
const options={credentials:'same-origin',cache:'no-store',redirect:'error'};
const announce=(message,focus=true)=>{
 statusLine.textContent=message;
 if(focus) statusLine.focus();
};
async function load(){
 const response=await fetch('/v1/cd/dashboard/review/choices',{...options,headers,signal:AbortSignal.timeout(10000)});
 if(!response.ok)throw new Error();
 return response.json();
}
function clear(){
 selected=undefined;reason.value='';form.hidden=true;panel.hidden=true;panel.replaceChildren();
}
function rows(item){
 const {request:r,selection:s}=item;
 return [
 ['Application',r.app],['Version',s.version],['Subject',r.subjectId],
 ...('expectedVersion' in r?[['Generation',String(r.expectedVersion)]]:[]),
 ...Object.entries(r.params).map(([key,value])=>[title(key.replace(/([A-Z])/g,' $1').toLowerCase()),value]),
 ['Members',s.members.map(m=>m.key+' · '+m.revision).join(' / ')],
 ['Targets',s.targets.map(t=>t.member+' → '+t.destination+' · '+t.targetId).join(' / ')||'No destination selected'],
 ['Exposure',s.targets.map(t=>t.destination+' · '+(t.unit==='unknown'?'unknown':t.percent+'% of '+t.unit)).join(' / ')||'None'],
 ['Cost limit',s.costMinor+' minor units ('+s.currency+')'],
 ['Evidence',s.evidenceRefs.join(' / ')||'No verified evidence'],
 ['Recovery',s.targets.map(t=>t.destination+' · '+t.recovery).join(' / ')||'None']
 ];
}
function choose(){
 clear();
 const item=choices[Number(menu.value)];
 if(!menu.value||!item||busy)return;
 selected=item;
 const {verb,app}=item.request;
 const facts=node('dl','');
 facts.className='facts';
 for(const [name,value] of rows(item)){
  const row=node('div','');
  row.append(node('dt',name),node('dd',value));facts.append(row);
 }
 panel.append(node('h2',title(verb)+' · '+app),facts);panel.hidden=false;
 reason.required=verb!=='inspect-source';
 find('why').hidden=!reason.required;
 submit.textContent='Confirm '+title(verb).toLowerCase()+' · '+item.selection.version;
 form.hidden=false;
 announce('Review this selection before confirming.',false);
}
function reset(){
 epoch++;clear();receipt.replaceChildren();prompt.hidden=true;menu.replaceChildren();
}
function populate(data){
 choices=data.choices;
 menu.replaceChildren(node('option','Select an action'));
 menu.firstChild.value='';
 choices.forEach((item,i)=>{
  const option=node('option',title(item.request.verb)+' · '+item.request.app+' · '+item.selection.version+' · '+(i+1));
  option.value=String(i);menu.append(option);
 });
 prompt.hidden=!choices.length;
}
async function observe(operation,capture){
 const {app,operationId}=operation;
 if(!digest(operationId))return;
 const line=node('p',operationId+' · Checking status…');receipt.append(line);
 for(let attempt=0;attempt<30 && epoch===capture;attempt++){
  try{
   const response=await fetch('/v1/cd/operations/'+operationId,{...options,headers,signal:AbortSignal.timeout(8000)});
   if(epoch!==capture)return;
   if(response.status===401||response.status===403){reset();announce('Your session has ended. Sign in again.');return;}
   if(response.ok){
    const {ok,value:v}=await response.json();
    if(epoch!==capture)return;
    if(ok!==true||v.app!==app||v.operationId!==operationId||!['running','accepted','uncertain','cancelled'].includes(v.state))throw new Error();
    const observed=v.observed&&v.observed.targetId===v.targetId&&v.observed.observedAt>=Date.parse(v.at);
    const health=observed&&['healthy','unhealthy'].includes(v.health)?v.health:'unknown';
    line.textContent=operationId+' · '+v.state+' · Health '+health;
    if(v.state==='uncertain'){line.textContent+=' · Reconcile provider evidence before another write.';return;}
    if(v.state==='cancelled'||(v.state==='accepted'&&health!=='unknown'))return;
   }
  }catch{}
  await new Promise(resolve=>setTimeout(resolve,Math.min(10000,1000*(attempt+1))));
 }
 if(epoch===capture)line.textContent=operationId+' · Observation pending. Refresh to resume checking.';
}
async function start(focus){
 if(busy)return;
 busy=true;reset();refresh.disabled=true;
 try{
  const data=await load();populate(data);
  announce(choices.length?'Choose an action to review.':'No actions available for this session.',focus);
  for(const operation of data.operations)void observe(operation,epoch);
 }catch{announce('Review unavailable. Check your session and refresh.');}
 finally{busy=false;refresh.disabled=false;}
}
function changed(item,data){
 populate(data);
 const current=choices.find(c=>c.request.verb===item.request.verb&&c.request.app===item.request.app&&c.request.subjectId===item.request.subjectId);
 const previous=new Map(rows(item));
 const fields=current?rows(current).filter(([key,value])=>previous.get(key)!==value).map(([key])=>key):['Available action'];
 announce('Confirmation discarded. Changed fields · '+(fields.join(', ')||'Server state or review authority')+'. Review the current selection.');
}
form.addEventListener('submit',async event=>{
 event.preventDefault();
 if(busy||!selected)return;
 const item=selected;
 const command={...item.request};
 if(command.verb!=='inspect-source'){
  if(!reason.value.trim()){reason.focus();return;}
  command.reason=reason.value.trim();
 }
 busy=true;submit.disabled=true;refresh.disabled=true;menu.disabled=true;
 reset();announce('Checking the current selection…');
 let sent=false;
 try{
  const data=await load();
  if(!data.choices.some(c=>JSON.stringify(c)===JSON.stringify(item))){changed(item,data);return;}
  sent=true;
  const response=await fetch('/v1/cd/actions/'+command.verb,{...options,method:'POST',headers:{'content-type':'application/json','x-csrf-token':data.csrf},body:JSON.stringify(command),signal:AbortSignal.timeout(20000)});
  const result=await response.json();
  const id=digest(result.operationId)?result.operationId:'';
  const code=/^[A-Z_]{3,64}$/.test(result.reason)?result.reason:'UNAVAILABLE';
  if(result.app&&(result.app!==command.app||result.subjectId!==command.subjectId))throw new Error();
  if(code==='UNKNOWN_OUTCOME'||result.decision==='uncertain'){
   announce('UNKNOWN_OUTCOME · Hold writes. Reconcile the provider record. '+id);
   if(id)void observe({app:command.app,operationId:id},epoch);
  }else if(response.status===409)changed(item,await load());
  else if(response.status===202&&result.decision==='accepted'&&code==='ACCEPTED'&&id){
   announce('ACCEPTED · '+title(command.verb)+' · '+item.selection.version+' · '+id+'. Awaiting observation.');
   void observe({app:command.app,operationId:id},epoch);
  }else if(response.ok&&result.decision==='inspected'&&code==='INSPECTED'){
   announce('INSPECTED · '+item.selection.version+' · '+result.evidenceRefs.filter(digest).join(' / '));
  }else if(response.ok||response.status>=500)throw new Error();
  else announce('Action declined · '+code+'. Refresh to review current permissions and state.');
 }catch{announce(sent?'Outcome unknown. Reconcile the operation before another write.':'Confirmation cleared. Refresh to check the operator session.');}
 finally{busy=false;submit.disabled=false;refresh.disabled=false;menu.disabled=false;}
});
menu.addEventListener('change',choose);
refresh.addEventListener('click',()=>start(true));
window.addEventListener('pagehide',()=>{reset();choices=[]});
window.addEventListener('pageshow',event=>{if(event.persisted)start(true)});
void start(false);
`;
const hash = (text: string) =>
	createHash("sha256").update(text).digest("base64");
export function reviewPage(res: ServerResponse, head: boolean) {
	res.writeHead(200, {
		"content-type": "text/html; charset=utf-8",
		"cache-control": "private, no-store",
		"content-security-policy": `default-src 'none'; style-src 'sha256-${hash(styles)}'; script-src 'sha256-${hash(script)}'; connect-src 'self'; form-action 'none'; frame-ancestors 'none'; base-uri 'none'`,
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
	});
	res.end(
		head
			? undefined
			: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Review actions · HoBo CD</title><style>${styles}</style></head>
<body><main><header class="masthead"><nav aria-label="HoBo CD"><a href="/v1/cd/dashboard">Topology</a><a href="/v1/cd/dashboard?view=releases">Releases</a><a href="/v1/cd/dashboard/review" aria-current="page">Review actions</a></nav>
<h1>Review actions</h1></header>
<p id="status" role="status" aria-live="polite" tabindex="-1">Checking permissions…</p><button id="refresh" type="button">Refresh</button>
<div id="prompt" hidden><label>Available actions<select id="actions"></select></label></div>
<section class="stage stages" hidden id="selection" aria-label="Selected release"></section>
<form id="confirm" hidden autocomplete="off"><label id="why">Reason<input id="reason" maxlength="256" pattern="[A-Za-z0-9][A-Za-z0-9 .,_\\-]{0,255}" title="Begin with a letter or number. Use plain text without credentials." autocomplete="off"></label><button id="apply" type="submit">Confirm action</button></form>
<section id="receipt" role="status" aria-live="polite" aria-label="Operation observations"></section>
</main><script>${script}</script></body></html>`,
	);
}
