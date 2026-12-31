"""Run full tests and native checks on a Mac release candidate; retain its receipts."""
import argparse
import hashlib
import json
import os
import plistlib
import re
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

sys.dont_write_bytecode = True
from macos_release_window import check_window


def require(ok, message):
    if not ok:
        raise ValueError(message)


def read_json(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def write_report(path, data):
    with path.open("x", encoding="utf-8") as stream:
        json.dump(data, stream, ensure_ascii=False, indent=2)
        stream.write("\n")


def sha256(path):
    h = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def revision_of(repo):
    changed = subprocess.check_output(["git", "status", "--porcelain"], cwd=repo)
    require(not changed, "Run release QA in a clean checkout with the QA directory outside tracked sources")
    return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()


def full_tests(repo, qa, revision):
    editor = repo / "live-editor"
    tests = sorted(editor.glob("test/*.test.js"))
    require(tests, "No editor tests found")
    project = repo / "test/BililiveRecorder.Core.UnitTests/BililiveRecorder.Core.UnitTests.csproj"
    trx = qa / "core.trx"
    tasks = [
        # Media encoders and native Swift test helpers share the release Mac.
        (editor, qa / "node.log", ["node", "--test", "--test-concurrency=2", "--test-reporter=spec", *tests]),
        (repo, qa / "core.log", ["dotnet", "test", project, "-c", "Release", "-f", "net8.0", "--no-restore",
                                 "--logger", "trx;LogFileName=core.trx", "--results-directory", qa]),
    ]
    for cwd, log, command in tasks:
        with log.open("x", encoding="utf-8") as stream:
            stream.write("Source commit: " + revision + "\n")
            stream.flush()
            subprocess.run(command, cwd=cwd, check=True, stdout=stream, stderr=subprocess.STDOUT)

    node = qa / "node.log"
    summary = dict(re.findall(r"^ℹ\s+(tests|pass|fail|skipped|cancelled|todo)\s+(\d+)\s*$", node.read_text(), re.M))
    counts = {key: int(summary[key]) for key in ("tests", "pass", "fail", "skipped", "cancelled", "todo")}
    require(counts["pass"] > 0 and counts["fail"] == counts["cancelled"] == 0 and
            counts["tests"] == counts["pass"] + counts["skipped"] + counts["todo"], "Incomplete editor test run")
    result = ET.parse(trx).find(".//{*}ResultSummary")
    require(result is not None and result.get("outcome") in ("Completed", "Passed"), "Incomplete recorder test run")
    counters = result.find("{*}Counters").attrib
    passed, total = int(counters["passed"]), int(counters["total"])
    require(total >= passed > 0 and int(counters["executed"]) == passed and int(counters["failed"]) == 0,
            "Recorder tests failed")
    return {
        "fullRegression": {"sourceRevision": revision, "editorFiles": len(tests), "coreProject": project.stem,
                           "editorLogSha256": sha256(node), "coreTrxSha256": sha256(trx)},
        "nodeTests": {"passed": counts["pass"], "failed": 0, "skipped": counts["skipped"], "sourceRevision": revision},
        "coreTests": {"passed": passed, "failed": 0, "skipped": total - passed, "sourceRevision": revision},
    }


def verify_bundle(app, files, entitlements):
    actual = {p.relative_to(app).as_posix(): p for p in app.rglob("*") if p.is_file()}
    require(actual.keys() == files.keys(), f"Packaged files differ from manifest in {app}")
    for name, path in actual.items():
        entry = files[name]
        require(path.stat().st_size == entry["bytes"] and sha256(path) == entry["sha256"], name)
    subprocess.run(["/usr/bin/codesign", "--verify", "--deep", "--strict", app], check=True)
    require(not (app / "Contents/Resources/runtime/recorder").exists(), "Unexpected legacy recorder runtime")
    require("Contents/Resources/live-editor/server/bili-capture-worker.js" in actual, "Capture process missing")
    for binary in ("node/node",):
        raw = subprocess.check_output(["/usr/bin/codesign", "-d", "--entitlements", ":-",
                                       app / "Contents/Resources/runtime" / binary])
        require(plistlib.loads(raw) == entitlements, f"Runtime entitlements differ: {binary}")


def verify_beta_power_test(app):
    contents = app / "Contents"
    info = plistlib.loads((contents / "Info.plist").read_bytes())
    pilot = contents / "Resources/runtime/power-test"
    components = {"CaiboPowerTestScriptSHA256": "macos-closed-lid-pilot.sh",
                  "CaiboPowerTestToolSHA256": "CaiboPowerPilot"}
    for key, name in components.items():
        require(info.get(key) == sha256(pilot / name), f"Invalid power test resource: {name}")
    subprocess.run(["/bin/bash", "-n", pilot / components["CaiboPowerTestScriptSHA256"]], check=True)
    binary = pilot / components["CaiboPowerTestToolSHA256"]
    subprocess.run(["/usr/bin/codesign", "--verify", "--strict", binary], check=True)
    unprivileged = subprocess.run([binary], capture_output=True, timeout=5)
    require(unprivileged.returncode == 77, "Guard did not refuse an unprivileged launch")
    sample = subprocess.check_output([binary, "--preflight"], text=True, timeout=5)
    require("thermal=" in sample and "disabled=" in sample, "Guard read-only preflight did not respond")


def release_report(repo, output, qa):
    revision = revision_of(repo)
    info = read_json(repo / "live-editor/package.json")
    require(info["recorderRuntime"]["engine"] == "caibo", "Unexpected recording engine")
    version, build = info["version"], info["buildRevision"]
    manifest = read_json(output / "manifest.json")
    require((manifest["version"], manifest["buildRevision"], manifest["architecture"]) == (version, build, "arm64"),
            "Source and packaged manifest differ")
    files = {entry["path"]: entry for entry in manifest["files"]}
    require(len(files) == len(manifest["files"]) > 0, "Incomplete or duplicate manifest entries")
    entitlements = plistlib.loads((repo / "live-editor/desktop-macos/entitlements.plist").read_bytes())
    archives = [output / f"Caibo-{version}-macos-arm64.{ext}" for ext in ("zip", "dmg")]
    def receipts():
        return {p.name: {"bytes": p.stat().st_size, "sha256": sha256(p)} for p in archives}
    qa.mkdir(mode=0o700, parents=True, exist_ok=False)
    assets = receipts()
    tests = full_tests(repo, qa, revision)
    with tempfile.TemporaryDirectory(dir=qa, prefix="native-") as temporary:
        stage = Path(temporary)
        bundle_name = "菜播·录包机.app"
        unpacked = stage / "zip"
        subprocess.run(["/usr/bin/ditto", "-x", "-k", archives[0], unpacked], check=True)
        app = unpacked / bundle_name
        verify_bundle(app, files, entitlements)
        beta = info.get("releaseChannel") == "beta" and manifest["signing"] == "ad-hoc"
        if beta:
            verify_beta_power_test(app)
        mount = stage / "dmg"
        mount.mkdir()
        subprocess.run(["/usr/bin/hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", mount, archives[1]], check=True)
        try:
            verify_bundle(mount / bundle_name, files, entitlements)
            if beta:
                verify_beta_power_test(mount / bundle_name)
        finally:
            subprocess.run(["/usr/bin/hdiutil", "detach", mount], check=True)
        resources = app / "Contents/Resources"
        names = subprocess.check_output(["git", "ls-files", "--error-unmatch", "-z", "--", "live-editor/server",
                                         "live-editor/shared", "live-editor/package.json",
                                         "shared/recording-policy.mjs"], cwd=repo).decode().split("\0")
        for name in filter(None, names):
            require((resources / name).read_bytes() == (repo / name).read_bytes(), f"Packaged source differs: {name}")
        # Verify the signed worker using the archive's own Node, including
        # migration from both historical formats and editor reattachment.
        bundled_node = resources / "runtime/node/node"
        with (qa / "config-upgrade.log").open("x", encoding="utf-8") as log:
            for args in (["--test", "test/core-config-upgrade.test.js", "test/bili-capture-process.test.js"],
                         ["scripts/verify-capture-package.mjs", resources]):
                subprocess.run([bundled_node, *args], cwd=repo / "live-editor", check=True,
                               stdout=log, stderr=subprocess.STDOUT)
        native = check_window(app, stage, qa)
    require(revision_of(repo) == revision and receipts() == assets, "Candidate changed while being tested")
    checks = dict.fromkeys(("dmgManifest", "zipManifest", "signatureVerification", "runtimeEntitlements",
                            "packagedSourceAudit", "nativeWindowStartupShutdown"), "passed")
    checks["packagedCapture"] = "passed"
    if beta:
        checks["betaPowerTestBundle"] = "passed"
    write_report(qa / "macos-native-window.json", native)
    write_report(qa / "macos-archives.json", {"bundleFiles": len(files), "assets": assets,
                 **{key: checks[key] for key in ("dmgManifest", "zipManifest", "signatureVerification", "runtimeEntitlements")}})
    write_report(qa / "macos-source-audit.json", {"gitCommit": revision, "recorderEngine": "caibo", "packagedCapture": "passed",
                 "signedManifestFilesVerified": len(files), "sourceFilesVerified": len(names)-1})
    return {"version": version, "recorderEngine": "caibo", "buildRevision": build, "buildId": f"{version}-r{build}",
            "applicationSourceRevision": revision, "releaseRevision": revision, "architecture": "arm64",
            "signing": manifest["signing"], "notarized": manifest["notarized"], **tests, "localChecks": checks, "assets": assets}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("assets", type=Path, help="build-macos.sh output containing manifest.json, ZIP and DMG")
    parser.add_argument("qa", type=Path, help="new QA directory for full test logs and macos-build.json")
    parser.add_argument("--source", type=Path, default=Path(__file__).resolve().parents[2], help="clean candidate checkout")
    args = parser.parse_args()
    report = release_report(args.source.resolve(), args.assets.resolve(), args.qa.resolve())
    write_report(args.qa / "macos-build.json", report)
