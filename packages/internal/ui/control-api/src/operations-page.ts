import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";

import { serviceClient, servicePanel } from "./stack-panel.js";

const style = `
:root{--ink:#101010;--paper:#fff;--cream:#f2f1ec;--mute:#4a4a46;--spark:#c5301c;--go:#14672c;color-scheme:light}
@media(prefers-color-scheme:dark){:root{--ink:#f2f1ec;--paper:#0a0a0a;--cream:#1c1c1a;--mute:#c4c3bc;--spark:#ff7a63;--go:#57c777;color-scheme:dark}}
*{box-sizing:border-box}
body{background:var(--paper);color:var(--ink);font:1rem/1.5 system-ui,sans-serif;margin:0}
main{max-width:77rem;margin:auto;padding:1.5rem 2rem 4rem;overflow-wrap:anywhere}
header,nav,.row,.line{display:flex;align-items:center;flex-wrap:wrap;gap:.75rem}
header,.line{justify-content:space-between}
header{border-bottom:2px solid;padding-bottom:.9rem}
header b{font-size:1.5rem;letter-spacing:-.04em}
header span,small,time,dt,.overview section>p,#scope{color:var(--mute)}
h1,h2,h3{line-height:1.15;letter-spacing:-.03em;margin:0}
h1{font-size:clamp(2rem,5vw,3.25rem)}
h2{font-size:1.45rem}
h3{font-size:1.12rem}
a{font-weight:600;color:inherit;text-underline-offset:.22em}
a:hover{text-decoration-thickness:2px}
.good{color:var(--go)}
.warn,#message[data-alert],.overview section>p.warn{color:var(--spark)}
#message,small,time{font-size:.9rem}
#message{margin:0;font-weight:600}
#phase{font-weight:600;border-left:3px solid;padding-left:.75rem}
#plan{margin-top:1rem}
#price{background:var(--cream);padding:.75rem 1rem}
#scope{margin:1rem 0 .3rem}
#health{font-size:1.2rem}
#facts{grid-template-columns:repeat(4,minmax(0,1fr));grid-template-rows:auto auto;grid-auto-flow:column;gap:.2rem 1rem;background:var(--cream);padding:1rem 1.2rem}
#facts:empty{display:none}
#next{flex:1 1 20rem;margin:0}
#services .row { margin-top:1rem }
#services details { padding-top:0;border:0;margin:.4rem 0 1rem }
#services dt {color:var(--mute)}
#context,#services,.grid,details{margin-top:1.6rem;border-top:2px solid;padding-top:1.3rem}
.grid,.overview{display:grid;gap:2.1rem;grid-template-columns:1fr 1fr}
.overview{grid-template-columns:repeat(3,minmax(0,1fr));margin-top:1.5rem}
.overview section>p{margin:.35rem 0 .8rem}
.overview ol,.overview ul{list-style:none;padding:0;margin:0}
.overview li{border-top:1px solid color-mix(in srgb,var(--ink) 24%,transparent);padding:.6rem 0}
.overview li p{margin:.15rem 0;font-size:.9rem}
.overview .line{gap:.35rem}
time{font-variant-numeric:tabular-nums}
section,details,.row>*{min-width:0}
summary{cursor:pointer;font-weight:700}
dl{display:grid;grid-template-columns:minmax(5rem,auto) minmax(0,1fr);gap:.7rem}
dd{margin:0;font-weight:600}
@media(max-width:58rem){.overview{grid-template-columns:1fr 1fr}.overview section:last-child{grid-column:1/-1}#facts{grid-template-columns:1fr 1fr;grid-template-rows:repeat(4,auto)}#facts dt:nth-child(4n+3){margin-top:.65rem}}
@media(max-width:44rem){.grid,.overview{grid-template-columns:1fr;gap:1.4rem}main{padding:1rem}#facts{padding:.85rem}#facts dd{font-size:.94rem}.grid section+section{border-top:1px solid;padding-top:1.4rem}}
button,input,select,textarea{border:1.5px solid var(--ink);border-radius:.25rem;background:var(--paper);color:var(--ink);font:inherit;min-height:2.7rem;padding:.48rem .7rem;max-width:100%}
button{cursor:pointer;font-weight:600}
button.primary{background:var(--ink);color:var(--paper)}
button.danger{color:var(--spark);border-color:var(--spark)}
button:disabled{opacity:.48;cursor:default}
:focus-visible{outline:3px solid var(--spark);outline-offset:3px}
button:enabled:hover{text-decoration:underline}
input,select,textarea{display:block;width:100%;margin-top:.25rem}
label{display:block;font-weight:600;margin:1rem 0}
.row+.row{margin-top:.8rem}.row label{flex:1 1 10rem;margin:0}
pre{padding:1rem;background:var(--cream);white-space:pre-wrap;overflow-wrap:anywhere}
code{overflow-wrap:anywhere}
[hidden]{display:none!important}
`;

