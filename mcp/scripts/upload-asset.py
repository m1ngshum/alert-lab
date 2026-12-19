"""Upload one public review asset using a short-lived scoped session on stdin.

Stdout is a machine-only API response containing a completion token. The caller
must pipe it directly to the Worker upload, never display or persist it.
"""
import argparse
import base64
import json
import sys
import termios
import urllib.request
import uuid
from pathlib import Path

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise ValueError("Asset upload redirects are not allowed.")


parser = argparse.ArgumentParser()
parser.add_argument("--account", required=True)
parser.add_argument("--file", type=Path, required=True)
parser.add_argument("--hash", required=True)
parser.add_argument("--content-type", choices=("video/mp4", "text/plain"), default="video/mp4")
args = parser.parse_args()
if not args.file.is_file() or args.file.stat().st_size > 25 * 1024 * 1024:
    raise SystemExit("Expected a public asset of at most 25 MiB.")
original = None
try:
    if sys.stdin.isatty():
        original = termios.tcgetattr(sys.stdin)
        settings = original.copy()
        settings[3] &= ~termios.ECHO
        termios.tcsetattr(sys.stdin, termios.TCSANOW, settings)
    token = sys.stdin.readline().strip()
    if not token or any(char.isspace() for char in token):
        raise ValueError("Missing scoped upload session.")
    boundary = "asset-" + uuid.uuid4().hex
    content = base64.b64encode(args.file.read_bytes())
    body = (f'--{boundary}\r\nContent-Disposition: form-data; name="{args.hash}"; filename="{args.hash}"\r\n'
            f'Content-Type: {args.content_type}\r\n\r\n').encode() + content + f"\r\n--{boundary}--\r\n".encode()
    request = urllib.request.Request(
        f"https://api.cloudflare.com/client/v4/accounts/{args.account}/workers/assets/upload?base64=true",
        data=body, method="POST", headers={"Authorization": "Bearer " + token,
        "Content-Type": "multipart/form-data; boundary=" + boundary})
    with urllib.request.build_opener(NoRedirect()).open(request, timeout=60) as response:
        result = json.load(response)
    if not result.get("success") or not result.get("result", {}).get("jwt"):
        raise ValueError("Asset upload did not return a completion session.")
    print(json.dumps({"completion": result["result"]["jwt"]}))
except Exception:
    print("Asset upload failed; no session values displayed.", file=sys.stderr)
    raise SystemExit(1)
finally:
    if original is not None:
        termios.tcsetattr(sys.stdin, termios.TCSANOW, original)
