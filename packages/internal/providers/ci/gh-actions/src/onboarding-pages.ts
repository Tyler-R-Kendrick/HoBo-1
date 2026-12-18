import { createHash } from "node:crypto";

const style = `
:root { color-scheme: light; font-family: system-ui, sans-serif; color: #101010; background: #f2f1ec; }
body { margin: 0; padding: 2rem 1rem; }
main { max-width: 36rem; margin: 4vh auto; padding: 2rem; background: #ffffff; border: 3px solid #101010; box-shadow: 8px 8px 0 #101010; }
h1 { font-size: clamp(1.8rem, 6vw, 2.6rem); line-height: 1.1; }
p { line-height: 1.5; }
label { display: block; font-weight: 700; margin: 1rem 0; }
input { display: block; box-sizing: border-box; width: 100%; margin-top: .4rem; padding: .7rem; border: 2px solid #101010; background: #fff; color: #101010; font: inherit; }
button { padding: .7rem 1rem; border: 2px solid #101010; box-shadow: 3px 3px 0 #101010; background: #f2f1ec; color: #101010; font: inherit; font-weight: 700; cursor: pointer; }
:focus-visible { outline: 3px solid #bd2626; outline-offset: 3px; }
#status { min-height: 1.5em; }
@media (max-width: 480px) { main { padding: 1.25rem; margin: 1rem auto; } }
`;
function page(
	title: string,
	body: string,
	script: string,
	status = 200,
): Response {
	const digest = createHash("sha256").update(script).digest("base64");
	const styleDigest = createHash("sha256").update(style).digest("base64");
	return new Response(
		`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title><style>${style}</style></head><body>${body}<script>${script}</script></body></html>`,
		{
			status,
			headers: {
				"content-type": "text/html; charset=utf-8",
				"cache-control": "no-store",
				"referrer-policy": "no-referrer",
				"x-content-type-options": "nosniff",
				"content-security-policy": `default-src 'none'; script-src 'sha256-${digest}'; style-src 'sha256-${styleDigest}'; connect-src 'self'; form-action 'self' https://github.com; base-uri 'none'; frame-ancestors 'none'`,
			},
		},
	);
}
const bootstrapScript = `
const form = document.getElementById('setup');
const status = document.getElementById('status');
const tokenField = document.getElementById('bootstrap-token');
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  status.textContent = 'Preparing GitHub App registration…';
  try {
    const response = await fetch('/ci/app-bootstrap/start', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tokenField.value },
      body: JSON.stringify({ name: form.elements.appName.value })
    });
    tokenField.value = '';
    if (!response.ok) throw new Error('Unable to start registration. Check the operator token and relay configuration.');
    const result = await response.json();
    const action = new URL(result.action);
    if (action.origin !== 'https://github.com' || action.pathname !== '/settings/apps/new') throw new Error('Unexpected GitHub registration address.');
    const githubForm = document.createElement('form');
    githubForm.method = 'POST'; githubForm.action = action.href;
    const manifest = document.createElement('input');
    manifest.type = 'hidden'; manifest.name = 'manifest'; manifest.value = JSON.stringify(result.manifest);
    githubForm.append(manifest); document.body.append(githubForm); githubForm.submit();
  } catch (error) { tokenField.value = ''; status.textContent = error.message || 'Registration could not start.'; }
});`;
const deviceFlowSetup =
	"<p>After GitHub creates the App, enable <strong>Device Flow</strong> in its settings before finishing HoBo setup. This enables user authorization from CLI and headless environments.</p>";
