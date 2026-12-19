import test from 'node:test';
import {execFileSync} from 'node:child_process';

test('asset uploader refuses redirects before forwarding its scoped authorization',()=>{
  execFileSync('python3',['-c', String.raw`
import contextlib,io,json,runpy,sys,tempfile,urllib.request
from pathlib import Path
from unittest.mock import patch
handlers=[]
def response(*args,**kwargs):
    return io.BytesIO(json.dumps({'success':True,'result':{'jwt':'synthetic-completion'}}).encode())
def opener(*supplied):
    handlers.extend(supplied)
    return type('FakeOpener',(),{'open':staticmethod(response)})()
with tempfile.TemporaryDirectory() as directory:
    asset=Path(directory)/'public.mp4';asset.write_bytes(b'synthetic-public-asset')
    argv=['upload-asset.py','--account','a'*32,'--hash','b'*32,'--file',str(asset)]
    with patch.object(sys,'argv',argv),patch.object(sys,'stdin',io.StringIO('synthetic-scoped-token\n')),contextlib.redirect_stdout(io.StringIO()),patch.object(urllib.request,'urlopen',response),patch.object(urllib.request,'build_opener',opener):
        runpy.run_path('scripts/upload-asset.py',run_name='__main__')
redirects=[handler for handler in handlers if isinstance(handler,urllib.request.HTTPRedirectHandler)]
assert redirects,'Uploader uses the default redirect policy'
request=urllib.request.Request('https://api.cloudflare.com/upload',headers={'Authorization':'Bearer synthetic-scoped-token'})
try:
    redirected=redirects[0].redirect_request(request,None,302,'Moved',{},'https://untrusted.invalid/')
except (ValueError,urllib.error.HTTPError):
    pass
else:
    assert redirected is None,'Scoped authorization could follow a redirect'
`],{cwd:new URL('..',import.meta.url),stdio:'pipe'});
});
