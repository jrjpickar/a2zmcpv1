# Recovered Jose work

The original worktrees were preserved. A local Git bundle and source-only
patch snapshots were verified under /private/tmp/jose-recovery-20261229.
Restoration of the dirty root and routing patches was tested against their
original commits. Untracked source files are hashed in manifest.json.
Machine configuration, credentials, data, dependencies and deliveries were
excluded from source snapshots. The local Git bundle is not for distribution.

| Worktree | Head | Changed tracked | Untracked source |
| --- | --- | ---: | ---: |
| a2zmcpv1-main | 90420dae | 21 | 2 |
| jose-ai-wt | 1ec013c4 | 0 | 1 |
| jose-ask-ai-wt | cc765832 | 0 | 1 |
| jose-bid-wt | 93974b56 | 0 | 1 |
| jose-call-widget-wt | 35130e49 | 0 | 0 |
| jose-co-wt | 8ee265ce | 0 | 0 |
| jose-email-memory-wt | b5f672af | 0 | 0 |
| jose-encryption-wt | c4855b42 | 0 | 0 |
| jose-learning-wt | a00fff86 | 0 | 1 |
| jose-owner-keys-wt | 7532cacb | 0 | 1 |
| jose-person-keys-wt | e31de980 | 0 | 0 |
| jose-release-trial-wt | 4b00cafc | 0 | 0 |
| jose-routing-wt | fe4cb6b0 | 17 | 5 |
| jose-user-admin-wt | 19df0857 | 0 | 0 |
| jose-vm-settings-wt | c7349791 | 0 | 0 |

## Reconciliation

The local live ZIP (10) was overlaid on the full 90420da source tree, then
the 73-file personal-bots delivery at 52fee65 was applied. The reconstructed
baseline is 405a7d3 in the isolated clone. This is a source reconstruction,
and does not establish the installed version.

The routing worktree contains older versions of Desk, voice, MCP and server
files. The reconstructed baseline already includes the newer identity,
signed launch, routing and timeout behavior. Wholesale copying would regress
those paths. The original dirty voice checkout and its tests remain intact.
The tailnet voice host files match the baseline. No active Donut or Claude
files were changed. Session ownership cannot be proven from Git alone.

The latest observed Donut manifest assigns Jose runtime to Codex and Jose
intelligence to Claude. No Claude worktree integration was attempted without
an identified compatible source handoff.
