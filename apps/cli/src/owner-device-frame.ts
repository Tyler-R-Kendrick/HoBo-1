const styles = `
:root{--ink:#101010;--paper:#ffffff;--cream:#f2f1ec;--mute:#4a4a46;--spark:#c5301c;--go:#14672c;color-scheme:light}
@media(prefers-color-scheme:dark){:root{--ink:#f2f1ec;--paper:#0a0a0a;--cream:#1c1c1a;--mute:#c4c3bc;--spark:#ff7a63;--go:#57c777;color-scheme:dark}}
*{box-sizing:border-box}
[hidden],p:empty{display:none!important}
body{background:var(--paper);color:var(--ink);margin:0;padding:clamp(2rem,10vh,7rem) 1.25rem;font:1rem/1.55 system-ui,sans-serif}
.hobo-card{max-width:34rem;margin:auto;padding:clamp(1.125rem,5vw,2rem);border:3px solid var(--ink);border-radius:.5rem;box-shadow:6px 6px 0 var(--ink);overflow-wrap:anywhere}
header,.hobo-actions{display:flex;align-items:center;gap:.85rem;flex-wrap:wrap}
header{justify-content:space-between;border-bottom:2px solid var(--ink);padding-bottom:1rem;margin-bottom:1.5rem}
strong{font-size:1.45rem;letter-spacing:-.04em;font-weight:900;line-height:1}
strong span{color:var(--spark)}
header small,time{font:600 .8rem/1.4 ui-monospace,monospace}
h1{letter-spacing:-.035em;line-height:1.15;margin:0;font-size:clamp(1.65rem,5vw,2.125rem);text-wrap:balance}
p{margin:.75rem 0;white-space:pre-wrap}
small,aside,#scope{color:var(--mute)}
aside{font-size:.875rem;margin-top:1.6rem;border-top:1px solid var(--mute);padding-top:1rem}
label{font-weight:650;display:block;margin-top:1rem}
label small{font-weight:400;display:block}
input,select,button{border-radius:.25rem;border:2px solid var(--ink);font:inherit;background:var(--paper);color:inherit;max-width:100%}
input:not([type=checkbox]),select{padding:.65rem .8rem;width:100%;margin-top:.4rem;display:block;font-weight:400}
input[name=pin]{font:600 clamp(1.15rem,5vw,1.45rem)/1.4 ui-monospace,monospace;letter-spacing:.14em;text-transform:uppercase}
input[type=checkbox]{width:1.2rem;height:1.2rem;accent-color:var(--ink);margin:0 .6rem 0 0;vertical-align:middle}
.hobo-actions{margin-top:1.4rem}
button{box-shadow:3px 3px 0 var(--ink);padding:.65rem 1rem;background:var(--ink);color:var(--paper);font-weight:650;cursor:pointer}
button[type=button]{background:var(--cream);color:var(--ink)}
button:enabled:hover{transform:translate(-1px,-1px);box-shadow:4px 4px 0 var(--ink)}
button:active{transform:translate(2px,2px)}
button:disabled{opacity:.65;cursor:wait}
:focus-visible{outline:3px solid var(--spark);outline-offset:3px}
a,#error{color:var(--spark)}
#scope{background:var(--cream);padding:1rem;font: .85rem/1.6 ui-monospace,monospace}
time{display:block;margin-top:.65rem;color:var(--mute)}
[data-tone=success]{border-color:var(--go);box-shadow:6px 6px 0 var(--go)}
[data-tone=error]{border-color:var(--spark);box-shadow:6px 6px 0 var(--spark)}
@media(max-width:26rem){body{padding:1rem}button{width:100%}}
`;

export function deviceFrame(
	nonce: string,
	title: string,
	content: string,
	notice: string,
) {
	return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} · HoBo</title><style nonce="${nonce}">${styles}</style>
<main class="hobo-card"><header><strong>HoBo<span>.</span></strong><small>Owner session</small></header>
<h1 id="heading" tabindex="-1">${title}</h1>${content}<aside>${notice}</aside></main>`;
}

export function ownerDeviceStartView(nonce: string) {
	return (
		deviceFrame(
			nonce,
			"Connect your browser",
			`<p>Start when you have this tab and your HoBo conversation open. You’ll have 10 minutes to enter the code sent in chat.</p>
<form method="post"><div class="hobo-actions"><button>Start pairing</button></div></form>`,
			"Pairing connects this browser only. You’ll review the deployment before signing in.",
		) +
		`<script nonce="${nonce}">document.querySelector('form').onsubmit=()=>{const button=document.querySelector('button');button.disabled=true;button.textContent='Starting…'}</script></html>`
	);
}