const accountScript = `
const connect = document.getElementById('connect');
const install = document.getElementById('install');
const status = document.getElementById('status');
const tokenField = document.getElementById('account-token');
connect.addEventListener('submit', async (event) => {
  event.preventDefault(); status.textContent = 'Connecting to GitHub…';
  try {
    const authHeaders = tokenField ? { authorization: 'Bearer ' + tokenField.value } : {};
    const response = await fetch('/ci/app-registration/oauth/start', { method: 'POST', headers: authHeaders });
    if (tokenField) tokenField.value = '';
    if (!response.ok) throw new Error(tokenField ? 'Unable to start GitHub authorization. Check the account token.' : 'Unable to start GitHub authorization. Check your account access.');
    const result = await response.json(); const target = new URL(result.authorizeUrl);
    if (target.origin !== 'https://github.com' || target.pathname !== '/login/oauth/authorize') throw new Error('Unexpected GitHub authorization address.');
    location.assign(target.href);
  } catch (error) { if (tokenField) tokenField.value = ''; status.textContent = error.message || 'Authorization could not start.'; }
});
install.addEventListener('click', async () => {
  status.textContent = 'Preparing GitHub installation…';
  try {
    const response = await fetch('/ci/app-registration/state', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ purpose: 'install' }) });
    if (!response.ok) throw new Error('Connect your GitHub account first.');
    const result = await response.json(); const target = new URL(result.installationUrl);
    if (target.origin !== 'https://github.com' || !/^\\/apps\\/[A-Za-z0-9-]+\\/installations\\/new$/.test(target.pathname)) throw new Error('Unexpected GitHub installation address.');
    location.assign(target.href);
  } catch (error) { status.textContent = error.message || 'Installation could not start.'; }
});
const phase = new URL(location.href).searchParams.get('status');
if (phase === 'connected') status.textContent = 'Continue to install the GitHub App.';
if (phase === 'installed') status.textContent = 'Review your connected installations in HoBo.';
`;
export function appBootstrapPage(): Response {
	return page(
		"Set up HoBo CI",
		`<main><h1>Set up HoBo CI</h1><p>Create the HoBo CI GitHub App using the platform operator token.</p>${deviceFlowSetup}<form id="setup" method="post" action="/ci/app-bootstrap/start"><label>App name <input name="appName" value="HoBo CI" required maxlength="100"></label><label>Operator token <input id="bootstrap-token" type="password" required autocomplete="off"></label><button type="submit">Create GitHub App</button></form><p id="status" role="status"></p></main>`,
		bootstrapScript,
	);
}

const ownerBootstrapScript = `
const form = document.getElementById('setup');
const status = document.getElementById('status');
const invitation = location.hash.slice(1);
form.addEventListener('submit', async (event) => {
  event.preventDefault(); status.textContent = 'Preparing GitHub App registration…';
  try {
    const response = await fetch('/ci/app-bootstrap/start', {
      method: 'POST', headers: { 'content-type': 'application/json', ...(invitation ? { 'authorization': 'Bearer ' + invitation } : {}) },
      body: JSON.stringify({ name: form.elements.appName.value })
    });
    if (!response.ok) throw new Error('Unable to start registration.');
    history.replaceState(null, '', location.pathname + location.search);
    const result = await response.json(); const action = new URL(result.action);
    if (action.origin !== 'https://github.com' || action.pathname !== '/settings/apps/new') throw new Error('Unexpected GitHub registration address.');
    const githubForm = document.createElement('form');
    githubForm.method = 'POST'; githubForm.action = action.href;
    const manifest = document.createElement('input');
    manifest.type = 'hidden'; manifest.name = 'manifest'; manifest.value = JSON.stringify(result.manifest);
    githubForm.append(manifest); document.body.append(githubForm); githubForm.submit();
  } catch (error) { status.textContent = error.message || 'Registration could not start.'; }
});`;

/** Public start is safe only when the server validates the converted App owner. */
export function appOwnerBootstrapPage(): Response {
	return page(
		"Set up HoBo CI",
		`<main><h1>Set up HoBo CI</h1><p>Sign in to GitHub as the HoBo repository owner to create the App.</p>${deviceFlowSetup}<form id="setup" method="post" action="/ci/app-bootstrap/start"><label>App name <input name="appName" value="HoBo CI" required maxlength="100"></label><button type="submit">Create GitHub App</button></form><p id="status" role="status"></p></main>`,
		ownerBootstrapScript,
	);
}

export function appInstallationPage(): Response {
	return page(
		"Connect GitHub to HoBo CI",
		`<main><h1>Connect GitHub to HoBo CI</h1><p>Connect your GitHub account, then install the App.</p><form id="connect" method="post" action="/ci/app-registration/oauth/start"><label>HoBo account token <input id="account-token" type="password" required autocomplete="off"></label><button type="submit">Connect GitHub</button></form><p><button type="button" id="install">Install GitHub App</button></p><p id="status" role="status"></p></main>`,
		accountScript,
	);
}

/** The host selects this page only for a verified owner bootstrap session. */
export function appOwnerInstallationPage(): Response {
	return page(
		"Connect GitHub to HoBo CI",
		`<main><h1>Connect GitHub to HoBo CI</h1><p>Connect your GitHub account, then install the App.</p><form id="connect" method="post" action="/ci/app-registration/oauth/start"><button type="submit">Connect GitHub</button></form><p><button type="button" id="install">Install GitHub App</button></p><p id="status" role="status"></p></main>`,
		accountScript,
	);
}

