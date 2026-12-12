#!/usr/bin/env python3
"""Recapture GCC libraries, stage pinned libc6, and write runtime receipts."""
import hashlib, json, shutil, subprocess, tempfile, urllib.request
from pathlib import Path

LIBC6 = {
    'amd64': (
        'https://security.debian.org/debian-security/pool/updates/main/g/glibc/libc6_2.41-12+deb13u6_amd64.deb',
        'e9bb3497fa0def62266ef6300d07ce830ef52d52922352723417d3719ef87f0e',
    ),
    'arm64': (
        'https://security.debian.org/debian-security/pool/updates/main/g/glibc/libc6_2.41-12+deb13u6_arm64.deb',
        'ebcfd639bfc151e63d4826ea573aebc2a1cda2e0558b544fe712ea0fbd58ac30',
    ),
}

root=Path('/runtime');expected=json.loads(Path('/build/debian.json').read_text());inventory={}
for package,library in [('libatomic1','libatomic.so.1'),('libgcc-s1','libgcc_s.so.1'),('libstdc++6','libstdc++.so.6')]:
    version=subprocess.check_output(['dpkg-query','-W','-f=${Version}',package],text=True)
    assert version==expected[package],f'Review new Debian package version before release: {package} {version}'
    files=list(Path('/usr/lib').glob('*-linux-gnu/'+library));assert len(files)==1,files
    target=root/'usr/lib'/library;shutil.copyfile(files[0],target)
    metadata=subprocess.check_output(['dpkg-query','-s',package],text=True)
    (root/'var/lib/dpkg/status.d'/package).write_text(metadata)
    docs=root/'usr/share/doc'/package
    if docs.exists():shutil.rmtree(docs)
    shutil.copytree(Path('/usr/share/doc')/package,docs,symlinks=False)
    inventory[package]={'version':version,'path':'/usr/lib/'+library,'sha256':hashlib.sha256(target.read_bytes()).hexdigest()}

arch=subprocess.check_output(['dpkg','--print-architecture'],text=True).strip()
url,expected_sha=LIBC6[arch]
with tempfile.TemporaryDirectory(prefix='libc6-') as staging_dir:
    staging=Path(staging_dir);deb=staging/'libc6.deb';control_dir=staging/'control'
    with urllib.request.urlopen(url,timeout=120) as response:deb.write_bytes(response.read())
    assert hashlib.sha256(deb.read_bytes()).hexdigest()==expected_sha,f'libc6 checksum mismatch for {arch}'
    subprocess.run(['dpkg-deb','-e',str(deb),str(control_dir)],check=True)
    control_text=(control_dir/'control').read_text()
    lines=control_text.splitlines()
    assert f'Package: libc6' in lines and f'Architecture: {arch}' in lines
    assert f'Version: {expected["libc6"]}' in lines,'Pinned libc6 version mismatch'
    subprocess.run(['dpkg-deb','-x',str(deb),str(root)],check=True)
    status_dir=root/'var/lib/dpkg/status.d';status_dir.mkdir(parents=True,exist_ok=True)
    shutil.copyfile(control_dir/'control',status_dir/'libc6')
    shutil.copyfile(control_dir/'md5sums',status_dir/'libc6.md5sums')
assert any((root/'usr/lib').glob('*-linux-gnu/libc.so.6'))
assert (root/'usr/share/doc/libc6/copyright').is_file()

receipt=root/'usr/share/doc/alert-lab/libraries.json';receipt.parent.mkdir(parents=True,exist_ok=True)
receipt.write_text(json.dumps(inventory,indent=2)+'\n')