const content = `
<main>
<header><b>HoBo <span>/ Operations</span></b><nav><button id="status">Refresh status</button><button id="diagnose">Diagnose</button></nav></header>
<div class="line"><p id="scope"></p><p id="message" role="status" aria-live="polite">Checking access…</p></div>
<div class="line"><h1 id="application">Deployment controls</h1><strong id="health"></strong></div>
<dl id="facts"></dl>
<div class="row"><p id="next"></p><button id="restore" hidden>Plan restore</button><a href="#plan">Plan a change</a></div>
<div id="context" hidden></div>
${servicePanel}
<div class="grid">
<section>
<h2>Plan a change</h2>
<form id="plan">
<div class="row"><label>Action<select id="action">
<option value="retry">Retry deployment</option><option value="promote">Promote revision</option><option value="restore">Restore backup</option><option value="cleanup">Remove revision</option><option value="renew-certificate">Renew certificate</option><option value="expand-volume">Replace full volume</option><option value="refresh-binding">Refresh binding</option>
</select></label>
<label>Target<input id="target" required maxlength="128" autocomplete="off"></label></div>
<div class="row"><label>Spending limit<input required id="budget" inputmode="decimal" pattern="[0-9]+([.][0-9]{1,6})?" maxlength="17" value="0"></label>
<label>Valid for<select id="ttl"><option value="60">1 minute</option><option value="120">2 minutes</option><option value="240">4 minutes</option></select></label></div>
<p><small>The limit applies to this change in the deployment’s billing currency. Zero allows free operations only. Review the maximum cost before owner approval.</small></p>
<button class="primary">Review change</button></form>
</section>
<section>
<h2>Review and decision</h2>
<p id="hint">Create a plan or paste a proposal from a collaborator. Check the deployment, cost and recovery options before approving.</p>
<p id="phase" hidden></p><dl id="review"></dl>
<p id="price">No quote yet. Review a change to check its maximum cost.</p>
<div class="row"><button class="primary" disabled id="approve">Approve</button><button disabled id="execute">Run change</button><button class="danger" disabled id="cancel">Cancel approval</button></div>
<label>Operation ID<input id="id" autocomplete="off" maxlength="64"></label>
<button id="inspect">Check progress</button>
<label>Approval to share or review<textarea rows="3" id="approval" spellcheck="false" autocomplete="off"></textarea></label>
<button id="load">Review pasted proposal</button>
<pre id="audit" hidden></pre>
</section>
</div>
<details>
<summary>Share access</summary>
<form id="sharing">
<div class="row"><label>Identity type<select id="kind"><option>user</option><option>agent</option><option>service</option></select></label>
<label>Identity<input id="recipient" maxlength="128" required></label>
<label>Role<select id="role"><option>viewer</option><option>operator</option><option>automation</option></select></label></div>
<label>Allowed actions<select id="actions" multiple size="4" required><option selected>read</option><option>deploy</option><option>configure</option><option>restore</option></select></label>
<small>Hold Ctrl or Command to select several actions. Users can be viewers or operators. Agents and services use automation with read or deploy.</small>
<div class="row"><label>Purpose<input id="purpose" required maxlength="180"></label><label>Expires at (local time)<input type="datetime-local" id="expiry" required></label></div>
<p id="summary"></p><div class="row"><button>Preview invitation</button><button type="button" disabled id="invite">Create invitation</button></div>
</form>
<label>Invitation ID<input id="grant" maxlength="64" autocomplete="off"></label>
<div class="row"><button id="accept">Accept</button><button class="danger" id="revoke">Revoke</button><button id="grants">View access history</button></div>
<pre id="history" hidden></pre>
</details></main>
`;

