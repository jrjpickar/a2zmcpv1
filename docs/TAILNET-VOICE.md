# Jose's voice inside HighLevel, over Tailscale

The HighLevel page comes from Netlify, which cannot reach the office Mac. So the page asks the Mac for speech itself:

```
page in HighLevel -> Netlify: sign-in, answer text, voice pass
page in HighLevel -> Tailscale -> office Mac: words in, Kokoro speech out
```

- The pass is signed, names no one, and ends one minute after the call. The voice key never reaches a page.
- The Mac receives only the words to speak and the voice name.
- If the Mac cannot be reached, the page uses the same Kokoro voice in the browser, which is slow. It tries the Mac again on the next call.
- Calls served by the VM (the admin link) do not use this. They keep the server speech path.

## Set up

1. **Mac:** turn Tailscale on, then run `bash deploy/tts/setup-tailnet.sh`. It restarts the voice service, so do it when no one is on a call. The old service files are kept in `~/.local/share/a2z-jose-voice/service-before-tailnet`.
2. **Netlify:** set `VOICE_TAILNET_URL=https://jesse2.tail24a93f.ts.net` and `VOICE_TAILNET_SECRET` (the contents of `pass-secret` on the Mac; mark it secret, Functions only). Then deploy.
3. **Each computer that calls Jose:** join Tailscale, install the browser setting below, and restart the browser.

A different Mac or tailnet name also needs a change to `connect-src` in `netlify.toml` and `server/index.mjs`.

## Browser setting

Chrome and Edge treat Tailscale addresses as local, and block an embedded page from local addresses unless the outer page (HighLevel) allows it. The policy `LocalNetworkAccessIpAddressSpaceOverrides` (version 146 or later) marks one address and port as public. Ours names only the office Mac, port 443. No other local address is opened.

Make the files:

```bash
python3 deploy/tts/browser-setting.py <folder> <Mac's Tailscale IPv4> <Mac's Tailscale IPv6>
```

- Mac: open the `.mobileconfig`, then approve it in System Settings > Device Management.
- Windows: run the `.reg` file as an administrator.

Check: `chrome://policy` lists the policy with no error. Phones cannot use these files, so they use the browser voice.

## Check a call

Under the answer, `Kokoro (office Mac) … ms` means this path worked. `Kokoro … ms` without it means the browser made the voice.

## Undo

Remove `VOICE_TAILNET_URL` in Netlify and redeploy. On the Mac, run `tailscale serve --https=443 off`. Remove the profile or the registry values.
