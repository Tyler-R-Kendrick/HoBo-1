export const showClass = `import { DurableObject } from "cloudflare:workers"
export class Show extends DurableObject {
 async fetch(request) {
  const url=new URL(request.url)
  const action=url.searchParams.get("action")
  const count=await this.ctx.storage.get("seats") ?? initial[url.pathname]
  const seats=action==="reserve"?Math.min(8,count+1):action==="clear"?0:count
  if(seats!==count)await this.ctx.storage.put("seats",seats)
  return Response.json({seats},{headers:{"Cache-Control":"no-store"}})
 }
}
function booking(request,env) {
 const show=new URL(request.url).pathname
 if(show!=="/early" && show!=="/late")return new Response(null,{status:404})
 return env.SHOWS.get(env.SHOWS.idFromName(show)).fetch(request)
}`;
