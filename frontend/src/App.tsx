import { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  ArrowDownToLine,
  ArrowUpRight,
  Bell,
  Check,
  ChevronRight,
  Clock,
  Download,
  FolderOpen,
  Globe,
  History,
  Loader2,
  LogOut,
  Moon,
  Pause,
  Play,
  Radio,
  Settings2,
  ShieldCheck,
  Sun,
  Volume2,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import type { Bootstrap, HistoryRow, Preferences, Snapshot } from "./types";
import { Chart } from "./Chart";
const plural = (value: number, words: [string, string, string]) =>
  `${value} ${words[value % 100 >= 11 && value % 100 <= 14 ? 2 : value % 10 === 1 ? 0 : value % 10 >= 2 && value % 10 <= 4 ? 1 : 2]}`;
const time = (value: string | null) =>
  value
    ? new Date(value).toLocaleTimeString("ru-RU", {
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
    : "Ещё не проверен";
const date = (value: string) =>
  new Date(value).toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
export function duration(value: number) {
  const seconds = Math.max(0, Math.floor(value));
  const h = Math.floor(seconds / 3600),
    m = Math.floor((seconds % 3600) / 60),
    s = seconds % 60;
  return h ? `${h} ч ${m} мин` : m ? `${m} мин ${s} с` : `${s} с`;
}
const statusText = {
  up: "Сайты доступны",
  down: "Обрыв соединения",
  warning: "Проверяем сбой",
  checking: "Проверяем соединение",
  paused: "Мониторинг на паузе",
};
export function App() {
  const api = window.vpnwatch;
  const [data, setData] = useState<Bootstrap | null>(null),
    [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [view, setView] = useState("dashboard");
  const [error, setError] = useState(""),
    [loading, setLoading] = useState(true),
    [busy, setBusy] = useState(false);
  const [now, setNow] = useState(Date.now());
  const [draft, setDraft] = useState<Preferences | null>(null),
    [targetsText, setTargetsText] = useState("");
  const [saved, setSaved] = useState(false),
    [historyType, setHistoryType] = useState("all"),
    [flapDismissed, setFlapDismissed] = useState(false);
  const lock = useRef(false);
  const accept = useCallback(
    (next: Snapshot) =>
      setSnapshot((old) => (old && old.revision > next.revision ? old : next)),
    [],
  );
  const apply = useCallback(
    (next: Bootstrap) => {
      setData(next);
      accept(next.snapshot);
      document.documentElement.dataset.theme = next.preferences.theme;
    },
    [accept],
  );
  const boot = useCallback(async () => {
    if (!api) {
      setError("Откройте VpnWatch.exe для мониторинга соединения.");
      setLoading(false);
      return;
    }
    try {
      const next = await api.bootstrap();
      apply(next);
      setDraft(next.preferences);
      setTargetsText(next.preferences.targets.join("\n"));
      if (next.backend_error) setError(next.backend_error);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [api, apply]);
  useEffect(() => {
    void boot();
    if (!api) return;
    const off = api.onSnapshot(accept),
      offError = api.onError(setError);
    return () => {
      off();
      offError();
    };
  }, [api, boot, accept]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!snapshot?.flapping) setFlapDismissed(false);
  }, [snapshot?.flapping]);
  async function action(task: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    setSaved(false);
    try {
      await task();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
      lock.current = false;
    }
  }
  function page(next: string) {
    setView(next);
    setSaved(false);
    if (next === "settings" && data) {
      setDraft(data.preferences);
      setTargetsText(data.preferences.targets.join("\n"));
    }
  }
  const preferences = data?.preferences;
  const status = snapshot?.status || "checking";
  const offline =
    !!data?.backend_error ||
    (!!error && /остановился|завершён|недоступен/.test(error));
  const actualStatus = offline ? "error" : status;
  const activeDuration = snapshot?.active_outage
    ? Math.max(
        0,
        (now - new Date(snapshot.active_outage.start).getTime()) / 1000,
      )
    : 0;
  const currentDowntime =
    (snapshot?.stats.downtime || 0) +
    (snapshot?.active_outage
      ? Math.max(0, (now - new Date(snapshot.generated_at).getTime()) / 1000)
      : 0);
  const filtered =
    snapshot?.history.filter(
      (row) => historyType === "all" || row.type === historyType,
    ) || [];
  function toggle() {
    void action(async () =>
      apply(await (status === "paused" ? api!.resume() : api!.pause())),
    );
  }
  function theme() {
    void action(async () => {
      const next = await api!.preferences({
        theme: preferences?.theme === "dark" ? "light" : "dark",
      });
      apply(next);
      setDraft((old) =>
        old ? { ...old, theme: next.preferences.theme } : old,
      );
    });
  }
  const metrics = snapshot
    ? [
        {
          label: "Успешных проверок",
          value: snapshot.stats.checks
            ? `${snapshot.stats.success_pct.toFixed(1)}%`
            : "—",
          detail: `${plural(snapshot.stats.checks, ["проверка", "проверки", "проверок"])} за сессию`,
          icon: ShieldCheck,
        },
        {
          label: "Обрывов",
          value: String(snapshot.stats.outages),
          detail: plural(snapshot.stats.glitches, [
            "краткий сбой",
            "кратких сбоя",
            "кратких сбоев",
          ]),
          icon: WifiOff,
        },
        {
          label: "Суммарный простой",
          value: duration(currentDowntime),
          detail: "Только подтверждённые обрывы",
          icon: Clock,
        },
        {
          label: "Самый долгий",
          value: duration(Math.max(snapshot.stats.longest, activeDuration)),
          detail: "В текущей сессии",
          icon: Activity,
        },
      ]
    : [];
  const historyRow = (row: HistoryRow, index: number) => (
    <tr key={`${row.start}-${index}`}>
      <td>
        <span className={`event-type ${row.type}`}>
          {row.type === "outage" ? (
            <WifiOff size={13} />
          ) : (
            <Activity size={13} />
          )}{" "}
          {row.type === "outage" ? "Обрыв" : "Краткий сбой"}
        </span>
      </td>
      <td>{date(row.start)}</td>
      <td>{row.end ? time(row.end) : "—"}</td>
      <td>{row.type === "glitch" ? "Краткий" : duration(row.duration)}</td>
    </tr>
  );
  return (
    <div className="app">
      <aside className="navigation">
        <div className="brand">
          <span>
            <ShieldCheck size={23} />
          </span>
          <div>
            VpnWatch<small>Спокойствие в сети</small>
          </div>
        </div>
        <nav aria-label="Навигация">
          {[
            ["dashboard", "Обзор", Activity],
            ["history", "История", History],
            ["settings", "Настройки", Settings2],
          ].map(([id, label, Icon]) => (
            <button
              key={String(id)}
              className={view === id ? "selected" : ""}
              onClick={() => page(String(id))}
            >
              <Icon size={18} />
              {String(label)}
            </button>
          ))}
        </nav>
        <div className="background-note">
          <Radio size={18} />
          <strong>Работает в фоне</strong>
          <p>Закройте окно — проверки продолжатся в трее.</p>
        </div>
        <button
          className="theme"
          aria-label={
            preferences?.theme === "dark"
              ? "Включить светлую тему"
              : "Включить тёмную тему"
          }
          onClick={theme}
          disabled={busy || !data}
        >
          {preferences?.theme === "dark" ? (
            <Sun size={17} />
          ) : (
            <Moon size={17} />
          )}
          <span>
            {preferences?.theme === "dark" ? "Светлая тема" : "Тёмная тема"}
          </span>
        </button>
        <button
          className="quit"
          onClick={() =>
            void action(async () => {
              await api!.quit();
            })
          }
          disabled={!api || busy}
        >
          <LogOut size={15} />
          <span>Завершить работу</span>
        </button>
      </aside>
      <div className="workspace">
        <header>
          <span>
            VpnWatch
            <ChevronRight size={13} />
            <b>
              {view === "dashboard"
                ? "Обзор"
                : view === "history"
                  ? "История соединения"
                  : "Настройки"}
            </b>
          </span>
          <button
            className="tray-button"
            onClick={() =>
              void action(async () => {
                await api!.tray();
              })
            }
            disabled={!data || busy}
          >
            <ArrowDownToLine size={14} />В трей
          </button>
        </header>
        {error && (
          <div role="alert" className="alert">
            <span>{error}</span>
            <button aria-label="Закрыть сообщение" onClick={() => setError("")}>
              <X size={16} />
            </button>
          </div>
        )}
        {loading ? (
          <div className="loading">
            <Loader2 className="spin" />
            Запускаем мониторинг…
          </div>
        ) : (
          <main>
            <div className="heading">
              <div>
                <p className="eyebrow">
                  {view === "dashboard"
                    ? "СТАБИЛЬНОСТЬ СОЕДИНЕНИЯ"
                    : view === "history"
                      ? "СОБЫТИЯ В СЕТИ"
                      : "ПОД ВАШИ ПРИВЫЧКИ"}
                </p>
                <h1>
                  {view === "dashboard"
                    ? "Всё под наблюдением"
                    : view === "history"
                      ? "История соединения"
                      : "Настройки"}
                </h1>
                <p>
                  {view === "dashboard"
                    ? "Доступность сайтов, задержка и обрывы в одном месте."
                    : view === "history"
                      ? "Обрывы и короткие сбои. Журнал сохраняется между запусками."
                      : "Частота проверок, уведомления и фоновая работа."}
                </p>
              </div>
              {view === "dashboard" && (
                <button
                  className={status === "paused" ? "primary" : "pause"}
                  onClick={toggle}
                  disabled={busy || !data || offline}
                >
                  {status === "paused" ? (
                    <Play size={15} />
                  ) : (
                    <Pause size={15} />
                  )}{" "}
                  {status === "paused" ? "Продолжить" : "Пауза"}
                </button>
              )}
            </div>
            {snapshot?.warning && (
              <div className="warning" role="alert">
                {snapshot.warning}
              </div>
            )}
            {snapshot?.flapping && !flapDismissed && (
              <div className="warning flap">
                <Activity size={18} />
                <div>
                  <strong>Соединение часто прерывается</strong>
                  <p>
                    Несколько обрывов за последние{" "}
                    {preferences?.flap_window_min} минут. Проверьте VPN-сервер
                    или сеть.
                  </p>
                </div>
                <button
                  aria-label="Скрыть предупреждение"
                  onClick={() => setFlapDismissed(true)}
                >
                  <X size={16} />
                </button>
              </div>
            )}
            {view === "dashboard" ? (
              <>
                <section
                  className={`connection-card ${actualStatus}`}
                  aria-label="Статус соединения"
                >
                  <div className="connection-icon">
                    {status === "down" || offline ? (
                      <WifiOff size={29} />
                    ) : status === "paused" ? (
                      <Pause size={29} />
                    ) : (
                      <Wifi size={29} />
                    )}
                  </div>
                  <div className="connection-copy">
                    <span className={`status-tag ${actualStatus}`}>
                      <i />
                      {offline ? "Мониторинг недоступен" : statusText[status]}
                    </span>
                    <h2>
                      {offline
                        ? "Обработчик остановился"
                        : status === "up"
                          ? "Соединение в порядке"
                          : status === "down"
                            ? "Соединение прервалось"
                            : status === "warning"
                              ? "Одна проверка не прошла"
                              : status === "paused"
                                ? "Можно сделать паузу"
                                : "Знакомимся с соединением"}
                    </h2>
                    <p>
                      {offline
                        ? "Перезапустите приложение для продолжения проверок."
                        : status === "up"
                          ? "Хотя бы один из проверенных сайтов доступен."
                          : status === "down"
                            ? `Обрыв длится ${duration(activeDuration)}. Продолжаем проверять.`
                            : status === "warning"
                              ? "Проверим снова, прежде чем считать это обрывом."
                              : status === "paused"
                                ? "Новые проверки не выполняются. История сохранена."
                                : "Проверяем доступность сайтов из вашего списка."}
                    </p>
                  </div>
                  <div className="latency">
                    <strong>
                      {status === "paused" ||
                      offline ||
                      snapshot?.last_latency == null
                        ? "—"
                        : Math.round(snapshot.last_latency)}
                      <span>мс</span>
                    </strong>
                    <small>DNS + соединение + TLS</small>
                  </div>
                </section>
                <div className="metrics">
                  {metrics.map(({ label, value, detail, icon: Icon }) => (
                    <article key={label}>
                      <div>
                        <span>{label}</span>
                        <Icon size={16} />
                      </div>
                      <strong>{value}</strong>
                      <p>{detail}</p>
                    </article>
                  ))}
                </div>
                <section className="panel chart-panel">
                  <div className="panel-heading">
                    <div>
                      <h2>Пульс соединения</h2>
                      <p>
                        {plural(snapshot?.samples.length || 0, [
                          "проверка",
                          "проверки",
                          "проверок",
                        ])}{" "}
                        на графике
                      </p>
                    </div>
                    <span className="chart-legend">
                      <i />
                      Задержка <b />
                      Сбой
                    </span>
                  </div>
                  <Chart samples={snapshot?.samples || []} />
                </section>
                <section className="panel">
                  <div className="panel-heading">
                    <div>
                      <h2>Проверяемые сайты</h2>
                      <p>По очереди. При неудаче пробуем следующий сайт.</p>
                    </div>
                    <button className="link" onClick={() => page("settings")}>
                      Настроить
                      <ArrowUpRight size={14} />
                    </button>
                  </div>
                  <div className="target-list">
                    {snapshot?.targets.map((target) => (
                      <article key={target.name}>
                        <span className="site-symbol">
                          <Globe size={19} />
                        </span>
                        <div>
                          <strong>{target.name}</strong>
                          <p>{time(target.checked)}</p>
                        </div>
                        <span
                          className={`site-state ${target.ok === null ? "unknown" : target.ok ? "up" : "down"}`}
                        >
                          {target.ok === null
                            ? "Ожидает проверки"
                            : target.ok
                              ? `${Math.round(target.latency!)} мс`
                              : "Недоступен"}
                        </span>
                      </article>
                    ))}
                  </div>
                  <p className="note">
                    Это проверка доступности сайтов, а не статуса конкретного
                    VPN-клиента. Содержимое страниц не загружается.
                  </p>
                </section>
              </>
            ) : view === "history" ? (
              <>
                <div className="history-toolbar">
                  <div
                    role="group"
                    aria-label="Тип событий"
                    className="filters"
                  >
                    {[
                      ["all", "Все"],
                      ["outage", "Обрывы"],
                      ["glitch", "Краткие сбои"],
                    ].map(([id, label]) => (
                      <button
                        key={id}
                        aria-pressed={historyType === id}
                        onClick={() => setHistoryType(id)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <button
                    disabled={busy || !snapshot?.history.length}
                    onClick={() =>
                      void action(async () => {
                        if (await api!.exportHistory()) setSaved(true);
                      })
                    }
                  >
                    <Download size={15} />
                    Экспорт CSV
                  </button>
                </div>
                {saved && (
                  <p role="status" className="saved">
                    <Check size={15} />
                    Журнал экспортирован
                  </p>
                )}
                {snapshot?.active_outage && (
                  <div className="active-outage">
                    <WifiOff size={18} />
                    <span>
                      Текущий обрыв с {time(snapshot.active_outage.start)}
                    </span>
                    <strong>{duration(activeDuration)}</strong>
                  </div>
                )}
                {filtered.length ? (
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Событие</th>
                          <th>Начало</th>
                          <th>Завершение</th>
                          <th>Длительность</th>
                        </tr>
                      </thead>
                      <tbody>{filtered.map(historyRow)}</tbody>
                    </table>
                  </div>
                ) : (
                  <div className="empty">
                    <ShieldCheck size={38} />
                    <h2>Пока без событий</h2>
                    <p>Здесь появятся обрывы и краткие сбои соединения.</p>
                  </div>
                )}
                <div className="history-footer">
                  <p>
                    Показаны последние {filtered.length} из не более 500
                    событий. Полные журналы — в CSV-файлах.
                  </p>
                  <button
                    onClick={() =>
                      void action(async () => {
                        await api!.openLogs();
                      })
                    }
                    disabled={busy}
                  >
                    <FolderOpen size={15} />
                    Папка журналов
                  </button>
                </div>
              </>
            ) : (
              draft && (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    void action(async () => {
                      const targets = targetsText
                        .split(/[\n,]+/)
                        .map((value) => value.trim())
                        .filter(Boolean);
                      const next = await api!.preferences({
                        ...draft,
                        paused: snapshot?.status === "paused",
                        targets,
                      });
                      apply(next);
                      setDraft(next.preferences);
                      setTargetsText(next.preferences.targets.join("\n"));
                      setSaved(true);
                    });
                  }}
                  className="settings-form"
                >
                  <fieldset disabled={busy}>
                    <section className="panel">
                      <div className="panel-heading">
                        <div>
                          <h2>Проверки соединения</h2>
                          <p>Список сайтов и частота мониторинга.</p>
                        </div>
                        <Globe size={20} />
                      </div>
                      <label>
                        Проверяемые сайты
                        <textarea
                          aria-label="Проверяемые сайты"
                          rows={4}
                          value={targetsText}
                          onChange={(event) => {
                            setTargetsText(event.target.value);
                            setSaved(false);
                          }}
                          spellCheck={false}
                        />
                      </label>
                      <p className="hint">
                        Один сайт на строку или через запятую, без https://.
                        Необязательный порт: example.com:443. До 20 сайтов.
                      </p>
                      <div className="field-grid">
                        <label>
                          Интервал проверок
                          <select
                            value={draft.interval_sec}
                            onChange={(e) =>
                              setDraft({
                                ...draft,
                                interval_sec: Number(e.target.value),
                              })
                            }
                          >
                            {Array.from(
                              { length: 15 },
                              (_, index) => index + 1,
                            ).map((value) => (
                              <option key={value} value={value}>
                                {value} с
                              </option>
                            ))}
                          </select>
                        </label>
                        <label>
                          Ожидание ответа
                          <select
                            value={draft.timeout_sec}
                            onChange={(e) =>
                              setDraft({
                                ...draft,
                                timeout_sec: Number(e.target.value),
                              })
                            }
                          >
                            {Array.from(
                              { length: 10 },
                              (_, index) => index + 1,
                            ).map((value) => (
                              <option key={value} value={value}>
                                {value} с
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                      <p className="hint">
                        Обрыв подтверждается после двух неудачных проверок
                        подряд. Интервал — пауза после завершения проверки, а не
                        её общий срок.
                      </p>
                    </section>
                    <section className="panel">
                      <div className="panel-heading">
                        <div>
                          <h2>Уведомления</h2>
                          <p>
                            Сообщим, когда связь пропадёт или восстановится.
                          </p>
                        </div>
                        <Bell size={20} />
                      </div>
                      <label className="toggle-row">
                        <span>
                          <Bell size={17} />
                          <span>
                            Уведомления Windows
                            <small>
                              При обрыве, восстановлении и частых сбоях
                            </small>
                          </span>
                        </span>
                        <input
                          type="checkbox"
                          checked={draft.notify}
                          onChange={(e) =>
                            setDraft({ ...draft, notify: e.target.checked })
                          }
                        />
                      </label>
                      <label className="toggle-row">
                        <span>
                          <Volume2 size={17} />
                          <span>
                            Системный звук
                            <small>При обрыве и восстановлении</small>
                          </span>
                        </span>
                        <input
                          type="checkbox"
                          checked={draft.sound}
                          onChange={(e) =>
                            setDraft({ ...draft, sound: e.target.checked })
                          }
                        />
                      </label>
                      <div className="field-grid">
                        <label>
                          Частые обрывы: порог
                          <select
                            value={draft.flap_min_count}
                            onChange={(e) =>
                              setDraft({
                                ...draft,
                                flap_min_count: Number(e.target.value),
                              })
                            }
                          >
                            {Array.from(
                              { length: 9 },
                              (_, index) => index + 2,
                            ).map((value) => (
                              <option key={value} value={value}>
                                {value} обрыва
                              </option>
                            ))}
                          </select>
                        </label>
                        <label>
                          За период
                          <select
                            value={draft.flap_window_min}
                            onChange={(e) =>
                              setDraft({
                                ...draft,
                                flap_window_min: Number(e.target.value),
                              })
                            }
                          >
                            {Array.from(
                              { length: 56 },
                              (_, index) => index + 5,
                            ).map((value) => (
                              <option key={value} value={value}>
                                {value} мин
                              </option>
                            ))}
                          </select>
                        </label>
                      </div>
                    </section>
                    <section className="panel">
                      <div className="panel-heading">
                        <div>
                          <h2>Фоновая работа</h2>
                          <p>Мониторинг продолжается, когда окно закрыто.</p>
                        </div>
                        <Radio size={20} />
                      </div>
                      <label className="toggle-row">
                        <span>Открывать сразу в трее</span>
                        <input
                          type="checkbox"
                          checked={draft.start_minimized}
                          onChange={(e) =>
                            setDraft({
                              ...draft,
                              start_minimized: e.target.checked,
                            })
                          }
                        />
                      </label>
                      <label className="toggle-row">
                        <span>
                          Запускать вместе с Windows
                          <small>Этот переключатель применяется сразу</small>
                        </span>
                        <input
                          type="checkbox"
                          checked={data?.autostart || false}
                          onChange={(e) => {
                            const enabled = e.target.checked;
                            void action(async () => {
                              const autostart = await api!.autostart(enabled);
                              setData((old) =>
                                old ? { ...old, autostart } : old,
                              );
                            });
                          }}
                        />
                      </label>
                      <p className="hint">
                        При закрытии окна интерфейс выгружается. Чтобы полностью
                        выйти, используйте «Завершить работу» или «Выход» в меню
                        трея.
                      </p>
                    </section>
                  </fieldset>
                  <div className="settings-actions">
                    <span className="saved" role="status">
                      {saved && (
                        <>
                          <Check size={16} />
                          Настройки сохранены
                        </>
                      )}
                    </span>
                    <button type="submit" className="primary" disabled={busy}>
                      {busy ? (
                        <Loader2 size={16} className="spin" />
                      ) : (
                        <Check size={16} />
                      )}
                      Сохранить настройки
                    </button>
                  </div>
                </form>
              )
            )}
          </main>
        )}
        <footer>
          <span>
            <i className={actualStatus} />
            {offline ? "Мониторинг недоступен" : statusText[status]}
          </span>
          <span>
            {preferences
              ? `Интервал ${preferences.interval_sec} с · всё локально`
              : "VpnWatch"}
          </span>
        </footer>
      </div>
    </div>
  );
}
