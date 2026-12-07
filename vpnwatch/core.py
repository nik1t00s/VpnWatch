"""Логика проверки связи: TLS-пробы до реальных сайтов, детектор обрывов, история.

Работает в отдельном процессе backend/worker.py; интерфейс React получает
снимки состояния по ограниченному desktop API. Каждая проба — это настоящее TLS-соединение (с корректным SNI) до
конкретного сайта на 443 порту, без загрузки контента: только DNS + TCP +
TLS handshake. Это важно, а не просто "интернет жив ли вообще" — блокировки
в РФ чаще всего режут по SNI конкретного домена (DPI), а не по IP, так что
голый TCP-коннект до 1.1.1.1/8.8.8.8 это не поймает. Нагрузка всё равно
исчезающе мала: один handshake раз в несколько секунд.
"""
from __future__ import annotations

import csv
import math
import socket
import ssl
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Optional

# Сайты, которые обычно недоступны напрямую в РФ — реальная проверка того,
# что VPN на самом деле пробивает блокировки, а не просто "интернет есть".
DEFAULT_TARGETS: list[str] = [
    "rutracker.org",
    "chatgpt.com",
    "instagram.com",
]

DEFAULT_INTERVAL_SEC = 3.0
DEFAULT_TIMEOUT_SEC = 3.0
FAIL_THRESHOLD = 2  # подряд неудачных тиков, прежде чем считать это обрывом

_SSL_CONTEXT = ssl.create_default_context()


def tls_probe(host: str, timeout: float, port: int = 443) -> Optional[float]:
    """Один TLS-handshake с SNI=host. Возвращает latency в мс или None при неудаче."""
    start = time.perf_counter()
    try:
        with socket.create_connection((host, port), timeout=timeout) as sock:
            with _SSL_CONTEXT.wrap_socket(sock, server_hostname=host):
                pass
        return (time.perf_counter() - start) * 1000
    except (OSError, ssl.SSLError):
        return None


@dataclass
class Outage:
    start: datetime
    end: Optional[datetime] = None

    @property
    def duration_sec(self) -> float:
        end = self.end or datetime.now()
        return (end - self.start).total_seconds()


@dataclass
class MonitorState:
    targets: list[str] = field(default_factory=lambda: list(DEFAULT_TARGETS))
    interval_sec: float = DEFAULT_INTERVAL_SEC
    timeout_sec: float = DEFAULT_TIMEOUT_SEC
    fail_threshold: int = FAIL_THRESHOLD
    flap_window_sec: float = 15 * 60
    flap_min_count: int = 3

    _target_idx: int = 0
    consecutive_fails: int = 0
    is_down: bool = False
    session_start: datetime = field(default_factory=datetime.now)
    outages: list[Outage] = field(default_factory=list)
    samples: list[float] = field(default_factory=list)  # latency, -1 = fail
    total_ticks: int = 0
    fail_ticks: int = 0
    glitches: list[datetime] = field(default_factory=list)  # короткие сбои, не дошедшие до "обрыва"

    archived_outages: int = 0
    archived_glitches: int = 0
    archived_downtime: float = 0
    archived_longest: float = 0
    _first_failure: Optional[datetime] = None

    def __post_init__(self) -> None:
        if not self.targets or not math.isfinite(self.interval_sec) or not math.isfinite(self.timeout_sec) or self.interval_sec <= 0 or self.timeout_sec <= 0 or self.fail_threshold < 1:
            raise ValueError("Нужен хотя бы один сайт и положительные интервалы/порог.")

    def _next_target(self) -> str:
        t = self.targets[self._target_idx % len(self.targets)]
        self._target_idx += 1
        return t

    def tick(self) -> tuple[Optional[float], Optional[str], Optional[Outage]]:
        """Выполняет одну проверку. Возвращает (latency_ms, событие, обрыв).

        событие: "down" при подтверждённом обрыве, "up" при восстановлении,
        "glitch" при кратковременном сбое (не дошедшем до порога обрыва), иначе None.
        """
        host = self._next_target()
        latency = tls_probe(host, self.timeout_sec)
        if latency is None:
            # даём шанс другому сайту прежде чем считать тик неудачным
            host2 = self._next_target()
            latency = tls_probe(host2, self.timeout_sec)

        event,closed_outage=self.record_probe(latency)
        return latency,event,closed_outage

    def record_probe(self,latency):
        """Record a completed probe; desktop performs network I/O outside its lock."""
        self.total_ticks += 1
        self.samples.append(latency if latency is not None else -1.0)
        if len(self.samples) > 200:
            self.samples.pop(0)

        event: Optional[str] = None
        closed_outage: Optional[Outage] = None

        if latency is None:
            if self.consecutive_fails == 0:
                self._first_failure = datetime.now()
            self.fail_ticks += 1
            self.consecutive_fails += 1
            if not self.is_down and self.consecutive_fails >= self.fail_threshold:
                self.is_down = True
                self.outages.append(Outage(start=self._first_failure or datetime.now()))
                event = "down"
        else:
            if self.is_down:
                self.is_down = False
                outage = self.outages[-1]
                outage.end = datetime.now()
                closed_outage = outage
                event = "up"
            elif self.consecutive_fails > 0:
                # была одна-две неудачные пробы подряд, но не дотянуло до порога
                # обрыва — но реальный запрос (например, к Claude) вполне мог
                # в этот момент упасть, так что это тоже фиксируем.
                self.glitches.append(datetime.now())
                event = "glitch"
            self.consecutive_fails = 0
            self._first_failure = None

        while len(self.outages)>500:
            archived=self.outages.pop(0);self.archived_outages+=1;self.archived_downtime+=archived.duration_sec;self.archived_longest=max(self.archived_longest,archived.duration_sec)
        if len(self.glitches)>500:
            self.archived_glitches+=len(self.glitches)-500;self.glitches=self.glitches[-500:]
        return event, closed_outage

    def uptime_pct(self) -> float:
        if self.total_ticks == 0:
            return 100.0
        ok = self.total_ticks - self.fail_ticks
        return 100.0 * ok / self.total_ticks

    def total_downtime_sec(self) -> float:
        return self.archived_downtime + sum(o.duration_sec for o in self.outages)

    def longest_outage_sec(self) -> float:
        if not self.outages:
            return self.archived_longest
        return max(self.archived_longest, max(o.duration_sec for o in self.outages))

    def is_flapping(self) -> bool:
        """Сервер обрывался слишком часто за последнее время — стоит сменить."""
        if len(self.outages) < self.flap_min_count:
            return False
        cutoff = datetime.now().timestamp() - self.flap_window_sec
        recent = [o for o in self.outages if o.start.timestamp() >= cutoff]
        return len(recent) >= self.flap_min_count


def append_outage_csv(path: Path, outage: Outage) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    is_new = not path.exists()
    with path.open("a", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        if is_new:
            writer.writerow(["Начало", "Конец", "Длительность (сек)"])
        writer.writerow([
            outage.start.strftime("%Y-%m-%d %H:%M:%S"),
            outage.end.strftime("%Y-%m-%d %H:%M:%S") if outage.end else "",
            f"{outage.duration_sec:.1f}",
        ])


def append_glitch_csv(path: Path, when: datetime) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    is_new = not path.exists()
    with path.open("a", newline="", encoding="utf-8") as f:
        writer = csv.writer(f)
        if is_new:
            writer.writerow(["Время"])
        writer.writerow([when.strftime("%Y-%m-%d %H:%M:%S")])
