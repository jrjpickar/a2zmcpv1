# Donut releases

Donut asks the MCP tool `donut_update_check` for the newest release and downloads it in 4 MB parts from `/api/donut/release`. Both need a person's own `a2z_` key or the owner key, in a header. The server only offers files. Donut checks the signature itself, so a changed server cannot install anything.

## One-time setup

1. In Supabase Storage, make a **private** bucket named `a2z-donut-releases`. The server uses its existing `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY`. No new settings.
2. Make two signing keys, in a folder outside every repo: `node scripts/donut-release.mjs keygen <file>`. Use one now. Keep the second offline as the spare. Donut holds the public key of both.
3. Back up both key files and passwords. If both are lost, every computer needs a manual install again.

## Each release

1. Build the zip. A Mac zip has `Donut.app` at the top. A Windows zip has `donut-build.json` (`appId`, `version`, `build`) at the top.
2. `node scripts/donut-release.mjs prepare <zip> --key <file> --platform <type> --version <x.y.z> --build <n> --notes <text file>`
3. `node scripts/donut-release.mjs preview <zip>.release.json`
4. Set `A2Z_MCP_URL`, then `node scripts/donut-release.mjs publish <zip>.release.json`. It asks you to type a confirm line, uploads, publishes, reads the file back, and withdraws it if the copy is wrong.

There is one release channel. A published release is offered to everyone on that type of computer, so try the build on your own Mac before step 4. If it is bad, use Undo below.

Older releases that were signed as `beta` stay as they are. They are offered only to a Donut that says it accepts `beta`, because an installed 0.3.3 rejects them. To give one to everyone, run steps 2 to 4 with the same zip. The file is not sent twice.

Types: `darwin-x64` (Intel Mac), `darwin-arm64` (Apple silicon), `win32-x64`. The build number must always go up for each type.

## Undo

`node scripts/donut-release.mjs withdraw --platform <type> --build <n>`. New checks stop offering it. Donut never goes back to an older build by itself, so computers that already took it need a newer, fixed build.

## Changing the key

Release a build signed with the current key that adds a new spare public key. When users have it, sign with the old spare. If the current key leaks, sign the next release with the spare and drop the leaked public key in that release.
