"""Compatibility launcher for existing ScriptLauncher registrations."""
from pathlib import Path
import subprocess


def main():
    root = Path(__file__).resolve().parent
    executable = root / 'dist' / 'win-unpacked' / 'VpnWatch.exe'
    if not executable.is_file():
        raise SystemExit('VpnWatch.exe не найден. Соберите приложение через npm run dist.')
    subprocess.Popen([str(executable)], cwd=executable.parent)


if __name__ == '__main__':
    main()
