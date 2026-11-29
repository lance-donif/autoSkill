"""Publish all three platform archives together, after checking every temporary upload."""
from __future__ import annotations

import argparse
import hashlib
import importlib.util
import json
import os
import urllib.parse
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("legacy_publisher", ROOT / "scripts/publish-windows-release.py")
legacy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(legacy)
api = legacy.api
TARGETS = {
    "autoSkill-Windows-x64-Offline.zip": ("windows-x64", "python/python.exe"),
    "autoSkill-Linux-x64-Offline.zip": ("linux-x64", "python/bin/python3"),
    "autoSkill-Linux-arm64-Offline.zip": ("linux-arm64", "python/bin/python3"),
}


def verify_inventory(bundle: zipfile.ZipFile, version: str, metadata: dict[str, bytes]) -> dict[str, str]:
    """Reading each member to EOF checks its ZIP CRC as well as the manifest digest."""
    manifest = json.loads(bundle.read("package-manifest.json"))
    files = {item.filename for item in bundle.infolist() if not item.is_dir()}
    expected = manifest.get("files", {})
    if manifest.get("format") != 1 or manifest.get("version") != version or not isinstance(expected, dict):
        raise ValueError("Invalid program package manifest")
    if files - {"package-manifest.json"} != set(expected):
        raise ValueError("Incomplete program package inventory")
    for member in bundle.infolist():
        name = member.filename
        if name == "package-manifest.json":
            continue
        if name in metadata:
            actual = hashlib.sha256(metadata[name]).hexdigest()
        else:
            with bundle.open(member) as source:
                actual = hashlib.file_digest(source, "sha256").hexdigest()
        if not member.is_dir() and actual != expected[name]:
            raise ValueError("Program package digest mismatch: " + name)
    return expected


def _excluded_member(name: str) -> bool:
    """Exclude user data, Pages demo sources and retired updater code from the packages."""
    path = Path(name)
    retired = {"autoskill-upgrade.py", "autoskill/app/autoskill/upgrade.py", "autoskill/app/autoskill/server/upgrades.py"}
    pages = path.parts[:1] == ("preview",) or path.parts[:2] in (("autoskill", "preview"), ("scripts", "fixtures"))
    return ("workspace" in path.parts or ".local" in path.parts or name.startswith("/") or ".." in path.parts
            or pages or name == "scripts/build-pages-preview.py" or name in retired
            or path.parts[:1] == ("data",) or path.parts[:2] == ("autoskill", "data"))


def describe_archive(archive: Path, version: str) -> dict:
    target, interpreter = TARGETS[archive.name]
    prefix = f"autoskill/vendor/{target}/"
    required = {"package.json", "package-manifest.json", "cordis.patch.yml", "plugin/index.mjs", "autoskill/SKILL.md",
                "autoskill/offline-manifest.json", prefix + interpreter, prefix + "runtime-manifest.json"}
    required.add("autoskill/autoskill.cmd" if target.startswith("windows") else "setup-linux.sh")
    with zipfile.ZipFile(archive) as bundle:
        names = bundle.namelist()
        if len(names) != len(set(names)) or not required.issubset(names) or any(_excluded_member(name) for name in names):
            raise ValueError("Incorrect package layout or excluded files included: " + archive.name)
        try:
            metadata = {name: bundle.read(name) for name in ("package.json", "autoskill/offline-manifest.json")}
            verified = verify_inventory(bundle, version, metadata)
        except zipfile.BadZipFile as error:
            raise ValueError("ZIP CRC failure: " + archive.name) from error
        manifest = json.loads(metadata["autoskill/offline-manifest.json"])
        if manifest.get("autoskill") != version or json.loads(metadata["package.json"]).get("version") != version:
            raise ValueError("Archive version mismatch: " + archive.name)
        if target.startswith("linux") and manifest.get("target") != target:
            raise ValueError("Archive architecture mismatch: " + archive.name)
        ui_files = verify_ui_source(verified)
    with archive.open("rb") as stream:
        digest = hashlib.file_digest(stream, "sha256").hexdigest()
    return {**manifest, "target": target, "file": archive.name, "bytes": archive.stat().st_size, "sha256": digest, "ui_files": ui_files,
            "verification": {"mode": "archive-only", "functional_tests_run": False, "zip_crc_ok": True, "ui_source_verified": True}}


