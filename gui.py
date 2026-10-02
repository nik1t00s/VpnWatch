"""GUI приложения VpnWatch на PySide6."""
from __future__ import annotations

import sys
from desktop_theme import apply_theme
import threading
from datetime import datetime
from pathlib import Path
from typing import Optional

from PySide6.QtCore import QSettings, Qt, QThread, QTimer, Signal
from PySide6.QtGui import QColor, QIcon, QPainter, QPen, QPixmap
from PySide6.QtWidgets import (
    QApplication, QCheckBox, QFormLayout, QGroupBox, QHBoxLayout, QHeaderView,
    QLabel, QLineEdit, QMainWindow, QMenu, QMessageBox, QPushButton, QSpinBox,
    QSystemTrayIcon, QTableWidget, QTableWidgetItem, QVBoxLayout, QWidget,
)

from vpnwatch.core import (
    DEFAULT_TARGETS, MonitorState, Outage, append_glitch_csv, append_outage_csv,
)

ORG_NAME = "VpnWatch"
APP_NAME = "VpnWatch"
LOG_PATH = Path(__file__).parent / "logs" / "outages.csv"
GLITCH_LOG_PATH = Path(__file__).parent / "logs" / "glitches.csv"

COLOR_UP = "#2ecc71"
COLOR_DOWN = "#e74c3c"
COLOR_WARN = "#f1c40f"


def format_duration(seconds: float) -> str:
    seconds = int(seconds)
    m, s = divmod(seconds, 60)
    h, m = divmod(m, 60)
    if h:
        return f"{h:02d}:{m:02d}:{s:02d}"
    return f"{m:02d}:{s:02d}"


def play_alert_sound(kind: str) -> None:
    """Короткий системный звук — заметнее тост-уведомления, когда игра в полноэкранном режиме."""
    if sys.platform != "win32":
        return
    import winsound
    alias = "SystemExclamation" if kind == "down" else "SystemAsterisk"
    winsound.PlaySound(alias, winsound.SND_ALIAS | winsound.SND_ASYNC)


def make_dot_icon(color: str, size: int = 64) -> QIcon:
    pix = QPixmap(size, size)
    pix.fill(Qt.transparent)
    painter = QPainter(pix)
    painter.setRenderHint(QPainter.Antialiasing)
    painter.setBrush(QColor(color))
    painter.setPen(Qt.NoPen)
    margin = size * 0.12
    painter.drawEllipse(margin, margin, size - 2 * margin, size - 2 * margin)
    painter.end()
    return QIcon(pix)


class Sparkline(QWidget):
    """Мини-график latency за последние N проб. Дешёвый QPainter, без доп. зависимостей."""

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setMinimumHeight(70)
        self._samples: list[float] = []

    def set_samples(self, samples: list[float]) -> None:
        self._samples = samples[-80:]
        self.update()

    def paintEvent(self, event):  # noqa: N802
        painter = QPainter(self)
        painter.setRenderHint(QPainter.Antialiasing)
        painter.fillRect(self.rect(), QColor("#182231"))

        if not self._samples:
            return

        w, h = self.width(), self.height()
        ok_values = [s for s in self._samples if s >= 0]
        vmax = max(ok_values) if ok_values else 100.0
        vmax = max(vmax, 20.0)
        n = len(self._samples)
        step = w / max(n - 1, 1)

        points = []
        for i, v in enumerate(self._samples):
            x = i * step
            if v < 0:
                points.append(None)
                continue
            y = h - (v / vmax) * (h - 8) - 4
            points.append((x, y))

        pen_ok = QPen(QColor(COLOR_UP), 2)
        pen_fail = QPen(QColor(COLOR_DOWN), 3)

        prev = None
        for i, p in enumerate(points):
            if p is None:
                if prev is not None:
                    painter.setPen(pen_fail)
                    painter.drawLine(int(prev[0]), h - 4, int(prev[0]), 4)
                prev = None
                continue
            if prev is not None:
                painter.setPen(pen_ok)
                painter.drawLine(int(prev[0]), int(prev[1]), int(p[0]), int(p[1]))
            prev = p


