import os
import shutil
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory


REPO = Path(__file__).resolve().parents[2]
INSTALLER = Path('docs/environnementLocal/configurationEvtDev.cmd')
WORKER = Path('services/worker-qos')
WINDOWS = sys.platform == 'win32'


def check_setup(project, env):
    command = ['cmd.exe', '/d', '/c', str(INSTALLER)] if WINDOWS else ['bash', str(INSTALLER)]

    def run(*args):
        mode = ' '.join(args) or 'avec le worker QoS'
        print(f'Vérification de l’installation {mode}', flush=True)
        try:
            result = subprocess.run(
                [*command, *args], cwd=project, env=env, stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT, text=True, errors='replace',
                timeout=300 if WINDOWS else 180,
            )
        except subprocess.TimeoutExpired as error:
            print((error.stdout or b'').decode(errors='replace'), flush=True)
            raise
        print(result.stdout, flush=True)
        return result

    venv = project / WORKER / '.venv'
    for _ in range(2):
        result = run('--sans-ia')
        assert result.returncode == 0, 'Échec de --sans-ia'
        assert 'Node.js actif : v26.' in result.stdout, 'Node 26 doit être actif'
        assert all((project / 'apps' / app / 'node_modules').is_dir() for app in ('backend', 'frontend'))
        assert not venv.exists(), '--sans-ia ne doit pas créer de .venv'

    venv.mkdir()
    result = run()
    assert result.returncode == 1, 'Un .venv incomplet doit arrêter l’installation'
    assert 'Environnement Python .venv inutilisable.' in result.stdout
    assert 'le renommer avant de relancer le script' in result.stdout
    assert 'Installation des dependances npm' not in result.stdout, 'Le contrôle du .venv doit précéder npm'


def check_windows(project, temp, node, env):
    import winreg

    env['LOCALAPPDATA'] = str(temp / 'AppData')
    env['SENZIO_TEST_PATH'] = str(temp)
    managed = Path(env['LOCALAPPDATA']) / 'Senzio' / 'node26'
    shutil.copytree(node.parent, managed)

    with winreg.CreateKeyEx(winreg.HKEY_CURRENT_USER, 'Environment', access=winreg.KEY_READ | winreg.KEY_WRITE) as key:
        try:
            original = winreg.QueryValueEx(key, 'Path')
        except FileNotFoundError:
            original = None
        expandable_entry = r'%SENZIO_TEST_PATH%\bin'
        winreg.SetValueEx(key, 'Path', 0, winreg.REG_EXPAND_SZ, expandable_entry)
        try:
            check_setup(project, env)
            assert winreg.QueryValueEx(key, 'Path') == (f'{managed};{expandable_entry}', winreg.REG_EXPAND_SZ)
        finally:
            if original is None:
                winreg.DeleteValue(key, 'Path')
            else:
                winreg.SetValueEx(key, 'Path', 0, original[1], original[0])


def check_linux(project, temp, node, env):
    env['XDG_DATA_HOME'] = str(temp / 'data')
    managed = Path(env['XDG_DATA_HOME']) / 'senzio' / 'node26'
    managed.parent.mkdir(parents=True)
    managed.symlink_to(node.parent.parent, target_is_directory=True)
    previous = managed.with_name('node24')
    bin_dir = Path.home() / '.local' / 'bin'
    bin_dir.mkdir(parents=True, exist_ok=True)
    legacy_links = []
    try:
        for tool in ('node', 'npm', 'npx'):
            link = bin_dir / tool
            if not link.exists() and not link.is_symlink():
                link.symlink_to(previous / 'bin' / tool)
                legacy_links.append(link)
        check_setup(project, env)
        for link in legacy_links:
            assert link.readlink() == managed / 'bin' / link.name, 'Le lien Node 24 doit pointer vers Node 26'
    finally:
        for tool in ('node', 'npm', 'npx'):
            link = bin_dir / tool
            if link.is_symlink() and link.readlink() in (managed / 'bin' / tool, previous / 'bin' / tool):
                link.unlink()


def main():
    env = os.environ.copy()
    node = Path(env['SENZIO_TEST_NODE26'])
    active_node = subprocess.check_output(['node', '--version'], text=True).strip()
    assert not active_node.startswith('v26.'), 'Le scénario doit démarrer avec un ancien Node'
    subprocess.run(['docker', 'compose', 'version'], check=True)

    with TemporaryDirectory() as directory:
        temp = Path(directory)
        project = temp / 'clone Senzio'
        inputs = [INSTALLER, WORKER / 'requirements-dev.txt']
        for app in ('backend', 'frontend'):
            inputs.extend(Path('apps', app, name) for name in ('package.json', 'package-lock.json'))
        for path in inputs:
            target = project / path
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(REPO / path, target)
        test = check_windows if WINDOWS else check_linux
        test(project, temp, node, env)


if __name__ == '__main__':
    main()