const HTML_ESCAPES = new Map([
	["&", "&amp;"],
	["<", "&lt;"],
	[">", "&gt;"],
	['"', "&quot;"],
	["'", "&#39;"],
]);
function escapeHtml(value: string): string {
	return value.replace(
		/[&<>"']/g,
		(character) => HTML_ESCAPES.get(character) ?? "",
	);
}

export function mcpAuthorizationConsentPage(options: {
	readonly clientName: string;
	readonly redirectTarget: string;
	readonly consent: string;
}): Response {
	return page(
		"Connect an MCP client to HoBo CI",
		`<main><h1>Connect an MCP client</h1><p><strong>${escapeHtml(options.clientName)}</strong> asks to act as this HoBo CI relay's owner. After you sign in with GitHub, it receives access at <code>${escapeHtml(options.redirectTarget)}</code>.</p><p>Continue only if you started this connection yourself.</p><form method="post" action="/oauth/authorize"><input type="hidden" name="consent" value="${escapeHtml(options.consent)}"><button type="submit" name="decision" value="allow">Sign in with GitHub</button> <button type="submit" name="decision" value="deny">Cancel</button></form></main>`,
		"",
	);
}

export function mcpAuthorizationRefusalPage(reason: string): Response {
	return page(
		"HoBo CI sign-in refused",
		`<main><h1>Sign-in refused</h1><p>${escapeHtml(reason)}</p><p>Start the connection again from your MCP client.</p></main>`,
		"",
		400,
	);
}

const existingScript = `
const next = document.getElementById("continue");
next?.addEventListener("click", async () => {
 if (!next.dataset.review) { location.reload(); return; }
 next.disabled = true;
 const status = document.getElementById("status");
 status.textContent = "Checking access…";
 try {
  const response = await fetch(location.href, {method:"POST", headers:{"x-github-review":next.dataset.review},redirect:"error"});
  if (!response.ok) {
   const message = new DOMParser().parseFromString(await response.text(),"text/html").getElementById("status");
   if (!message?.textContent) throw new Error();
   status.textContent = message.textContent;
   next.removeAttribute("data-review");
   next.textContent = "Check again";
   next.disabled = false;
   return;
  }
  if (response.headers.get("content-type")?.startsWith("application/json")) {
   const result = await response.json();
   const target = new URL(result.authorizeUrl);
   if (target.origin !== "https://github.com" || target.pathname !== "/login/oauth/authorize" || target.username || target.password) throw new Error();
   location.assign(target.href);
  } else location.reload();
 } catch {
  status.textContent = "Could not confirm access. Recheck the repository before continuing.";
  next.removeAttribute("data-review");
  next.textContent = "Check again";
  next.disabled = false;
 }
});`;

const existingSteps = {
	declined: [
		"Authorization incomplete",
		"GitHub could not confirm this request. Return to the private preview to check your connection.",
		"",
	],
	conflict: [
		"Already linked",
		"This installation is linked to a different relay account. Check the account in the private preview.",
		"Check again",
	],
	admin: [
		"Administrator access required",
		"GitHub did not confirm administrator access. Check your organization membership.",
		"Check again",
	],
	unavailable: [
		"Connection unavailable",
		"Return to the private preview and check the existing owner connection.",
		"Check again",
	],
	invalid: [
		"Repository unavailable",
		"Return to the private preview to check the repository.",
		"",
	],
	unknown: [
		"Access unconfirmed",
		"The relay could not verify GitHub access. No new installation has been requested.",
		"Check again",
	],
	changed: [
		"Access changed",
		"Check the current installation before continuing.",
		"Check again",
	],
	connected: [
		"GitHub is connected",
		"The existing installation is linked. Return to the private preview to continue.",
		"",
	],
	authorize: [
		"App already installed",
		"Authorize GitHub to verify you administer this installation.",
		"Authorize with GitHub",
	],
	bind: [
		"Use this installation",
		"Link the installation and all repositories it can access to your relay account.",
		"Use existing installation",
	],
	returned: [
		"Back from GitHub",
		"Return to the private preview to check repository access. This page cannot confirm installation.",
		"",
	],
} as const;

export function existingInstallationPage(
	step: keyof typeof existingSteps,
	status: number,
	repository = "",
	review = "",
) {
	const [title, description, button] = existingSteps[step];
	const subject = repository
		? `<p><strong>${escapeHtml(repository)}</strong></p>`
		: "";
	const action = button
		? `<button type="button" id="continue" data-review="${escapeHtml(review)}">${button}</button>`
		: "";
	return page(
		title,
		`<main><h1>${title}</h1>${subject}<p id="status" role="status">${description}</p>${action}</main>`,
		existingScript,
		status,
	);
}
