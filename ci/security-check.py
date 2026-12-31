"""Check public version metadata without sending manifests, source or credentials."""
import argparse
import json
import re
import sys
import urllib.request
from pathlib import Path


def inventory(root):
    packages = set()

    def add(eco, name, version):
        if (not re.fullmatch(r'[@A-Za-z0-9._/-]+', name) or 'kitani' in name.lower()
                or not re.fullmatch(r'[0-9][0-9A-Za-z.+_-]*', version)):
            raise ValueError("Unexpected dependency. Review its source before advisory lookup.")
        packages.add((eco, name, version))

    for lock in [root/'bun.lock', root/'gateway/bun.lock', root/'provider/bun.lock']:
        if not lock.exists():
            continue
        # Generated Bun lockfile format uses trailing commas.
        data = json.loads(re.sub(r',(\s*[}\]])', r'\1', lock.read_text()))
        if not data['packages']:
            raise ValueError(f'Empty package list in {lock}')
        for entry in data['packages'].values():
            if not entry[-1].startswith('sha512-') or entry[1] != '':
                raise ValueError(f'Unpinned or custom registry dependency in {lock}')
            add('npm', *entry[0].rsplit('@', 1))
        docker = (lock.parent/'Dockerfile').read_text()
        bun = re.search(r'^FROM oven/bun:([0-9.]+)-slim@sha256:[a-f0-9]{64}\b', docker, re.M)
        if not bun:
            raise ValueError('Expected a digest-pinned Bun runtime')
        add('npm', 'bun', bun[1])
    for directory in ['attest', 'validator', 'miner', '.']:
        d = root/directory
        if not (d/'pyproject.toml').exists():
            continue
        for file in ['requirements.lock', 'build.lock']:
            lines = (d/file).read_text().replace(chr(92)+'\n', ' ').splitlines()
            if not lines:
                raise ValueError('Empty Python lock')
            for line in lines:
                if not line.strip() or line.startswith('#'):
                    continue
                dep, *hashes = line.split()
                if not hashes or not all(re.fullmatch(r'--hash=sha256:[a-f0-9]{64}', h) for h in hashes):
                    raise ValueError(f'Missing wheel hashes in {file}')
                add('PyPI', *dep.split('=='))
        tee = d/'tee-image/mkosi.build'
        if tee.exists():
            add('PyPI', 'vllm', re.search(r'VLLM_VERSION:-([0-9.]+)', tee.read_text())[1])
    caddy = root/'deploy/caddy/Dockerfile'
    if caddy.exists():
        add('Go','github.com/caddyserver/caddy/v2',re.search(r'FROM caddy:([0-9.]+)@sha256:', caddy.read_text())[1])
    for recipe in (root/'ops').rglob('*') if (root/'ops').exists() else ():
        if recipe.name == 'Dockerfile' or recipe.suffix == '.py':
            for version in re.findall(r'vllm/vllm-openai:v([0-9.]+)', recipe.read_text()):
                add('PyPI','vllm',version)
    if not packages:
        raise ValueError("Empty dependency inventory")
    return sorted(packages)


def post(payload):
    request = urllib.request.Request('https://api.osv.dev/v1/querybatch',
        data=json.dumps(payload).encode(), headers={'Content-Type': 'application/json'})
    with urllib.request.urlopen(request, timeout=45) as response:
        return json.load(response)


def check(packages, query=post):
    if not packages:
        raise ValueError("Empty dependency inventory")
    affected = 0
    for offset in range(0, len(packages), 300):
        part = packages[offset:offset+300]
        results = query({'queries': [{'package': {'ecosystem': e, 'name': n}, 'version': v}
                                      for e,n,v in part]})['results']
        if not isinstance(results, list) or len(results) != len(part):
            raise ValueError('Incomplete OSV response')
        for (eco, name, ver), row in zip(part, results, strict=True):
            if not isinstance(row, dict) or row.keys() - {'vulns'} or not isinstance(row.get('vulns', []), list):
                raise ValueError('Incomplete OSV result')
            if row.get('vulns'):
                affected += 1
                print(eco, name, ver, ' '.join(a['id'] for a in row['vulns']))
    print(f'Checked {len(packages)} package versions. Advisory matches on {affected}.')
    return int(affected > 0)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--export', type=Path)
    mode.add_argument('--snapshot', type=Path)
    args = parser.parse_args()
    if args.snapshot:
        sys.exit(check(json.loads(args.snapshot.read_text())))
    packages = inventory(Path(__file__).resolve().parents[1])
    if args.export:
        args.export.write_text(json.dumps(packages))
    else:
        sys.exit(check(packages))
