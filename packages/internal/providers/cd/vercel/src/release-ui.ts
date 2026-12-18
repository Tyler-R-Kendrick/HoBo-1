export const releaseCss = `
:root{--positive:#126040;--waiting:#744505}
@media(prefers-color-scheme:dark){:root{--positive:#82dcb4;--waiting:#ffd281}}
main,label,input{min-width:0;overflow-wrap:anywhere}input{width:100%}
nav{display:flex;gap:.65rem 1.4rem;flex-wrap:wrap;margin-bottom:1.6rem}
a{color:inherit;text-underline-offset:.25em;text-decoration-thickness:.09em}
nav a{padding:.5rem 0;font-weight:600;color:var(--quiet)}
nav a[aria-current]{color:var(--ink);text-decoration-color:var(--accent);text-decoration-thickness:3px}
a:hover{color:var(--accent)}
.monitor,.row{display:flex;justify-content:space-between;align-items:baseline;gap:.5rem 1.5rem;flex-wrap:wrap}
.monitor{padding:.8rem 0;color:var(--quiet)}.monitor [data-stale]{color:var(--accent);font-weight:700}
.row>*,.facts>*,.history>*{min-width:0}.row h2{margin-top:.8rem}
.facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,14rem),1fr));gap:1rem;margin:.9rem 0 0}
dt,.history time{color:var(--quiet);font-size:.9rem}dd{margin:0}.release-state{font-weight:700;color:var(--waiting)}
[data-state="Failed"],[data-state="Stale"]{color:var(--accent)}
[data-state="Healthy"],[data-state="Recovered"]{color:var(--positive)}
.summary{padding:.7rem 0 1.1rem;border-bottom:1px solid var(--line)}
.summary p,.stage p{margin:.5rem 0 0}
.history{padding:0;list-style:none;border-left:2px solid var(--ink)}
.history li{padding:.3rem 1rem 1rem}.history time{display:block}.history li:target{outline:2px solid var(--accent);outline-offset:2px}.history details{margin:.4rem 0}.history p{margin:.4rem 0}
.next{display:inline-block;margin:1.2rem 0;padding:.5rem 0}
`;

export const releaseScript = `
const statusLine=document.getElementById('monitor');
const stale=()=>{
 statusLine.textContent='Stale · Refresh to check for changes.';
 statusLine.dataset.stale='';
};
document.addEventListener('click',event=>{
 if(event.target.closest('a:not([href^="#"])') && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.button===0){
   statusLine.textContent='Loading…';
 }
});
window.addEventListener('pageshow',event=>{if(event.persisted)stale()});
if(statusLine.dataset.after && 'EventSource' in window){
 const stream=new EventSource('/v1/cd/stream?scope=releases&after='+statusLine.dataset.after);
 const stop=()=>{stream.close();stale()};
 stream.onopen=()=>{statusLine.textContent='Connected · Watching for changes.'};
 for(const event of ['error','end','gap'])stream.addEventListener(event,stop);
 for(const event of ['release.Recorded','release.EvidenceAttached','release.Withdrawn','release.PlanAccepted','release.OperationIntent','release.OperationAccepted','release.OperationUncertain','release.OperationCancelled','release.PlanProposed','release.PlanApproved','release.PlanRejected','release.StepObserved','release.ControlChanged','trail.Planned','trail.Validated','saga.StepEmitted','deployment.Converged','deployment.ReconcileBlocked','rollout.ShiftRequested','rollout.TrafficObserved','cd.YardAuthorityObserved','cd.YardTrafficRestored','env.PromoteRequested','env.PromoteRejected','env.PromoteSuperseded','env.Promoted','env.PromoteRolledBack']){
  stream.addEventListener(event,message=>{
   try{
    if(JSON.parse(message.data).data.releaseId===statusLine.dataset.release)stop();
   }catch{stop()}
  });
 }
 window.addEventListener('pagehide',()=>stream.close());
}else if(statusLine.dataset.after)stale();
`;
