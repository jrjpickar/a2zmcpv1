// The private server's sign-in page. It works without scripts; public/login.mjs adds Paste, Show and the install steps.
const escape = text => String(text).replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);

export const loginPage = (error = '') => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark"><meta name="theme-color" content="#101311"><title>Sign in to Jose</title>
<link rel="manifest" href="/app.webmanifest"><link rel="icon" href="/app-icon-192.png"><link rel="apple-touch-icon" href="/app-icon-180.png">
<link rel="stylesheet" href="/styles.css"><script type="module" src="/login.mjs"></script></head>
<body data-signin="page"><main class="surface access"><h1>Sign in to Jose</h1>
<form id="signin" method="post" action="/login"><p class="muted" id="key-help">Paste your own A2Z key. You do this once on this device.</p>
<p class="signin-error" id="signin-error" role="alert"${error ? '' : ' hidden'}>${escape(error)}</p>
<label for="key">Your A2Z key</label><input id="key" name="key" type="password" autocomplete="current-password" autocapitalize="none" spellcheck="false" placeholder="a2z_…" aria-describedby="key-help" required>
<button type="submit">Sign in</button><label class="stay"><input id="remember" name="remember" type="checkbox" value="1"> Keep me signed in on this device for 30 days</label></form></main></body></html>`;
