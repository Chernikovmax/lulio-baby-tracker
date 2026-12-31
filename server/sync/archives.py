"""Build standalone Cloud Functions archives without touching the working install."""
from hashlib import sha256
from json import loads
from pathlib import Path
from shutil import copyfile
from subprocess import run
from sys import argv
from tempfile import TemporaryDirectory
from zipfile import ZIP_DEFLATED, ZipFile, ZipInfo

MAX_UPLOAD_BYTES = 4 * 1024 * 1024

root = Path(__file__).resolve().parent
out = Path(argv[1]).resolve()
if out.is_relative_to(root.parents[1]):
    raise SystemExit('Choose an output directory outside the repository')
out.mkdir(mode=0o700, parents=True, exist_ok=True)
with TemporaryDirectory() as tmp:
    if argv[2:] == ['--installed']:
        # npm may have evicted tarballs. Check installation metadata, not just semver.
        stage = root
        locked = loads((root / 'package-lock.json').read_text())['packages']
        del locked['']
        installed = loads((root / 'node_modules/.package-lock.json').read_text())['packages']
        if installed.keys() != locked.keys():
            raise SystemExit('Installed package set differs from package-lock.json')
        for path, spec in locked.items():
            directory = root / path
            if not directory.resolve().is_relative_to(root / 'node_modules') or directory.is_symlink():
                raise SystemExit('Unexpected package path')
            manifest = loads((directory / 'package.json').read_text())
            if manifest['version'] != spec['version'] or manifest['name'] != path.split('node_modules/')[-1] or any(
                    installed[path][field] != spec[field] for field in ('version', 'integrity', 'resolved')):
                raise SystemExit('Installed dependency differs from package-lock.json')
    else:
        stage = Path(tmp)
        for name in ('package.json', 'package-lock.json'):
            copyfile(root / name, stage / name)
        run(['npm', 'ci', '--offline', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], cwd=stage, check=True)
    modules = stage / 'node_modules'
    files = sorted(p for p in modules.rglob('*') if p.is_file() and not p.is_symlink()
                   and (p.suffix in {'.js', '.cjs', '.mjs', '.json', '.proto'} or p.name.upper().startswith(('LICENSE', 'NOTICE')))
                   and p.name != 'tsconfig.json'
                   # Browser-only bundles duplicated for each locale; Node uses the package modules.
                   and not (p.is_relative_to(modules / 'date-fns') and p.name in {'cdn.js', 'cdn.min.js'})
                   and not any(part.startswith('.') or part in {'test', 'tests', 'fixtures', 'examples'}
                               for part in p.relative_to(stage).parts))
    for role in ('api', 'operator'):
        output = out / (role + '.zip')
        handler = root / 'dist' / (role + '.js')
        with ZipFile(output, 'x') as archive:
            for path in [handler, *files]:
                name = handler.name if path == handler else path.relative_to(stage).as_posix()
                info = ZipInfo(name)
                info.external_attr = 0o100644 << 16
                archive.writestr(info, path.read_bytes(), compress_type=ZIP_DEFLATED, compresslevel=9)
        size = output.stat().st_size
        if size > MAX_UPLOAD_BYTES:
            output.unlink()
            raise SystemExit(f'{output.name}: {size} bytes exceeds console limit of {MAX_UPLOAD_BYTES}')
        print(sha256(output.read_bytes()).hexdigest(), size, output)
