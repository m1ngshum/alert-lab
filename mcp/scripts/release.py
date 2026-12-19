"""Build and verify a private, offline MCP release bundle."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess

ROOT = Path(__file__).resolve().parents[1]
FILES = ("worker.js", "build.json", "package-lock.json", "plugin.zip")
ASSETS = {
    "staging": ("/reviewer-walkthrough.mp4", "video/mp4"),
    "production": ("/.well-known/openai-apps-challenge", "text/plain"),
}


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def read_file(path, label, limit=None):
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"Expected a regular file for {label}.")
    if limit is not None and not 0 < path.stat().st_size <= limit:
        raise ValueError(f"{label} must be nonempty and at most 25 MiB.")
    data = path.read_bytes()
    if not data or (limit is not None and len(data) > limit):
        raise ValueError(f"Invalid size for {label}.")
    return data


def asset_identity(target, path, expected):
    url, content_type = ASSETS[target]
    data = read_file(path, f"{target} asset", 25 * 1024 * 1024)
    digest = sha256(data)
    if digest != expected:
        raise ValueError(f"{target} asset SHA256 mismatch.")
    return {"path": url, "contentType": content_type, "bytes": len(data), "sha256": digest}


def capture(args):
    def git(*command):
        return subprocess.check_output(["git", *command], cwd=ROOT, text=True).strip()

    def check_source():
        if git("rev-parse", "HEAD") != args.commit:
            raise ValueError("HEAD differs from the expected source commit.")
        if git("status", "--porcelain", "--untracked-files=all"):
            raise ValueError("Release requires a clean checkout.")

    check_source()
    manifest = json.loads(read_file(ROOT / "package.json", "MCP package manifest"))
    if manifest["name"] != "alert-evidence-review":
        raise ValueError("Unexpected MCP package name.")
    pins = json.loads((ROOT.parent / "tools.lock.json").read_text())
    for tool in ("node", "npm"):
        actual = subprocess.check_output([tool, "--version"], cwd=ROOT, text=True).strip()
        expected = f"v{pins[tool]}" if tool == "node" else pins[tool]
        if actual != expected:
            raise ValueError(f"Expected {tool} {expected}, found {actual}.")

    if args.recording_sha256 == args.proof_sha256:
        raise ValueError("Staging and production assets must differ.")
    assets = {
        "staging": asset_identity("staging", args.recording, args.recording_sha256),
        "production": asset_identity("production", args.proof, args.proof_sha256),
    }
    version = json.loads(read_file(ROOT / "plugin/plugin.json", "plugin manifest"))["version"]
    if not re.fullmatch(r"[0-9A-Za-z.+-]+", version):
        raise ValueError("Invalid plugin version.")
    dist = ROOT / "dist"
    archive = dist / f"alert-evidence-review-{version}.zip"
    for path in (dist, dist / "worker.js", dist / "build.json", archive, ROOT / "review/cases.json"):
        if path.is_symlink():
            raise ValueError("Build outputs must not be symlinks.")

    results = ROOT / "results"
    if results.is_symlink():
        raise ValueError("Release results directory must not be a symlink.")
    results.mkdir(exist_ok=True)
    bundle = results / args.name
    receipt_path = results / f"{args.name}.receipt.json"
    lock = results / ".release-build"
    lock.mkdir()
    try:
        if receipt_path.exists() or receipt_path.is_symlink():
            raise ValueError("Release receipt already exists.")
        bundle.mkdir()
        for command in (
            ("ci", "--offline", "--ignore-scripts", "--no-audit", "--no-fund", "--include=dev"),
            ("run", "build"),
            ("run", "package"),
        ):
            subprocess.run(["npm", *command], cwd=ROOT, check=True)
        check_source()
        paths = (dist / "worker.js", dist / "build.json", ROOT / "package-lock.json", archive)
        payloads = {name: read_file(path, name) for name, path in zip(FILES, paths)}
        worker = payloads["worker.js"]
        build = json.loads(payloads["build.json"])
        source = build["sourceRevision"]
        policy = build["policyVersion"]
        if (not re.fullmatch(args.commit + r"\+sha256:[0-9a-f]{64}", source)
                or source.encode() not in worker or build["bytes"] != len(worker)):
            raise ValueError("Worker and build metadata disagree with the expected source.")
        if not isinstance(policy, str) or not policy.strip():
            raise ValueError("Build metadata lacks an expected policy version.")
        files = {}
        for name, data in payloads.items():
            (bundle / name).write_bytes(data)
            files[name] = {"bytes": len(data), "sha256": sha256(data)}
        receipt = {
            "schema": 1, "sourceRevision": source, "policyVersion": policy, "pluginVersion": version,
            "toolchain": {tool: pins[tool] for tool in ("node", "npm")},
            "files": files, "assets": assets,
        }
        data = (json.dumps(receipt, indent=2) + "\n").encode()
        with receipt_path.open("xb") as output:
            output.write(data)
        print(json.dumps({"bundle": str(bundle), "receipt": str(receipt_path),
                          "receiptSha256": sha256(data), **receipt}))
    finally:
        lock.rmdir()


def verify(args):
    if args.bundle.is_symlink() or not args.bundle.is_dir():
        raise ValueError("Expected a regular release bundle directory.")
    if args.receipt.resolve().is_relative_to(args.bundle.resolve()):
        raise ValueError("Keep the trusted receipt outside the bundle.")
    data = read_file(args.receipt, "trusted receipt")
    if sha256(data) != args.receipt_sha256:
        raise ValueError("Trusted receipt SHA256 mismatch.")
    receipt = json.loads(data)
    if not isinstance(receipt, dict):
        raise ValueError("Unexpected receipt schema.")
    policy = receipt.get("policyVersion")
    if (type(receipt.get("schema")) is not int or receipt["schema"] != 1
            or not re.fullmatch(args.commit + r"\+sha256:[0-9a-f]{64}", receipt["sourceRevision"])
            or not isinstance(policy, str) or not policy.strip()
            or set(receipt["files"]) != set(FILES)
            or set(receipt["assets"]) != set(ASSETS)):
        raise ValueError("Unexpected receipt schema or source revision.")
    if {path.name for path in args.bundle.iterdir()} != set(FILES):
        raise ValueError("Bundle file set mismatch.")
    for name in FILES:
        data = read_file(args.bundle / name, name)
        if receipt["files"][name] != {"bytes": len(data), "sha256": sha256(data)}:
            raise ValueError(f"{name} identity mismatch.")
    expected = receipt["assets"][args.target]
    asset = asset_identity(args.target, args.asset, expected["sha256"])
    if asset != expected:
        raise ValueError(f"{args.target} asset metadata mismatch.")
    print(json.dumps({"target": args.target, "sourceRevision": receipt["sourceRevision"], "policyVersion": policy,
                      "pluginVersion": receipt["pluginVersion"], "asset": asset,
                      "workerSha256": receipt["files"]["worker.js"]["sha256"],
                      "receiptSha256": args.receipt_sha256}))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    build = commands.add_parser("build", help="Build once and retain the bundle and receipt.")
    build.add_argument("name", help="New release name under results/")
    for asset in ("recording", "proof"):
        build.add_argument(f"--{asset}", type=Path, required=True)
        build.add_argument(f"--{asset}-sha256", required=True)
    check = commands.add_parser("verify", help="Verify retained artifacts without building.")
    check.add_argument("target", choices=ASSETS)
    check.add_argument("bundle", type=Path)
    check.add_argument("receipt", type=Path)
    check.add_argument("--asset", type=Path, required=True)
    check.add_argument("--receipt-sha256", required=True)
    for command in (build, check):
        command.add_argument("--commit", required=True, help="Full expected Git commit SHA")
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9a-f]{40}", args.commit):
        parser.error("Expected a full lowercase Git commit SHA.")
    for key, value in vars(args).items():
        if key.endswith("_sha256") and not re.fullmatch(r"[0-9a-f]{64}", value):
            parser.error(f"Expected a lowercase SHA256 for {key}.")
    try:
        if args.command == "build":
            if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]*", args.name):
                parser.error("Use letters, digits, underscores or dashes in a release name.")
            os.umask(0o077)
            capture(args)
        else:
            verify(args)
    except (OSError, ValueError, KeyError, TypeError, subprocess.CalledProcessError) as error:
        parser.exit(1, f"Release stopped: {error}\n")


if __name__ == "__main__":
    main()
