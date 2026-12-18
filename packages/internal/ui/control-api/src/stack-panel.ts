export const servicePanel = `
<section id="services" aria-labelledby="services-heading" hidden>
<div class="line">
<h2 id="services-heading">Data and domain</h2>
<button id="service-review">Review services</button>
</div>
<p role="status" id="service-status">Review the private database, backups and domain for this revision.</p>
<div id="service-plan" hidden>
<div class="overview">
<section><h3>Private storage</h3><dl id="service-storage"></dl></section>
<section><h3>Recovery</h3><dl id="service-recovery"></dl></section>
<section><h3>Public route</h3><dl id="service-domain"></dl></section>
</div>
<details><summary>Deployment and plan identifiers</summary><dl id="service-ids"></dl></details>
<div class="row" id="service-actions">
<button id="service-apply">Set up services</button>
<button id="service-backup">Check scheduled backup</button>
<button id="service-drill">Test restore</button>
</div>
<div id="service-confirm" hidden>
<p id="service-question"></p>
<div class="row">
<button class="primary" id="service-submit" aria-describedby="service-question"></button>
<button id="service-cancel">Cancel</button>
</div>
</div>
</div>
</section>`;

export const serviceClient = `
let serviceReview, serviceAction, serviceSource
const duration = ms => {
 for (const [factor, unit] of [[86400000,"day"],[3600000,"hour"],[60000,"minute"],[1000,"second"]]){
  if(ms>=factor && ms%factor===0)return String(ms/factor)+" "+unit+(ms===factor?"":"s")
 }
 return ms+" ms"
}
function hideServiceConfirmation(){
 serviceAction=undefined
 get("service-confirm").hidden=true
 get("service-actions").hidden=false
 text("service-question","")
}
function clearServices(){
 hideServiceConfirmation()
 serviceReview=serviceSource=undefined
 get("services").hidden=true
 get("service-plan").hidden=true
 for(const id of ["service-recovery","service-domain","service-storage","service-ids"])show(id,[])
 text("service-status","Review the private database, backups and domain for this revision.")
}
function renderServices(r){
 const review=r.review, proof=r.recovery, receipt=r.receipt
 if(review.service!==serviceSource.resource || review.generation!==serviceSource.revision)throw Error()
 if(r.active && (!receipt || receipt.digest!==review.digest || receipt.certificate!=="valid"))throw Error()
 const healthy=proof?.rpoMet && proof?.rtoMet
 const goal=proof?(healthy?"Both goals met":"Check recovery goals"):"Awaiting restore test"
 const route=r.active?"Verified HTTPS · "+receipt.dnsRevision:review.hold?"On hold · "+review.hold:"Awaiting verification"
 show("service-storage",[["Revision",review.generation],["Service",review.service+" on port "+review.port],["Database",review.database],["Retained volumes",review.volumes.join(", ")]])
 show("service-recovery",[["Backup cycle",duration(review.backupIntervalMs)],["Keep",review.retain+" snapshots"],["Max data loss",duration(review.rpoMs)],["Restore within",duration(review.rtoMs)],["Tested point",proof?local(proof.point):"No proof"],["Last test",goal]])
 show("service-domain",[["Host",review.domain],["DNS target",review.target],["Cache time",duration(review.ttlSeconds*1000)],["Fallback",review.fallback],["Route",route]])
 show("service-ids",[["Deployment",review.deploymentId],["Plan",review.planHash],["Review digest",review.digest]])
 get("service-apply").hidden=!!review.hold||r.active
 get("service-backup").hidden=get("service-drill").hidden=!r.active&&!review.hold
 const result={"applied":"Services applied and HTTPS verified.","backed-up":"Backup schedule checked and restore tested.","drilled":"Restore tested in isolation."}
 const status=result[r.status]||(r.active?"Verified service route.":review.hold?"Setup on hold. Check the public route.":"Ready for review. No changes made.")
 text("service-status",status+(proof&&!healthy?" A recovery goal was missed.":""))
 get("service-plan").hidden=false
 serviceReview=review
}
const serviceActions={
 apply:["Confirm setup","Provision private storage, test recovery and change the public route for "],
 backup:["Confirm backup check","Run a due backup or test the latest snapshot for "],
 drill:["Confirm restore test","Restore the latest snapshot to a separate directory for "]
}
async function requestServices(intent){
 if(busy||!serviceSource)return
 const write=intent!=="status"
 if(write&&(!serviceReview||serviceAction!==intent))return
 const body=write?{intent,digest:serviceReview.digest,confirm:true}:{intent}
 busy=true
 hideServiceConfirmation()
 serviceReview=undefined
 get("service-plan").hidden=true
 const controls=document.querySelectorAll("button,input,select,textarea,summary")
 for(const control of controls)control.inert=true
 text("service-status",write?"Running the approved action. Waiting for verification…":"Checking services and access…")
 try {
  const reply=await fetch("/v1/operations/stack",{method:"POST",credentials:"same-origin",headers:{"content-type":"application/json"},body:JSON.stringify(body)})
  if([403,404,409].includes(reply.status)){
   clearObservation()
   reset()
   forget()
   message(reply.status===403?alerts.resource_access:"Service access or the plan changed. Refresh status before trying again.",true)
   return
  }
  if(!reply.ok)throw Error()
  renderServices(await reply.json())
  if(write)reset()
 }catch{
  if(write)reset()
  text("service-status","Could not verify the result. Review services again before retrying.")
 }finally{
  busy=false
  for(const control of controls)control.inert=false
  get(get("services").hidden?"status":"service-review").focus({preventScroll:true})
 }
}
click("service-review",()=>requestServices("status"))
for(const [intent,[label,question]] of Object.entries(serviceActions)){
 click("service-"+intent,()=>{
  if(!serviceReview||busy)return
  serviceAction=intent
  get("service-actions").hidden=true
  get("service-confirm").hidden=false
  text("service-question",question+serviceReview.domain+" on "+deployment+" at revision "+serviceReview.generation+"? Review digest "+serviceReview.digest)
  text("service-submit",label)
  get("service-cancel").focus()
 })
}
click("service-cancel",()=>{
 const intent=serviceAction
 hideServiceConfirmation()
 get("service-"+intent).focus()
})
click("service-submit",()=>requestServices(serviceAction))
`;
