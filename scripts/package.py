"""Collect the Windows release: the single-file EXE, the full portable ZIP with dependency notices and the source ZIP."""
import hashlib
import json
import re
import os
import shutil
import subprocess
import uuid
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
VERSION = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
DIST = ROOT / "dist"
ARCHIVE = ROOT / "release-archive"
STAGE = ROOT / "build" / "portable"
PAYLOAD = set()
CLIENT_LIBRARIES = ["Microsoft.Web.WebView2.Core.dll", "Microsoft.Web.WebView2.WinForms.dll", "WebView2Loader.dll"]
CLIENT_PACKAGES = ["nostr-tools", "@noble/curves", "@noble/hashes", "@noble/ciphers", "@scure/base", "@sapphi-red/web-noise-suppressor"]

def copy(src, dst):
    src, dst = Path(src), Path(dst)
    if dst.is_dir():
        dst = dst / src.name
    PAYLOAD.add(dst)
    if dst.is_file():
        dst.chmod(0o600)
    if not dst.is_file() or src.read_bytes() != dst.read_bytes():
        shutil.copyfile(src, dst)

def assemble():
    STAGE.mkdir(parents=True, exist_ok=True)
    for name in ["MeshTalk.exe", "MeshTalk.exe.config", *CLIENT_LIBRARIES]:
        copy(ROOT / "desktop/bin/Release/net48" / name, STAGE / name)
    bootstrap = ROOT/"desktop/vendor/MicrosoftEdgeWebview2Setup.exe"
    if hashlib.sha256(bootstrap.read_bytes()).hexdigest() != "32b9a5803be0d338b20f3faf9bd0932bead82320158c03d3807eddca081494b4":
        raise ValueError("WebView2 bootstrapper digest mismatch")
    copy(bootstrap, STAGE)
    (STAGE/"web").mkdir(exist_ok=True)
    for name in ["app.js","gate.js","rnnoise.js","rnnoise.wasm","index.html","style.css","theme-harbor.webp","theme-forest.webp","theme-sunset.webp","theme-synthwave.webp","theme-hangar.webp","theme-castle.webp"]:
        copy(ROOT/"build/web"/name, STAGE/"web"/name)
    for doc in sorted(ROOT.glob("*.md")):
        copy(doc, STAGE)
    (STAGE/"docs").mkdir(exist_ok=True)
    copy(ROOT/"docs/measurements.json", STAGE/"docs/measurements.json")
    notices = STAGE / "licenses"
    notices.mkdir(exist_ok=True)
    modules = ROOT / "node_modules"
    for package in CLIENT_PACKAGES:
        source = modules / package / "LICENSE"
        copy(source, notices / (package.replace("@", "").replace("/", "-") + ".txt"))
    nuget = Path(os.getenv("NUGET_PACKAGES", Path.home()/".nuget/packages"))/"microsoft.web.webview2/1.0.4370.26"
    for name in ["LICENSE.txt", "NOTICE.txt"]:
        copy(nuget/name, notices/("WebView2-"+name))

def add(z, path, name):
    info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
    info.compress_type = zipfile.ZIP_DEFLATED
    z.writestr(info, path.read_bytes(), compresslevel=9)

def compact_client(path):
    files = [STAGE / name for name in CLIENT_LIBRARIES]
    files.extend(f for f in PAYLOAD if f.parent == STAGE / "web")
    licenses = STAGE / "licenses"
    files.extend(licenses / (p.replace("@", "").replace("/", "-") + ".txt") for p in CLIENT_PACKAGES)
    files.extend(licenses / ("WebView2-" + name) for name in ["LICENSE.txt", "NOTICE.txt"])
    with zipfile.ZipFile(ROOT / "build/compact-client.zip", "w") as z:
        for f in sorted(files):
            add(z, f, f.relative_to(STAGE).as_posix())
    subprocess.run(["dotnet", "build", "desktop/MeshTalk.csproj", "-c", "Release",
                    "--no-restore", "-p:Compact=true"], cwd=ROOT, check=True)
    exe = ROOT / "desktop/bin/Compact/net48/MeshTalk.exe"
    data = exe.read_bytes()
    if len(data) >= 1_000_000:
        raise ValueError("Compact client must be smaller than 1,000,000 bytes")
    if not path.is_file() or path.read_bytes() != data:
        temporary = path.with_suffix("." + uuid.uuid4().hex + ".tmp")
        try:
            temporary.write_bytes(data)
            temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)

def retain_releases():
    versions = {}
    pattern = re.compile(r"(?:Mira|MeshTalk)-(\d+\.\d+\.\d+)-(source\.zip|win-x64-portable\.(?:exe|zip))")
    for path in DIST.iterdir():
        match = pattern.fullmatch(path.name)
        if match and path.is_file():
            version = tuple(map(int, match[1].split(".")))
            versions.setdefault(version, []).append(path)
    ordered = sorted(versions, reverse=True)
    for version in ordered[2:]:
        ARCHIVE.mkdir(exist_ok=True)
        for path in versions[version]:
            archived = ARCHIVE / path.name
            if archived.exists():
                raise FileExistsError(f"Archive already contains {archived.name}")
            path.rename(archived)
    return [path for version in ordered[:2] for path in sorted(versions[version])]

def main():
    DIST.mkdir(exist_ok=True)
    assemble()
    stem="Mira-"+VERSION+"-win-x64"
    archive=DIST/(stem+"-portable.zip")
    compact = DIST/(stem+"-portable.exe")
    compact_client(compact)
    with zipfile.ZipFile(archive,"w",zipfile.ZIP_DEFLATED,compresslevel=9) as z:
        for f in sorted(PAYLOAD):
            if f.is_file(): add(z, f, "Mira/"+f.relative_to(STAGE).as_posix())
    sources = DIST/("Mira-"+VERSION+"-source.zip")
    allowed = {"src","ui","scripts","desktop","bootstrap","tests","docs"}
    roots = [p for p in ROOT.iterdir() if p.is_file() and (p.suffix in {".md",".json"} or p.name in {".gitignore","LICENSE"})]
    for folder in sorted(allowed):
        roots.extend(p for p in (ROOT/folder).rglob("*") if p.is_file() and p.name != "TurnKey.txt" and not set(p.relative_to(ROOT/folder).parts)&{"bin","obj","results","__pycache__"})
    with zipfile.ZipFile(sources, "w") as z:
        for f in sorted(roots): add(z, f, "Mira/"+f.relative_to(ROOT).as_posix())
    files=[compact,archive,sources]
    retained = retain_releases()
    (DIST/"SHA256SUMS.txt").write_text("".join(hashlib.sha256(f.read_bytes()).hexdigest()+"  "+f.name+"\n" for f in retained),encoding="ascii")
    for f in files: print(f.name, f.stat().st_size)

if __name__ == "__main__":
    main()
