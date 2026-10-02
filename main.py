"""VpnWatch — фоновый монитор стабильности VPN/прокси-соединения.

Запуск: python main.py (открывает GUI, сворачивается в трей).
"""
from __future__ import annotations

import sys

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")

from gui import main

if __name__ == "__main__":
    main()
