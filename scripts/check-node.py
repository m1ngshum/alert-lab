#!/usr/bin/env python3
"""Check the bundled zlib implementation in the built Node executable."""
import hashlib, json, subprocess
from pathlib import Path

root=Path('/build');receipt=json.loads((root/'node-build.json').read_text());binary=root/'node'
assert hashlib.sha256(binary.read_bytes()).hexdigest()==receipt['binarySha256']
subprocess.run(['cc','-shared','-fPIC','-Wall','-Wextra','-Werror','-I/build/include/node','-I/build/include/zlib',
                '/build/node-zlib.c','-ldl','-o','/build/zlib-check.node'],check=True,timeout=60)
needed=subprocess.check_output(['readelf','-d','/build/zlib-check.node'],text=True)
assert 'libz.so' not in needed,'Regression must exercise Node, not system zlib'
result=subprocess.check_output([str(binary),'-e',"console.log(require('/build/zlib-check.node'))"],text=True,timeout=30)
regression=json.loads(result)
assert regression=={'EPIPE':'reset','EAGAIN':'reset'},regression
receipt['zlibRegression']=regression
(root/'node-build.json').write_text(json.dumps(receipt,indent=2)+'\n')
print('PASS: bundled zlib resets its input after EPIPE and EAGAIN',flush=True)