def verify_ui_source(verified: dict[str, str]) -> dict:
    """Check every shipped UI byte against the tag checkout, including the Apple-style dashboard."""
    source = ROOT / "skills/autoskill/app/ui"
    files = {"autoskill/app/ui/" + file.relative_to(source).as_posix(): file for file in source.rglob("*") if file.is_file()}
    actual = {name for name in verified if name.startswith("autoskill/app/ui/")}
    if actual != set(files):
        raise ValueError("UI file inventory differs from the release source")
    digests = {}
    for name, file in files.items():
        with file.open("rb") as source:
            digest = hashlib.file_digest(source, "sha256").hexdigest()
        if verified[name] != digest:
            raise ValueError("UI source digest mismatch: " + name)
        digests[name] = digest
    return digests


def checked_smoke(proof: Path, package: dict, version: str) -> dict:
    receipt = json.loads((proof / (package["target"] + "-smoke.json")).read_text(encoding="utf-8"))
    archive = receipt["release"]
    if (receipt["target"] != package["target"] or archive["archive_sha256"] != package["sha256"]
            or archive["zip_bytes"] != package["bytes"] or archive["tag"] != "v" + version
            or archive["uv_lock_sha256"] != package["uv_lock_sha256"]):
        raise ValueError("Native smoke receipt refers to a different ZIP: " + package["file"])
    if (archive["zip_crc_ok"] is not True or receipt["runtime_files_verified"] != package["runtime_files"]
            or receipt["python"] != package["python"] or receipt["browser_launch"] != {"playwright": "ok"}
            or receipt["captcha"] != "1234" or receipt["load"]["requests"] != 2
            or receipt["center"] != {"role": "center", "version": version} or not receipt["playwright"]["run_id"]
            or not receipt["knowledge"]["sha256"]):
        raise ValueError("Incomplete native package verification: " + package["target"])
    return receipt


