import { OWNER_READ_ATTEMPTS } from "./owner-device-failure.js";
import { deviceFrame } from "./owner-device-frame.js";
export function ownerDeviceView(nonce: string, expiresAt: number) {
	return (
		deviceFrame(
			nonce,
			"Pair this browser",
			`<p id="scope"></p>
<p id="message" role="status">Enter the 10-character code from your HoBo conversation. Keep this tab open while you sign in.</p>
<form autocomplete="off"><div id="fields"><label>Pairing code<input required autofocus name="pin" maxlength="12" spellcheck="false" autocapitalize="characters" autocomplete="one-time-code" aria-describedby="remaining error"></label><time id="remaining"></time></div><p role="alert" id="error"></p><div class="hobo-actions"><button>Pair browser</button><button type="button" id="back" hidden>Back</button><button type="button" id="cancel">Cancel</button></div></form>`,
			"Only pair a request you started. Never enter a master password, recovery phrase or MFA code here.",
		) +
		`
<script nonce="${nonce}">
const $=id=>document.getElementById(id),form=document.querySelector('form'),submit=form.querySelector('button'),cancel=$('cancel'),back=$('back'),fields=$('fields');
const expiry=${expiresAt},card=document.querySelector('main'),note=document.querySelector('aside'),pin=fields.firstElementChild,remaining=$('remaining');
function countdown(){
 if(stopped||seq>0)return;
 const seconds=Math.ceil((expiry-Date.now())/1000);
 if(seconds<=0){if(!waiting)end('Code expired. Request a new pairing link in your conversation.');return}
 remaining.textContent='Code expires in '+Math.floor(seconds/60)+':'+String(seconds%60).padStart(2,'0');
 setTimeout(countdown,1000)
}
const fingerprint=location.pathname.slice(1),slot='hobo.owner.'+fingerprint;
let resuming=false,inMemory=null,resumeCount=0;
function remember(value){inMemory=value;try{if(value)sessionStorage.setItem(slot,value);else sessionStorage.removeItem(slot)}catch{}}
function saved(){if(inMemory)return inMemory;try{return sessionStorage.getItem(slot)}catch{return null}}

const bytes=s=>Uint8Array.from(atob(s),c=>c.charCodeAt(0)), enc=b=>btoa(String.fromCharCode(...new Uint8Array(b)));
let seq=0,key,pub,id,waiting=false,stopped=false,outgoing;
const iv=dir=>{const b=new Uint8Array(12);new DataView(b.buffer).setUint32(8,seq*2+dir);return {name:'AES-GCM',iv:b}};
async function start(){
 seq=0;
 const params={name:'ECDH',namedCurve:'P-256'},sub=crypto.subtle;
 const server=await sub.importKey('raw',bytes(fingerprint.replaceAll('-','+').replaceAll('_','/')),params,false,[]);
 const client=await sub.generateKey(params,false,['deriveKey']);
 key=await sub.deriveKey({name:'ECDH',public:server},client.privateKey,{name:'AES-GCM',length:256},false,['encrypt','decrypt']);
 pub=enc(await sub.exportKey('raw',client.publicKey));
}
function refusal(code){
 const reason={
 HOBO_CI_BITWARDEN_NEEDS_API_KEY:'Bitwarden enrollment did not receive a complete personal API key.',
 HOBO_CI_BITWARDEN_API_KEY_REJECTED:'Bitwarden rejected the key. Check that the account region matches.',
 HOBO_CI_BITWARDEN_API:'HoBo could not complete the request to Bitwarden.',
 HOBO_CI_BITWARDEN_ACCOUNT:'The Bitwarden account could not be used for this project.',
 HOBO_CI_BITWARDEN_ORGANIZATION:'HoBo could not select an eligible Bitwarden organization.',
 HOBO_CI_BITWARDEN_NOT_APPROVED:'The Bitwarden device request was not approved in time.',
 HOBO_OWNER_SELECTION_INVALID:'The saved selection could not be verified. The original file is unchanged.',
 HOBO_OWNER_PROVIDER_REJECTED:'The provider rejected the saved session. HoBo stopped without requesting another login.',
 HOBO_OWNER_PROVIDER_UNAVAILABLE:'HoBo could not verify the saved session with the provider. The saved connection was kept.',
 HOBO_OWNER_STORAGE_BUSY:'The private profile is still busy. HoBo kept the existing connection.',
 HOBO_OWNER_SESSION_EXPIRED:'The provider session has expired. HoBo did not request another login.',
 HOBO_OWNER_SESSION_CHANGED:'The store changed during this operation. HoBo stopped before using it.',
 HOBO_OWNER_PERSISTENCE_FAILED:'HoBo could not verify the saved sign-in. No changes were sent to the relay.',
 HOBO_OWNER_REUSE_UNAVAILABLE:'The saved owner sign-in is unavailable. HoBo stopped without requesting another login.',
 HOBO_OWNER_PERSISTENCE_UNAVAILABLE:'HoBo could not verify the saved owner sign-in on this host.',
 HOBO_STORE_INVALID:'Check the store settings you selected.',
 HOBO_STORE_GUARD:'HoBo could not safely update the store settings on this host.'
 }[code]||'HoBo could not establish a session with your store.';
 end(reason+' No deployment started. You can close this tab. HoBo has the result code.');
 $('heading').textContent='Store sign-in incomplete';
 note.hidden=false;note.textContent=code;
}
function end(text){
 remember(null);
 const success=text==='Completed';
 card.dataset.tone=success?'success':text==='Cancelled'?'':'error';
 $('scope').hidden=true;note.hidden=true;
 stopped=true;key=null;outgoing=null;fields.replaceChildren();form.hidden=true;$('heading').textContent=success?'Session complete':text==='Cancelled'?'Pairing cancelled':'Session ended';$('message').textContent=success?'Preview and production finished. You can close this tab.':text==='Stopped'?'HoBo stopped before completion. Check the deployment status before retrying.':text;
}
function render(prompt,stage,deadline){
 if(id&&id===prompt?.id)return;
 fields.replaceChildren();id=prompt?.id;submit.hidden=!prompt;back.hidden=!prompt?.params.canGoBack;
 $('message').textContent=prompt?prompt.params.message:stage;
 if(prompt?.params.paused||prompt?.params.finished){
  const {finished,retry,target,code}=prompt.params;
  card.dataset.tone=finished?'success':'';
  $('heading').textContent=finished?'Deployment verified':target==='production'?'Production paused':'Preview paused';
  $('scope').hidden=true;
  note.textContent='Owner session connected until '+new Date(deadline).toLocaleTimeString()+'. Keep this tab open.'+(code?' Result code · '+code:'');
  submit.textContent=retry?'Retry '+target:'End session';
  submit.disabled=false;cancel.hidden=!retry;cancel.textContent='End session';
  return
 }
 if(!prompt){
 if(stage.startsWith('HoBo · refused · '))return refusal(stage.split(' · ').pop());
 if(stage.startsWith('HoBo · failed · '))return end('Deployment failed. Check the delivery journal before retrying. '+stage.split(' · ').pop());
 $('heading').textContent=stage==='HoBo · running'?'Deploying relay':'Browser paired';$('scope').hidden=true;
 if(stage==='HoBo · running')$('message').textContent='Your owner session is connected. Keep this tab open while HoBo checks the deployment.';
 if(stage==='Connecting')$('message').textContent='Waiting for HoBo. Keep this tab open.';
 return
}
 $('heading').textContent='Confirm in HoBo';
 const schema=prompt.params.requestedSchema;
 const review=!!schema.properties.approved;
 $('heading').textContent=prompt.params.retry?'Check your store':review?'Review deployment':schema.properties.store?'Choose your store':schema.properties.BWS_SERVER?'Choose your Bitwarden region':'Confirm in HoBo';
 $('scope').hidden=!review;
 note.textContent='Your answers are encrypted for the waiting HoBo process. Never enter a master password or MFA code here.'+(review?' Bitwarden setup may grant machine access and issue a one-day token. Cancelling prevents the next target. A running deployment may finish.':'');
 for(const [name,spec] of Object.entries(schema.properties)){
  const label=document.createElement('label');label.textContent=spec.title||name;fields.append(label);
  if(name==='link'){
   const url=new URL(spec.default);
   if(url.protocol!=='https:'||url.username||url.password)throw Error();
   const a=document.createElement('a');a.href=url.href;a.target='_blank';a.rel='noopener noreferrer';a.textContent=' · Open '+url.host;label.append(a);continue;
  }
  const input=document.createElement(spec.oneOf?'select':'input');input.name=name;
  if(spec.oneOf){
   input.add(new Option('Select…',''));
   for(const choice of spec.oneOf)input.add(new Option(choice.title,choice.const));
   input.value=spec.default||'';
  }else if(spec.type==='boolean'){input.type='checkbox'}
  else{input.type='password';input.autocomplete='off';input.spellcheck=false;input.maxLength=spec.maxLength||16384;input.minLength=spec.minLength||0}
  input.required=schema.required?.includes(name)||input.type==='checkbox';
  if(spec.description){const note=document.createElement('small');note.textContent=spec.description;label.append(note)}
  if(name==='BITWARDEN_SERVER_URL'){
   const toggle=document.createElement('input'),option=document.createElement('label');
   toggle.type='checkbox';option.append(toggle,'I run my own Bitwarden server');label.before(option);
   input.type='url';input.placeholder='https://vault.example.com';input.disabled=true;label.hidden=true;
   toggle.onchange=()=>{
    input.disabled=label.hidden=!toggle.checked;input.required=toggle.checked;
    input.value='';input.setCustomValidity('');if(toggle.checked)input.focus()
   };
   input.oninput=()=>{
    let valid=false;
    try{const u=new URL(input.value);valid=u.protocol==='https:'&&!u.username&&!u.password&&u.pathname==='/'&&!u.search&&!u.hash}catch{}
    input.setCustomValidity(valid?'':'Use your HTTPS server address without a path, query or credentials.')
   }
  }
  if(input.type==='checkbox')label.prepend(input);else label.append(input);
 }
 submit.textContent=prompt.params.retry?'Try again':'Continue';submit.disabled=false;(fields.querySelector('input,select,a')||submit).focus();
}
const attempts=${OWNER_READ_ATTEMPTS};
async function exchange(packet){
 const res=await fetch('/exchange',{method:'POST',signal:AbortSignal.timeout(6500),redirect:'error',cache:'no-store',headers:{'content-type':'application/json'},body:JSON.stringify(packet)});
 if(res.status===403)throw Error('refused');
 if(!res.ok)throw Error([408,429,500,502,503,504].includes(res.status)?'offline':'closed');
 const plain=await crypto.subtle.decrypt(iv(1),key,bytes(await res.text()));
 const result=JSON.parse(new TextDecoder().decode(plain));seq++;
 return result
}
async function send(data){
 const body=enc(await crypto.subtle.encrypt(iv(0),key,new TextEncoder().encode(JSON.stringify(data))));
 const packet={seq,key:pub,body};
 let denied=false,unprocessed=false;
 for(let attempt=0;attempt<attempts;attempt++){
  try{return await exchange(attempt&&!unprocessed?{recover:packet}:packet)}
  catch(error){
   if(seq===0&&attempt===0&&error.message==='refused'){denied=true;continue}
   if(seq===0&&attempt===1&&!denied&&error.message==='refused'){unprocessed=true;continue}
   if(seq>0&&error.message==='refused')throw Error('offline');
   if(error.message==='refused'||error.message==='closed')throw Error(denied?'refused':'closed');
   if(seq!==0||attempt+1===attempts)throw Error('offline');
   await new Promise(resolve=>setTimeout(resolve,250*2**attempt))
  }
 }
}
async function cycle(){
 if(waiting||stopped)return;
 waiting=true;
 const message=outgoing||{};outgoing=null;
 try{
  const reply=await send(message);
  if(reply.resume){remember(reply.resume);resuming=false}else{resumeCount=0}
  if(stopped)return;
  if(outgoing){setTimeout(cycle,0);return}
  $('scope').textContent=reply.scope;
  render(reply.prompt,reply.stage,reply.deadline);
  if(stopped)return;
  if(reply.stage==='Completed'||reply.stage==='Stopped')return end(reply.stage);
  setTimeout(cycle,850);
 }catch(error){
 if(stopped)return;
 if(message.cancel||outgoing?.cancel)return end('The connection closed during cancellation. Verify the operation status before retrying.');
 if(saved()&&error.message==='offline'){
  fields.replaceChildren();submit.hidden=true;back.hidden=true;id=null;
  $('heading').textContent='Connection interrupted';
  if(!resuming&&seq>0&&resumeCount<attempts-1){
   resumeCount++;
   resuming=true;outgoing=null;
   $('message').textContent='Checking the current step without resubmitting your last action.';
   try{await start();if(stopped)return;outgoing={resume:saved()};setTimeout(cycle,250);return}catch{}
  }
  stopped=true;key=null;outgoing=null;form.hidden=true;
  $('message').textContent='Reload this tab to reconnect. HoBo will check the current step without resubmitting the last action.';
  return
 }
 if(error.message==='closed')return end('The pairing response could not be recovered. No action was resubmitted.');
 if(resuming)return end('This tab can no longer resume the owner session. Check for another connected tab or an expired session.');
 if(seq===0&&Date.now()>=expiry)return end('Code expired. Request a fresh pairing link.');
 if(seq===0&&error.message==='refused'&&Date.now()<expiry){
 key=null;pub=null;fields.replaceChildren(pin,remaining);
 $('heading').textContent='Pair this browser';$('error').textContent='Code not accepted. Check the code in your latest message and try again.';
 submit.disabled=false;submit.hidden=false;form.elements.pin.focus()
 }else end('Session closed. Check the result in HoBo before retrying.')
 }
 finally{waiting=false}
}
back.onclick=()=>{
 if(back.hidden||stopped||!id||submit.disabled)return;
 back.hidden=true;submit.hidden=true;fields.replaceChildren();
 $('message').textContent='Returning to store selection…';
 outgoing={answer:{id,action:'decline',content:{}}};cycle()
};
cancel.onclick=()=>{if(!key)return end('Cancelled');outgoing={cancel:true};fields.replaceChildren();form.hidden=true;$('message').textContent='Cancelling…';cycle()};
form.onsubmit=async event=>{
 event.preventDefault();if(stopped||submit.disabled||submit.hidden)return;submit.disabled=true;$('error').textContent='';
 if(!key){
  const code=form.elements.pin.value.trim().toUpperCase().replaceAll('-','');
  if(!/^[0-9A-F]{10}$/.test(code)){$('error').textContent='Enter all 10 characters from the message.';submit.disabled=false;form.elements.pin.focus();return}
 form.elements.pin.value='';
 try{await start();if(stopped){key=null;return}}catch{return end('Open the complete secure link in a supported browser.')}
  outgoing={code};$('heading').textContent='Connecting';
 }else{
  const content=Object.create(null);
  for(const input of fields.querySelectorAll('input,select'))if(input.name&&!input.disabled&&input.value)content[input.name]=input.type==='checkbox'?input.checked:input.value;
  outgoing={answer:{id,action:'accept',content}};
 }
 fields.replaceChildren();submit.hidden=true;back.hidden=true;cycle()
};
if(!fingerprint||!isSecureContext)end('Use the complete private link from HoBo.');
else if(saved()){
 resuming=true;fields.replaceChildren();submit.hidden=true;
 $('heading').textContent='Reconnecting';
 $('message').textContent='Checking your existing HoBo session…';
 start().then(()=>{if(!stopped){outgoing={resume:saved()};cycle()}}).catch(()=>end('Unable to reconnect securely.'));
}else countdown();
</script></html>`
	);
}
