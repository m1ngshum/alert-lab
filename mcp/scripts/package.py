"""Build an allowlisted portable plugin ZIP; exclude service code and receipts."""
import hashlib
import json
from pathlib import Path
from zipfile import ZipFile, ZipInfo, ZIP_DEFLATED

root = Path(__file__).resolve().parents[1]
package = root / "plugin"
members = ["plugin.json", "mcp.json", "LICENSE", "assets/icon.svg",
           "skills/alert-evidence-review/SKILL.md",
           "skills/alert-evidence-review/references/example.json"]
manifest = json.loads((package / "plugin.json").read_text())
review = json.loads((root / "review/cases.json").read_text())
def review_case(item):
    result = {key: value for key, value in item.items()
              if key in {"description", "prompt", "tools_triggered", "expected_behavior"}}
    if "input" in item:
        result["prompt"] += "\n\nSynthetic tool arguments:\n" + json.dumps(item["input"], separators=(",", ":"))
    return result

manifest["extensions"]["com.openai"].setdefault("review", {})["test_cases"] = {
    group: [review_case(item) for item in review[group]] for group in ("positive", "negative")
}
output = root / "dist" / f"alert-evidence-review-{manifest['version']}.zip"
output.parent.mkdir(exist_ok=True)
with ZipFile(output, "w", compression=ZIP_DEFLATED) as archive:
    for name in members:
        path = package / name
        if path.is_symlink() or not path.resolve().is_relative_to(package.resolve()):
            raise ValueError(f"Unsafe package source: {name}")
        content = (json.dumps(manifest, indent=2) + "\n").encode() if name == "plugin.json" else path.read_bytes()
        info = ZipInfo(name, (2026, 1, 1, 0, 0, 0))
        info.compress_type = ZIP_DEFLATED
        info.external_attr = 0o100644 << 16
        archive.writestr(info, content)
print(json.dumps({"archive": str(output), "files": len(members), "sha256": hashlib.sha256(output.read_bytes()).hexdigest(),
                  "portal_checks": "Not evaluated by the offline packager; see the release receipt and review record."}))