def publish(files: list[tuple[Path, dict]], notes: str, tag: str, commit: str) -> tuple[dict, list[dict]]:
    releases = api("GET", "/releases?per_page=100")
    release = next((r for r in releases if r["tag_name"] == tag), None)
    if release is None:
        tag_ref = urllib.parse.quote("refs/tags/" + tag, safe="")
        if api("GET", "/commits/" + tag_ref)["sha"] != commit:
            raise ValueError("Release tag differs from the packaged source commit")
        release = api("POST", "/releases", {"tag_name": tag,
                      "name": "autoSkill " + tag, "body": notes, "draft": True})
    old = api("GET", f"/releases/{release['id']}/assets")
    uploaded = []
    for path, local in files:
        temporary = path.name + "." + os.environ.get("GITHUB_RUN_ID", "new") + ".upload"
        for asset in old:
            if asset["name"] == temporary:
                api("DELETE", f"/releases/assets/{asset['id']}")
        with path.open("rb") as stream:
            item = api("POST", release["upload_url"].split("{")[0] + "?name=" + urllib.parse.quote(temporary), binary=stream)
        item["name"] = temporary
        checked = api("GET", f"/releases/assets/{item['id']}")
        if checked["size"] != local["bytes"] or checked.get("digest") != "sha256:" + local["sha256"]:
            raise ValueError("Uploaded size/digest mismatch; prior final assets retained: " + path.name)
        uploaded.append((item, local))
    return legacy.replace_assets(release, old, uploaded, {"name": "autoSkill " + tag, "body": notes,
                                 "draft": False, "prerelease": False, "make_latest": "true"}, request=api)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("build", "proof", "result"):
        parser.add_argument("--" + name, type=Path, required=True)
    args = parser.parse_args()
    tag, commit = os.environ["RELEASE_TAG"], os.environ["RELEASE_COMMIT"]
    version = json.loads((ROOT / "package.json").read_text())["version"]
    if tag != "v" + version:
        raise ValueError("Release tag must match package.json version")
    archives = list(args.build.rglob("*.zip"))
    if len(archives) != len(TARGETS) or {p.name for p in archives} != set(TARGETS):
        raise ValueError("Exactly one Windows x64, Linux x64 and Linux ARM64 archive is required")
    archives.sort(key=lambda p: list(TARGETS).index(p.name))
    packages = [describe_archive(p, version) for p in archives]
    args.proof.mkdir(parents=True, exist_ok=True)
    lock_digest = hashlib.sha256((ROOT / "uv.lock").read_bytes()).hexdigest()
    for package in packages:
        if package.get("uv_lock_sha256") != lock_digest or any(wheel["name"].lower() == "selenium" for wheel in package["wheels"]):
            raise ValueError("Unexpected wheel inventory: " + package["file"])
    receipts = [checked_smoke(args.proof, package, version) for package in packages]
    for package, receipt in zip(packages, receipts):
        package["verification"].update(mode="native-offline-smoke", functional_tests_run=True,
                                       runtime_files_verified=receipt["runtime_files_verified"])
    proof_file = args.proof / "offline-verification.json"
    proof_file.write_text(json.dumps(receipts, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    proof_data = {"file": proof_file.name, "bytes": proof_file.stat().st_size,
                  "sha256": hashlib.sha256(proof_file.read_bytes()).hexdigest()}
    checksum = args.proof / "SHA256SUMS.txt"
    checksum.write_text("".join(p["sha256"] + "  " + p["file"] + "\n" for p in packages), encoding="ascii")
    checksum_data = {"file": checksum.name, "bytes": checksum.stat().st_size, "sha256": hashlib.sha256(checksum.read_bytes()).hexdigest()}
    files = [*zip(archives, packages), (proof_file, proof_data), (checksum, checksum_data)]
    (args.proof / "archive-check.json").write_text(json.dumps(packages, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    notes_file = ROOT / "docs" / "releases" / f"{tag}.md"
    highlights = notes_file.read_text(encoding="utf-8").strip() + "\n\n" if notes_file.is_file() else ""
    notes = (f"## autoSkill {tag}\n\n提供 3 个按操作系统和 CPU 划分的安装包，另附校验清单和三平台验收记录。\n\n"
             "| 安装包 | 用途 |\n| --- | --- |\n"
             "| autoSkill-Windows-x64-Offline.zip | Windows 10/11 Intel/AMD x64 |\n"
             "| autoSkill-Linux-x64-Offline.zip | Linux x86_64 |\n"
             "| autoSkill-Linux-arm64-Offline.zip | Linux ARM64 / 统信 UOS ARM64（鲲鹏、飞腾等） |\n\n"
             "各包均包含原生 Python、Chrome for Testing、agent-browser、Playwright、ONNX 验证码和 Locust 压测运行时。"
             "解压根目录可作为 DSH 的本地插件目录。Linux / UOS 先运行 `sh setup-linux.sh`，详见包内 docs/Linux-DSH.md。\n\n"
             "Linux / UOS 需要 glibc >= 2.28 和浏览器依赖的系统共享库。旧版 UOS 可通过 setup-linux.sh 指定系统 Chromium。"
             "本次 ARM64 验收使用 Ubuntu 24.04 原生运行器，统信 UOS 真机待验收。DSH 宿主需 Node >= 24.9。\n\n"
             f"{highlights}"
             "## 数据与更新\n\n"
             "程序与数据目录分离：升级只替换程序并重新加载 DSH 插件，继续使用原外置数据目录；本发布包不包含用户数据或模型密钥。"
             "知识、用例、报告及版本来源按项目归档，旧证据保留原字节。项目分享包携带项目报告附件，完整运行历史、截图、凭据和登录态使用 `autoskill data export` 备份。"
             "首次从旧 workspace 迁入时使用内置数据管理或 `data import` 复制到空目录，不覆盖或合并已有目录。\n\n"
             "## 发布校验\n\n"
             "三个包均检查 ZIP CRC、逐文件 SHA-256 和界面源码。解包后实测 Playwright 回放、报告恢复、ONNX 验证码、Locust 压测和执行中心启动。"
             "可用附件 `SHA256SUMS.txt` 核对下载内容。\n\n"
             f"源码提交：`{commit}`\n\n| 附件 | 字节 | SHA-256 |\n| --- | ---: | --- |\n" +
             "".join(f"| {p['file']} | {p['bytes']:,} | `{p['sha256']}` |\n" for p in packages))
    release, finals = publish(files, notes, tag, commit)
    for package, uploaded in zip(packages, finals):
        package.update(asset_id=uploaded["id"], download_url=uploaded["browser_download_url"])
        package["verification"]["uploaded_digest_verified"] = True
    verification = {"mode": "native-offline-smoke", "functional_tests_run": True, "zip_crc_ok": True, "uploaded_digest_verified": True}
    result = {**packages[0], "packages": packages, "package_count": len(packages), "tag": tag, "built_from_commit": commit,
              "release_id": release["id"], "release_url": release["html_url"], "verification": verification,
              "checksum_asset": {**checksum_data, "asset_id": finals[-1]["id"], "download_url": finals[-1]["browser_download_url"]},
              "verification_asset": {**proof_data, "asset_id": finals[-2]["id"], "download_url": finals[-2]["browser_download_url"]},
              "real_dsh_agent_sandbox_verified": False, "uos_hardware_verified": False}
    (args.proof / "upload-check.json").write_text(json.dumps(finals, indent=2) + "\n", encoding="utf-8")
    args.result.mkdir(parents=True, exist_ok=True)
    (args.result / "offline-package.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"release": release["html_url"], "packages": len(packages)}))


if __name__ == "__main__":
    main()
