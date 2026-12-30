# The office voice, over Tailscale

One Kokoro service on the office iMac speaks for two things: Jose calls inside HighLevel, and Donut on each A2Z computer.

## Jose inside HighLevel

The HighLevel page comes from Netlify, which cannot reach the office Mac. So the page asks the Mac for speech itself:

```
page in HighLevel -> Netlify: sign-in, answer text, voice pass
page in HighLevel -> Tailscale -> office Mac: words in, Kokoro speech out
```

- The pass is signed, names no one, and ends one minute after the call. The voice key never reaches a page.
- The Mac receives only the words to speak and the voice name.
- If the main computer is busy, slow or off, the page asks the backup voice computers. Only when all of them fail does it use the same Kokoro voice in the browser, which is slow. It tries them again on the next call.
- Calls served by the VM (the admin link) do not use this. They keep the server speech path, with its own backups. See [Switching](#switching-between-voice-computers).

## Set up

1. **Mac:** turn Tailscale on, then run `bash deploy/tts/setup-tailnet.sh`. It restarts the voice service, so do it when no one is on a call. The old service files are kept in `~/.local/share/a2z-jose-voice/service-before-tailnet`.
2. **Netlify:** set `VOICE_TAILNET_URL=https://jesse2.tail24a93f.ts.net` and `VOICE_TAILNET_SECRET` (the contents of `pass-secret` on the Mac; mark it secret, Functions only). Then deploy.
3. **Each computer that calls Jose:** join Tailscale, install the browser setting below, and restart the browser.

A different Mac or tailnet name also needs a change to `connect-src` in `netlify.toml` and `server/index.mjs`.

## Browser setting

Chrome and Edge treat Tailscale addresses as local, and block an embedded page from local addresses unless the outer page (HighLevel) allows it. The policy `LocalNetworkAccessIpAddressSpaceOverrides` (version 146 or later) marks one address and port as public. Ours names only the voice computers, port 443. A computer with the older setting can still use the main one. No other local address is opened.

Make the files:

```bash
python3 deploy/tts/browser-setting.py <folder> <Mac's Tailscale IPv4> <Mac's Tailscale IPv6> [<IPv4> <IPv6> of each backup]
```

- Mac: open the `.mobileconfig`, then approve it in System Settings > Device Management.
- Windows: run the `.reg` file as an administrator.

Check: `chrome://policy` lists the policy with no error. Phones cannot use these files, so they use the browser voice.

## Check a call

Under the answer, `Kokoro (office voice) … ms` means this path worked. `Kokoro … ms` without it means the browser made the voice.

## Undo

Remove `VOICE_TAILNET_URL` in Netlify and redeploy. On the Mac, run `tailscale serve --https=443 off`. Remove the profile or the registry values.

## Donut on each computer

```
Donut -> Tailscale -> office Mac ; else each backup voice computer ; else Kokoro on that computer ; else the system voice
```

Each computer has its own key in a pairing file. The office Mac keeps only a hash of it, so one computer can be removed without changing the others. The key goes only to a `*.ts.net` address.

1. **Office Mac:** run `bash deploy/tts/setup-tailnet.sh` once with this version. It restarts the voice service.
2. **Office Mac:** make a pairing file, then send it with Taildrop. Use the computer's Tailscale name.

   ```bash
   python3 deploy/tts/device-key.py add andie
   ```

   ```bash
   tailscale file cp --name=tailnet-voice.json - andie: < ~/.local/share/a2z-jose-voice/devices/andie/tailnet-voice.json
   ```

3. **That computer:** Tailscale must be on. Move the file from Downloads into the `.donut` folder. No restart is needed.

   Mac:

   ```bash
   mkdir -p ~/.donut && mv ~/Downloads/tailnet-voice.json ~/.donut/
   ```

   Windows PowerShell:

   ```powershell
   Move-Item "$HOME\Downloads\tailnet-voice.json" "$HOME\.donut\" -Force
   ```

4. **Office Mac:** delete the sent copy: `rm ~/.local/share/a2z-jose-voice/devices/andie/tailnet-voice.json`.

Turn it off on one computer with the Donut setting `DONUT_TAILNET_VOICE=0`. Refuse a computer from the office Mac with `device-key.py remove <name>`; this works at once.

Donut checks the office voice every 20 seconds. A sentence waits at most 0.8 seconds for a check, and 3 to 10 seconds, by length, for the sound. After a failure or a slow answer Donut uses its own voice for a minute. The office has one voice, `am_michael`. If a person chose another Kokoro voice, their own computer makes it when it can. LCP voice answers are always made on the computer itself.

### Backup voice computers

Any A2Z computer that runs this voice service and shares it with `tailscale serve` can be a backup. On that computer, make a pairing file for each Donut computer:

```bash
python3 deploy/tts/device-key.py add andie backup
```

The file is named `tailnet-voice-<voice computer>.json`. Send it and put it in `.donut` beside `tailnet-voice.json`, as above. Donut uses the main computer while it is up, then the backups in name order, and goes back to the main one when it returns. A computer that is off, busy or refuses the key is passed over in the same sentence. A computer that is up but too slow costs one wait; that sentence is made locally and the next one goes to a backup.

## Switching between voice computers

Jose (admin link and HighLevel) uses the main computer first. The rules are in `public/voice-switch.mjs`:

- Busy, off or refused: the next computer is asked in the same sentence.
- No sound after 3 seconds, or after the words already playing if that is longer: the next one is asked too, and the first sound wins.
- A computer that failed is asked last for 30 seconds. A backup leads only when it is clearly faster (under 70% of the main one's time). Measured speeds are forgotten after two minutes.
- A voice computer gets the words, the voice name and its own key or pass. It never gets the person, their permissions or their notes.

Turn on backups with settings. Leave them empty for one computer, as before. Use commas between computers, and the same order in both lists.

| Where | Addresses | Keys |
| --- | --- | --- |
| VM (admin link) | `VOICE_TTS_BACKUP_URLS` | `VOICE_TTS_BACKUP_KEYS`: on each backup run `device-key.py add jose-vm backup` and copy the `key` from the file |
| Netlify (HighLevel) | `VOICE_TAILNET_BACKUP_URLS` | `VOICE_TAILNET_BACKUP_SECRETS`: the `pass-secret` file on each backup |

A backup outside `estimatorpc` and `jesses-imac` also needs `connect-src` in `netlify.toml` and `server/index.mjs`. A Windows voice computer made before this version has no `pass-secret`: copy the new `windows-host.py` into its `service` folder, make the file, and restart it. The VM reaches the computers through Tailscale directly; the SSH link is needed only for the main one.

### Make a Windows PC a voice computer

Needs Python 3.12 (`winget install Python.Python.3.12`), Tailscale, about 3 GB of disk and 2 GB of free memory. In PowerShell, in the folder with the `deploy/tts` files:

```powershell
py -3.12 windows-host.py install
```

This installs in the user's own folder, downloads the checked model files, and tests the speed. It shares nothing. If the test fails, stop: that computer is too slow. If it passes:

```powershell
py -3.12 windows-host.py share
```

```powershell
py -3.12 device-key.py add andie backup
```

`share` starts the service at sign-in and shares it with the tailnet only. It stops if Funnel is on or the PC already shares something else on port 443. Shares on other ports stay. `windows-host.py stop` undoes it. The PC must be signed in and awake. If a file will not load during the install (`DLL load failed`), install the Microsoft Visual C++ x64 runtime and run it again.

### Make another Mac a voice computer

Needs Python 3.10 to 3.12, Tailscale, about 3 GB of disk and 2 GB of free memory. In the folder with the `deploy/tts` files, one step at a time:

```bash
bash install-local-mac.sh
```

```bash
bash mac-login-service.sh
```

```bash
bash setup-tailnet.sh
```

The second step makes the key, tests the speed with the same limits as Windows, and starts the voice at login. If the test fails, that Mac is too slow and nothing starts. Running it again changes nothing.

## Limits on the service

- `tailscale serve` only. A request that came through Funnel (public) is refused, and `setup-tailnet.sh` stops if Funnel is on.
- Every speech request needs a key or a call pass. `/health` needs none; it gives only readiness and voice names.
- 1,200 characters and 8 KB a request. One at a time, two waiting, three seconds in line. One computer can hold two of the three places.
- No text or key is logged. Recent audio stays in memory only (32 clips, 8 MB).

## Which computer runs it

The office iMac. Uncached requests, model warm:

| Host | Short sentence | Speed against the sound |
| --- | --- | --- |
| iMac over Tailscale, 2026-12-23, busy with other work | 1.9 s, 3.4 s and 5.5 s for 18, 45 and 100 characters | 0.6 to 0.9: faster than speech |
| iMac over Tailscale, same day, a heavier moment | 3.4 s, 8.6 s and 7.6 s for the same lengths | 0.9 to 2.4: can be slower than speech |
| A2Z VM (e2-medium, 1 CPU), 2026-12-11, best format | 2.6 s and 4.7 s ([record](KOKORO-NATIVE-VALIDATION.md)) | failed its speed test |

The VM is always on, but it failed. A larger VM costs money and is not measured. The iMac must stay awake: its energy setting lets it sleep after one minute when no program keeps it awake. When it is off, each Donut uses its own voice.