class MonitorWorker(QThread):
    sample = Signal(float)  # latency ms, -1 = fail
    status_changed = Signal(str)  # "up" | "down"
    outage_closed = Signal(object)  # Outage

    def __init__(self, state: MonitorState):
        super().__init__()
        self.state = state
        self._running = True
        self._stop_event = threading.Event()

    def stop(self) -> None:
        self._running = False
        self._stop_event.set()

    def run(self) -> None:
        while self._running:
            latency, event, closed = self.state.tick()
            self.sample.emit(latency if latency is not None else -1.0)
            if event:
                self.status_changed.emit(event)
            if closed is not None:
                self.outage_closed.emit(closed)
            self._stop_event.wait(self.state.interval_sec)


class MainWindow(QMainWindow):
    def __init__(self):
        super().__init__()
        self.setWindowTitle("VpnWatch — монитор стабильности VPN")
        self.resize(680, 780)

        self.settings = QSettings(ORG_NAME, APP_NAME)

        self.state = MonitorState()
        self.state.interval_sec = float(self.settings.value("interval_sec", self.state.interval_sec))
        saved_targets = self.settings.value("targets", "")
        if saved_targets:
            parsed = [t.strip() for t in saved_targets.split(",") if t.strip()]
            if parsed:
                self.state.targets = parsed

        self._down_since: Optional[datetime] = None
        self._closing_to_tray = True
        self._flap_banner_visible = False

        self._build_ui()
        self._build_tray()

        self.worker = MonitorWorker(self.state)
        self.worker.sample.connect(self._on_sample)
        self.worker.status_changed.connect(self._on_status_changed)
        self.worker.outage_closed.connect(self._on_outage_closed)
        self.worker.start()

        self._tick_timer = QTimer(self)
        self._tick_timer.timeout.connect(self._refresh_stats)
        self._tick_timer.start(1000)

    # ---------- UI ----------

    def _build_ui(self) -> None:
        central = QWidget()
        layout = QVBoxLayout(central)

        status_row = QHBoxLayout()
        self.status_label = QLabel("🟡 Проверка...")
        self.status_label.setStyleSheet("font-size: 20px; font-weight: 600;")
        self.latency_label = QLabel("— мс")
        self.latency_label.setStyleSheet("font-size: 14px; color: #888;")
        status_row.addWidget(self.status_label)
        status_row.addStretch()
        status_row.addWidget(self.latency_label)
        layout.addLayout(status_row)

        self.flap_banner = QWidget()
        self.flap_banner.setStyleSheet(
            "background-color: #4a3a00; border-radius: 6px; padding: 4px;"
        )
        flap_layout = QHBoxLayout(self.flap_banner)
        self.flap_label = QLabel("")
        self.flap_label.setStyleSheet("color: #f1c40f; font-weight: 600;")
        self.flap_label.setWordWrap(True)
        flap_dismiss = QPushButton("Скрыть")
        flap_dismiss.clicked.connect(self._dismiss_flap_banner)
        flap_layout.addWidget(self.flap_label, stretch=1)
        flap_layout.addWidget(flap_dismiss)
        self.flap_banner.hide()
        layout.addWidget(self.flap_banner)

        self.sparkline = Sparkline()
        layout.addWidget(self.sparkline)

        stats_box = QGroupBox("Статистика сессии")
        stats_form = QFormLayout(stats_box)
        self.uptime_label = QLabel("100.0%")
        self.outage_count_label = QLabel("0")
        self.downtime_label = QLabel("00:00")
        self.longest_label = QLabel("00:00")
        self.glitch_count_label = QLabel("0")
        stats_form.addRow("Аптайм:", self.uptime_label)
        stats_form.addRow("Обрывов:", self.outage_count_label)
        stats_form.addRow("Суммарный простой:", self.downtime_label)
        stats_form.addRow("Самый долгий обрыв:", self.longest_label)
        stats_form.addRow("Кратковременных сбоев:", self.glitch_count_label)
        layout.addWidget(stats_box)

        layout.addWidget(QLabel("История обрывов и сбоев:"))
        self.table = QTableWidget(0, 4)
        self.table.setHorizontalHeaderLabels(["Начало", "Конец", "Длительность", "Тип"])
        self.table.horizontalHeader().setSectionResizeMode(QHeaderView.Stretch)
        self.table.setEditTriggers(QTableWidget.NoEditTriggers)
        layout.addWidget(self.table, stretch=1)

        adv_box = QGroupBox("Дополнительно")
        adv_box.setCheckable(True)
        adv_box.setChecked(False)
        adv_form = QFormLayout(adv_box)

        self.targets_edit = QLineEdit(", ".join(self.state.targets))
        self.targets_edit.setPlaceholderText("rutracker.org, chatgpt.com, instagram.com")
        self.targets_edit.editingFinished.connect(self._on_targets_changed)
        adv_form.addRow("Проверяемые сайты:", self.targets_edit)

        self.interval_spin = QSpinBox()
        self.interval_spin.setRange(1, 15)
        self.interval_spin.setValue(int(self.state.interval_sec))
        self.interval_spin.setSuffix(" сек")
        self.interval_spin.valueChanged.connect(self._on_interval_changed)
        adv_form.addRow("Интервал проверки:", self.interval_spin)

        self.flap_count_spin = QSpinBox()
        self.flap_count_spin.setRange(2, 10)
        self.flap_count_spin.setValue(self.state.flap_min_count)
        self.flap_count_spin.valueChanged.connect(self._on_flap_settings_changed)
        adv_form.addRow("Обрывов подряд для предупреждения:", self.flap_count_spin)

        self.flap_window_spin = QSpinBox()
        self.flap_window_spin.setRange(5, 60)
        self.flap_window_spin.setValue(int(self.state.flap_window_sec / 60))
        self.flap_window_spin.setSuffix(" мин")
        self.flap_window_spin.valueChanged.connect(self._on_flap_settings_changed)
        adv_form.addRow("...за период:", self.flap_window_spin)

        self.notify_check = QCheckBox("Уведомления при обрыве/восстановлении")
        self.notify_check.setChecked(self.settings.value("notify", True, type=bool))
        self.notify_check.toggled.connect(lambda v: self.settings.setValue("notify", v))
        adv_form.addRow(self.notify_check)

        self.sound_check = QCheckBox("Звук при обрыве/восстановлении")
        self.sound_check.setChecked(self.settings.value("sound", True, type=bool))
        self.sound_check.toggled.connect(lambda v: self.settings.setValue("sound", v))
        adv_form.addRow(self.sound_check)

        self.start_minimized_check = QCheckBox("Запускать свёрнутым в трей")
        self.start_minimized_check.setChecked(self.settings.value("start_minimized", False, type=bool))
        self.start_minimized_check.toggled.connect(lambda v: self.settings.setValue("start_minimized", v))
        adv_form.addRow(self.start_minimized_check)

        self.autostart_check = QCheckBox("Запускать вместе с Windows")
        self.autostart_check.setChecked(self._is_autostart_enabled())
        self.autostart_check.toggled.connect(self._on_autostart_toggled)
        adv_form.addRow(self.autostart_check)

        for title, path in (("Журнал обрывов", LOG_PATH), ("Журнал сбоев", GLITCH_LOG_PATH)):
            label = QLabel(f"{title}: {path}")
            label.setWordWrap(True)
            adv_form.addRow(label)

        for index in range(adv_form.count()):
            item = adv_form.itemAt(index)
            widget = item.widget() if item else None
            if widget is not None:
                widget.setVisible(False)
                adv_box.toggled.connect(widget.setVisible)
        layout.addWidget(adv_box)

        self.setCentralWidget(central)

    def _build_tray(self) -> None:
        self.tray = QSystemTrayIcon(make_dot_icon(COLOR_WARN), self)
        self.tray.setToolTip("VpnWatch — проверка...")
        menu = QMenu()
        show_action = menu.addAction("Показать окно")
        show_action.triggered.connect(self._show_window)
        quit_action = menu.addAction("Выход")
        quit_action.triggered.connect(self._quit)
        self.tray.setContextMenu(menu)
        self.tray.activated.connect(self._on_tray_activated)
        self.tray.show()

    # ---------- события монитора ----------

    def _on_sample(self, latency: float) -> None:
        self.sparkline.set_samples(self.state.samples)
        if latency >= 0:
            self.latency_label.setText(f"{latency:.0f} мс")
        if not self.state.is_down:
            self.status_label.setText("🟢 Подключено")
            self.tray.setIcon(make_dot_icon(COLOR_UP))
            self.tray.setToolTip("VpnWatch — подключено")

    def _on_status_changed(self, event: str) -> None:
        if event == "down":
            self._down_since = datetime.now()
            self.status_label.setText("🔴 Обрыв связи")
            self.tray.setIcon(make_dot_icon(COLOR_DOWN))
            self.tray.setToolTip("VpnWatch — обрыв связи!")
            if self.sound_check.isChecked():
                play_alert_sound("down")
            if self.notify_check.isChecked():
                self.tray.showMessage(
                    "VpnWatch", "Связь пропала", QSystemTrayIcon.Warning, 5000
                )
        elif event == "up":
            self._down_since = None
            self.status_label.setText("🟢 Подключено")
            self.tray.setIcon(make_dot_icon(COLOR_UP))
            self.tray.setToolTip("VpnWatch — подключено")
            if self.sound_check.isChecked():
                play_alert_sound("up")
            if self.notify_check.isChecked():
                self.tray.showMessage(
                    "VpnWatch", "Связь восстановлена", QSystemTrayIcon.Information, 4000
                )
        elif event == "glitch":
            self._on_glitch(datetime.now())

    def _on_outage_closed(self, outage: Outage) -> None:
        row = self.table.rowCount()
        self.table.insertRow(row)
        self.table.setItem(row, 0, QTableWidgetItem(outage.start.strftime("%H:%M:%S")))
        self.table.setItem(row, 1, QTableWidgetItem(outage.end.strftime("%H:%M:%S") if outage.end else ""))
        self.table.setItem(row, 2, QTableWidgetItem(format_duration(outage.duration_sec)))
        self.table.setItem(row, 3, QTableWidgetItem("Обрыв"))
        self.table.scrollToBottom()
        append_outage_csv(LOG_PATH, outage)
        self._check_flapping()

    def _on_glitch(self, when: datetime) -> None:
        """Кратковременный сбой пробы — не дотянул до порога 'обрыва', но реальный
        запрос (например, к Claude) в этот момент вполне мог оборваться."""
        row = self.table.rowCount()
        self.table.insertRow(row)
        self.table.setItem(row, 0, QTableWidgetItem(when.strftime("%H:%M:%S")))
        self.table.setItem(row, 1, QTableWidgetItem(""))
        self.table.setItem(row, 2, QTableWidgetItem("мгновенно"))
        type_item = QTableWidgetItem("Сбой")
        type_item.setForeground(QColor(COLOR_WARN))
        self.table.setItem(row, 3, type_item)
        self.table.scrollToBottom()
        append_glitch_csv(GLITCH_LOG_PATH, when)
        self.glitch_count_label.setText(str(len(self.state.glitches)))

    def _check_flapping(self) -> None:
        if not self.state.is_flapping():
            return
        window_min = int(self.state.flap_window_sec / 60)
        text = (
            f"Сервер обрывался {len(self.state.outages)} раз за сессию "
            f"(порог: {self.state.flap_min_count} за {window_min} мин) — "
            f"возможно, стоит сменить сервер в Happ."
        )
        self.flap_label.setText(text)
        self.flap_banner.show()
        if not self._flap_banner_visible and self.notify_check.isChecked():
            self.tray.showMessage(
                "VpnWatch", "Сервер часто отваливается — стоит сменить в Happ",
                QSystemTrayIcon.Warning, 6000,
            )
        self._flap_banner_visible = True

    def _dismiss_flap_banner(self) -> None:
        self.flap_banner.hide()
        self._flap_banner_visible = False

    def _refresh_stats(self) -> None:
        self.uptime_label.setText(f"{self.state.uptime_pct():.1f}%")
        self.outage_count_label.setText(str(len(self.state.outages)))
        self.downtime_label.setText(format_duration(self.state.total_downtime_sec()))
        self.longest_label.setText(format_duration(self.state.longest_outage_sec()))
        self.glitch_count_label.setText(str(len(self.state.glitches)))

        if self._down_since is not None:
            live = (datetime.now() - self._down_since).total_seconds()
            self.status_label.setText(f"🔴 Обрыв связи ({format_duration(live)})")

    # ---------- настройки ----------

    def _on_interval_changed(self, value: int) -> None:
        self.state.interval_sec = float(value)
        self.settings.setValue("interval_sec", value)

    def _on_targets_changed(self) -> None:
        raw = self.targets_edit.text()
        parsed = [t.strip() for t in raw.split(",") if t.strip()]
        if not parsed:
            parsed = list(DEFAULT_TARGETS)
            self.targets_edit.setText(", ".join(parsed))
        self.state.targets = parsed
        self.settings.setValue("targets", ", ".join(parsed))

    def _on_flap_settings_changed(self, _value: int) -> None:
        self.state.flap_min_count = self.flap_count_spin.value()
        self.state.flap_window_sec = self.flap_window_spin.value() * 60

    def _autostart_reg_path(self):
        import winreg
        return winreg.HKEY_CURRENT_USER, r"Software\Microsoft\Windows\CurrentVersion\Run"

    def _is_autostart_enabled(self) -> bool:
        if sys.platform != "win32":
            return False
        import winreg
        hive, path = self._autostart_reg_path()
        try:
            with winreg.OpenKey(hive, path, 0, winreg.KEY_READ) as key:
                winreg.QueryValueEx(key, APP_NAME)
                return True
        except FileNotFoundError:
            return False

    def _on_autostart_toggled(self, enabled: bool) -> None:
        if sys.platform != "win32":
            return
        import winreg
        hive, path = self._autostart_reg_path()
        with winreg.OpenKey(hive, path, 0, winreg.KEY_SET_VALUE) as key:
            if enabled:
                target = f'"{sys.executable}" "{Path(__file__).resolve()}"'
                winreg.SetValueEx(key, APP_NAME, 0, winreg.REG_SZ, target)
            else:
                try:
                    winreg.DeleteValue(key, APP_NAME)
                except FileNotFoundError:
                    pass

    # ---------- окно / трей ----------

    def _on_tray_activated(self, reason) -> None:
        if reason == QSystemTrayIcon.Trigger:
            self._show_window()

    def _show_window(self) -> None:
        self.showNormal()
        self.activateWindow()

    def closeEvent(self, event) -> None:  # noqa: N802
        if self._closing_to_tray:
            event.ignore()
            self.hide()
            self.tray.showMessage(
                "VpnWatch", "Мониторинг продолжается в трее", QSystemTrayIcon.Information, 3000
            )
        else:
            event.accept()

    def _quit(self) -> None:
        self._closing_to_tray = False
        self.worker.stop()
        self.tray.hide()
        self.hide()
        if self.worker.isRunning():
            self.worker.finished.connect(QApplication.instance().quit)
        else:
            QApplication.quit()


def main() -> None:
    app = QApplication(sys.argv)
    app.setQuitOnLastWindowClosed(False)
    window = MainWindow()
    apply_theme(window, 'VpnWatch', 'Спокойствие в сети. Стабильность и история подключения.', ())
    if not window.settings.value("start_minimized", False, type=bool):
        window.show()
    sys.exit(app.exec())


if __name__ == "__main__":
    main()
