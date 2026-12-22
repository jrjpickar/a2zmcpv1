"""Write the browser setting that lets the call page, inside HighLevel, reach the voice Mac over Tailscale.

It marks only the voice Mac's own Tailscale address, port 443, as public. Chrome and Edge 146 or later.
Usage: python3 browser-setting.py <output folder> <tailscale IPv4> <tailscale IPv6>
"""
import ipaddress
import plistlib
import sys
import uuid
from pathlib import Path

NAME = "LocalNetworkAccessIpAddressSpaceOverrides"


def main():
    out, v4, v6 = Path(sys.argv[1]), ipaddress.IPv4Address(sys.argv[2]), ipaddress.IPv6Address(sys.argv[3])
    if v4 not in ipaddress.ip_network("100.64.0.0/10") or v6 not in ipaddress.ip_network("fd7a:115c:a1e0::/48"):
        raise SystemExit("These are not Tailscale addresses.")
    values = [f"{v4}:443=public", f"[{v6}]:443=public"]
    out.mkdir(parents=True, exist_ok=True)

    def payload(kind, name, **more):
        return {"PayloadType": kind, "PayloadVersion": 1, "PayloadIdentifier": "net.a2z.jose-voice." + name,
                "PayloadUUID": str(uuid.uuid5(uuid.NAMESPACE_DNS, "net.a2z.jose-voice." + name)).upper(), "PayloadDisplayName": "Jose voice", **more}

    profile = payload("Configuration", "profile", PayloadScope="System", PayloadContent=[
        payload("com.google.Chrome", "chrome", **{NAME: values}), payload("com.microsoft.Edge", "edge", **{NAME: values})])
    (out / "Jose-Voice-Mac.mobileconfig").write_bytes(plistlib.dumps(profile))
    lines = ["Windows Registry Editor Version 5.00", ""]
    for browser in ["Google\\Chrome", "Microsoft\\Edge"]:
        lines += [f"[HKEY_LOCAL_MACHINE\\SOFTWARE\\Policies\\{browser}\\{NAME}]"] + [f'"{i}"="{value}"' for i, value in enumerate(values, 1)] + [""]
    (out / "Jose-Voice-Windows.reg").write_text("\r\n".join(lines), encoding="utf-16", newline="")


main()