const client = `
"use strict";
const get = id => document.getElementById(id)
const value = id => get(id).value
const text = (id,s) => { get(id).textContent=s }
const click = (id,fn) => { get(id).onclick=fn }
const local = ms => new Date(ms).toLocaleString()
const labels={"health-failed":"Health check failed","certificate-expired":"Certificate expired","volume-full":"Storage full","credential-stale":"Credential needs renewal",healthy:"Healthy",unknown:"Needs investigation"}
const money = micros => {
 if(!Number.isSafeInteger(micros)||micros<0)throw Error("Invalid amount")
 const digits=String(micros).padStart(7,"0")
 return digits.slice(0,-6)+"."+digits.slice(-6)
}
const path = s => [s.tenant,s.project,s.environment,s.resource].join(" / ")
let fact, deployment, approval, invitation, busy=false
const message = (s,warn=false) => {
 get("message").toggleAttribute("data-alert",warn)
 text("message",s)
}
function show(id,entries) {
 const panel=get(id)
 panel.replaceChildren()
 for(const [key,value] of entries) {
  const name=document.createElement("dt"), description=document.createElement("dd")
  name.textContent=key
  description.textContent=value
  panel.append(name,description)
 }
}
const phases={
 proposed:"Awaiting approval. No change has run.",
 approved:"Approved. Run the change or cancel approval.",
 started:"Execution started. Check progress for a verified result.",
 cancelled:"Approval cancelled.",
 failed:"Verification failed. Check the latest evidence before trying again.",
 recovered:"Recovery verified. Refresh status for current health."
}
const alerts={
 stale:"The plan or observation changed or expired. Diagnose again and request a new plan.",
 resource_access:"You do not have access to this action. Ask the owner to check your invitation.",
 unsupported:"This deployment does not support that action.",
 budget:"The maximum cost exceeds the budget.",
 invalid:"Check the fields and try again.",
 refresh_before_retry:"The result is uncertain. Check progress before trying again."
}
async function send(body,done) {
 if(busy)return
 busy=true
 const focused=document.activeElement
 const reading=body.intent==="diagnose"||body.intent==="status"
 message(reading?"Refreshing deployment…":body.intent==="execute"?"Running change. Awaiting verification…":"Checking request…")
 if(body.intent==="execute")text("phase","Running change. Waiting for a verified result.")
 if(body.intent==="approve")text("phase","Checking permission and the approved spending limit…")
 const controls=document.querySelectorAll("button,input,select,textarea,summary")
 for(const control of controls)control.inert=true
 try {
 const reply=await fetch("/v1/operations",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json","accept":reading?"text/html":"application/json"},body:JSON.stringify(body)})
 if(!reply.ok){
  if(reply.status===403){clearObservation();reset();forget()}
  else if(body.intent==="execute"||body.intent==="approve")reset()
  const error=await reply.json()
  message(alerts[error.reason]||"Request refused.",true)
  return
 }
 if(reading){
  if(!reply.headers.get("content-type")?.startsWith("text/html"))throw Error()
  const page=new DOMParser().parseFromString(await reply.text(),"text/html")
  const section=page.querySelector("section[data-observation]")
  const result=JSON.parse(section.dataset.observation)
  done(result)
  if(fact&&reply.headers.get("x-hobo-application-stack")==="available"){
   serviceSource={resource:result.scope.resource,revision:fact.revision}
   get("services").hidden=false
  }
  get("context").replaceChildren(...section.childNodes)
  get("context").hidden=false
  message("Result · "+result.status,result.status==="escalate")
  return
 }
 const r=await reply.json()
 if(["started","failed","recovered"].includes(r.status)){
  clearObservation()
  text("next",phases[r.status])
 }
 message("Result · "+r.status,r.status==="failed")
 done(r)
 } catch {
  if(reading)clearObservation()
  if(body.intent==="execute"||body.intent==="approve")reset()
  message(alerts.refresh_before_retry,true)
 }
 finally {
  for(const control of controls)control.inert=false
  busy=false
  if(focused.isConnected&&!focused.disabled)focused.focus({preventScroll:true})
  else if(!get("phase").hidden)get("phase").focus({preventScroll:true})
 }
}
function reset(){
 approval=undefined
 get("approve").disabled=get("execute").disabled=get("cancel").disabled=true
 get("hint").hidden=false
 get("phase").hidden=true
 text("phase","")
 get("audit").hidden=true
 show("review",[])
 text("price","No quote yet. Review a change to check its maximum cost.")
}
function review(r){
 reset()
 const p=r.approval.plan,q=p.request,b=p.before
 if(deployment && deployment!==path(p.scope))clearObservation()
 const items=[
 ["Deployment",path(p.scope)],["Action",q.action],["Target",q.target],
 ["Executor",p.executor.kind+" / "+p.executor.id],["Budget",money(q.budgetMicros)],
 ["Valid until",local(q.expiresAtMs)],["Revision",b.revision],
 ["Evidence",b.evidenceRef+" · "+local(b.observedAtMs)],["Condition",labels[b.condition]],
 ["Effect",r.effect||q.action+" "+q.target],
 ["Rollback",q.action==="cleanup"?"Destructive. Requires a verified backup.":r.rollback||"Restore "+b.rollbackRef],
 ["Rollback reference",b.rollbackRef],["Approval digest",r.approval.approvalDigest]
 ]
 text("price",r.maximumCostMicros===undefined?"No current quote. The spending limit still applies.":"Maximum cost · "+money(r.maximumCostMicros)+" of "+money(q.budgetMicros)+" allowed")
 if(r.evidenceRef)items.push(["Latest evidence",r.evidenceRef])
 show("review",items)
 get("hint").hidden=true
 get("phase").hidden=false
 get("phase").tabIndex=-1
 text("phase",phases[r.status]||"Check progress for a verified result.")
 get("phase").className=r.status==="recovered"?"good":r.status==="failed"?"warn":""
 get("id").value=p.operationId
 get("approval").value=JSON.stringify(r.approval)
 approval=r.approval
 get("approve").disabled=r.status!=="proposed"
 get("execute").disabled=get("cancel").disabled=r.status!=="approved"
 get("execute").textContent=q.action==="cleanup"?"Remove revision":"Run change"
 get("execute").classList.toggle("danger",q.action==="cleanup")
 if(r.audit){get("audit").hidden=false;text("audit",JSON.stringify(r.audit,null,2))}
}
function suggest(){
 if(!fact)return
 get("target").value=value("action")==="promote"?"":value("action")==="restore"?fact.rollbackRef:fact.revision
}
${serviceClient}
function clearObservation(){
 clearServices()
 fact=deployment=undefined
 text("application","Deployment controls")
 for(const id of ["context","health","next","scope","history","audit","facts"])text(id,"")
 for(const id of ["context","history","audit","restore"])get(id).hidden=true
 for(const id of ["id","approval","target","grant"])get(id).value=""
}
function onObservation(r){
 fact=r.fact
 deployment=path(r.scope)
 text("scope",r.scope.tenant+" / "+r.scope.environment+" / "+r.scope.resource)
 text("application",r.scope.project)
 text("health",labels[fact.condition])
 const stale=r.status==="observed"&&(fact.observedAtMs>Date.now()||Date.now()-fact.observedAtMs>=300000)
 get("health").className=fact.condition==="healthy"&&!stale?"good":"warn"
 if(stale)text("health","Observation out of date")
 show("facts",[["Revision",fact.revision],["Last observed",local(fact.observedAtMs)],["Evidence",fact.evidenceRef],["Restore point",fact.rollbackRef]])
 text("next",r.remedy?.next||"Diagnose this deployment for recovery guidance.")
 if(!stale){
  get("restore").hidden=!fact.rollbackRef
  get("action").value=r.remedy?.action||"retry"
  suggest()
 }else fact=undefined
}
function observe(intent){
 const previous=approval?.plan
 reset()
 forget()
 clearObservation()
 send({intent},r=>{
  onObservation(r)
  if(previous&&deployment===path(previous.scope))get("id").value=previous.operationId
 })
}
click("restore",()=>{
 reset()
 get("action").value="restore"
 suggest()
 get("target").focus()
})
click("status",()=>observe("status"))
click("diagnose",()=>observe("diagnose"))
get("action").onchange=suggest
get("plan").oninput=reset
get("plan").onsubmit=event=>{
 event.preventDefault()
 reset()
 const [units,fraction=""]=value("budget").split(".")
 const budgetMicros=Number(units+fraction.padEnd(6,"0"))
 if(!Number.isSafeInteger(budgetMicros)){message("Enter a smaller spending limit.",true);return}
 send({intent:"propose",request:{action:value("action"),target:value("target"),budgetMicros,expiresAtMs:Date.now()+Number(value("ttl"))*1000}},review)
}
get("id").oninput=get("approval").oninput=reset
click("load",()=>{
 try {review({status:"proposed",approval:JSON.parse(value("approval"))});message("Check the deployment and terms before approving.")}
 catch {reset();message(alerts.invalid,true)}
})
click("approve",()=>{if(approval)send({intent:"approve",approval},review)})
for(const intent of ["inspect","execute","cancel"])click(intent,()=>send({intent,operationId:value("id")},review))
function forget(){
 invitation=undefined
 get("invite").disabled=true
 text("summary","")
}
get("sharing").oninput=get("grant").oninput=forget
get("sharing").onsubmit=e=>{
 e.preventDefault()
 forget()
 const next={recipient:{kind:value("kind"),id:value("recipient")},role:value("role"),actions:Array.from(get("actions").selectedOptions,o=>o.value),purpose:value("purpose"),expiresAtMs:Date.parse(value("expiry"))}
 send({intent:"preview",invitation:next},r=>{
 invitation=next
 get("grant").value=r.grantId
 text("summary",r.summary)
 get("invite").disabled=false
 })
}
click("invite",()=>send({intent:"invite",invitation,grantId:value("grant")},()=>{forget();message("Invitation created. Share its ID with the named recipient.")}))
for(const intent of ["accept","revoke"])click(intent,()=>send({intent,grantId:value("grant")},forget))
click("grants",()=>send({intent:"audit"},r=>{get("history").hidden=false;text("history",JSON.stringify(r.grants,null,2))}))
observe("diagnose")
`;

export function operationPage(res: ServerResponse) {
	const nonce = randomBytes(24).toString("base64");
	res.writeHead(200, {
		"content-type": "text/html; charset=utf-8",
		"content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
	});
	res.end(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Deployment controls · HoBo</title><style nonce="${nonce}">${style}</style></head><body>${content}<script nonce="${nonce}">${client}</script></body></html>`,
	);
}
