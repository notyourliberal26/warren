"""Builds "Warren for Bot PC" beside the Warren folder. Run: python deploy/make_package.py"""
import json, shutil, subprocess
from pathlib import Path
W = Path(__file__).resolve().parent.parent
OUT = W.parent / 'Warren for Bot PC'
if OUT.exists():
    assert (OUT / 'setup.ps1').exists(), 'That folder is not a Warren package; leaving it alone.'
    shutil.rmtree(OUT)
shutil.copytree(W / 'hub', OUT / 'hub', ignore=shutil.ignore_patterns('data', 'test'))
# Self-contained, so the bot PC does not need .NET installed.
subprocess.run(['dotnet', 'publish', str(W / 'agent'), '-c', 'Release', '-o', str(OUT / 'agent'), '--self-contained', 'true', '-p:PublishSingleFile=true',
                '-p:IncludeNativeLibrariesForSelfExtract=true', '-p:DebugType=none'], check=True, stdout=subprocess.DEVNULL)
for f in ('setup.ps1', 'Set up Warren.bat'): shutil.copy(W / 'deploy' / f, OUT / f)
# Paired PCs come along (the hub only holds key hashes). Browsers do not: their login belongs to the old address.
state = json.loads((W / 'hub/data/state.json').read_text('utf8'))
devices = [d for d in state['devices'] if d['role'] == 'device']
(OUT / 'seed.json').write_text(json.dumps({'devices': devices, 'drops': []}, indent=1), 'utf8')
print('devices carried over:', [d['name'] for d in devices])
print('size MB:', round(sum(f.stat().st_size for f in OUT.rglob('*') if f.is_file()) / 1e6))
