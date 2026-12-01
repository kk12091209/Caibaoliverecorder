"""Collect completed native release QA into macos-build.json before signing."""
import argparse
import hashlib
import json
import re
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path


def require(condition, message):
    if not condition:
        raise ValueError(message)


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def digest(stream):
    sha = hashlib.sha256()
    for chunk in iter(lambda: stream.read(1024 * 1024), b""):
        sha.update(chunk)
    return sha.hexdigest()


def test_log(path, revision):
    lines = path.read_text(encoding="utf-8-sig").splitlines()
    require(lines and lines[0] == "Source commit: " + revision, f"Wrong test source in {path}")
    return "\n".join(lines[1:])


def collect(args):
    bundle = read_json(args.manifest)
    archives = read_json(args.qa / "macos-archives.json")
    source = read_json(args.qa / "macos-source-audit.json")
    window = read_json(args.qa / "macos-native-window.json")
    version, build = bundle["version"], bundle["buildRevision"]
    revision = source["gitCommit"]
    require(re.fullmatch("[a-f0-9]{40}", revision) and revision in source["cliVersion"], "Core build source mismatch")
    require((source["appVersion"], source["buildRevision"]) == (version, build), "Bundle version mismatch")
    require(source["codesignDeepStrict"] is True and source["sourceMismatches"] == [] and
            source["trackedServerSharedFilesVerified"] > 0, "Packaged source checks failed")
    files = {row["path"]: row for row in bundle["files"]}
    require(source["signedManifestFilesVerified"] == archives["bundleFiles"] == len(files) > 0 and
            bundle["architecture"] == "arm64", "Archive file counts or architecture differ")
    checks = {key: archives[key] for key in ("dmgManifest", "zipManifest", "signatureVerification", "runtimeEntitlements")}
    require(all(value == "passed" for value in checks.values()), "Archive verification failed")
    require(window["nativeExitCode"] == window["nativeQuitRequest"] == 0 and window["backendExited"] is True and
            window["desktopServiceDescriptorGone"] is True and window["verifiedHttpStatus"] and
            all(status == 200 for status in window["verifiedHttpStatus"]), "Native window QA failed")

    base = f"Caibo-{version}-macos-arm64"
    assets = {}
    for ext in ("dmg", "zip"):
        asset = args.assets / f"{base}.{ext}"
        with asset.open("rb") as stream:
            assets[asset.name] = {"bytes": asset.stat().st_size, "sha256": digest(stream)}
        require(assets[asset.name] == archives["assets"][asset.name], f"Archived package changed: {asset.name}")
    # Match the signed bundle used for window QA to the verified release ZIP.
    # ditto on some macOS versions stores its non-ASCII prefix without a UTF-8 flag.
    core = "Contents/Resources/runtime/recorder/BililiveRecorder.Core.dll"
    require(files[core]["sha256"] == source["coreSha256"], "Tested recorder differs from bundle manifest")
    with zipfile.ZipFile(args.assets / f"{base}.zip") as archive:
        for name in (core, "Contents/MacOS/CaiboDesktop", "Contents/_CodeSignature/CodeResources"):
            entries = [n for n in archive.namelist() if n.partition("/")[0].endswith(".app") and n.partition("/")[2] == name]
            require(len(entries) == 1, f"Missing or duplicate archived file: {name}")
            with archive.open(entries[0]) as packed, (Path(window["bundle"]) / name).open("rb") as tested:
                require(digest(packed) == digest(tested) == files[name]["sha256"], f"Native QA bundle mismatch: {name}")
    checks.update(nativeWindowStartupShutdown="passed", packagedSourceAudit="passed")

    editor = test_log(args.node_log, revision)
    totals = dict(re.findall(r"^[ℹ#]\s+(tests|pass|fail|cancelled|skipped|todo)\s+(\d+)\s*$", editor, re.M))
    counts = {key: int(totals[key]) for key in ("tests", "pass", "fail", "cancelled", "skipped", "todo")}
    require(counts["pass"] > 0 and counts["fail"] == counts["cancelled"] == 0 and
            counts["tests"] == counts["pass"] + counts["skipped"] + counts["todo"], "Node tests failed or incomplete")
    core_log = test_log(args.dotnet_log, revision)
    require(str(args.trx.resolve()) in core_log, "The .NET test log does not identify this TRX result")
    trx = ET.parse(args.trx)
    unit = trx.find(".//{*}UnitTest")
    require(unit is not None and unit.get("storage", "").lower().endswith("bililiverecorder.core.unittests.dll"),
            "Expected a recorder core unit test run")
    summary = trx.find(".//{*}ResultSummary")
    require(summary is not None and summary.get("outcome") in ("Passed", "Completed"), "Recorder test run failed")
    counters = summary.find("{*}Counters").attrib
    passed, total = int(counters["passed"]), int(counters["total"])
    require(total >= passed > 0 and int(counters["executed"]) == passed and int(counters["failed"]) == 0,
            "Recorder tests failed or incomplete")
    return {"version": version, "buildRevision": build, "buildId": f"{version}-r{build}",
            "applicationSourceRevision": revision, "releaseRevision": revision,
            "architecture": bundle["architecture"], "signing": bundle["signing"], "notarized": bundle["notarized"],
            "nodeTests": {"passed": counts["pass"], "failed": 0, "skipped": counts["skipped"], "sourceRevision": revision},
            "coreTests": {"passed": passed, "failed": 0, "skipped": total - passed, "sourceRevision": revision},
            "localChecks": checks, "assets": assets}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ("assets", "qa", "manifest", "node_log", "dotnet_log", "trx", "output"):
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    report = collect(args)
    with args.output.open("x", encoding="utf-8") as stream:
        stream.write(json.dumps(report, indent=2, ensure_ascii=False) + "\n")
