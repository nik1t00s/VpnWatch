export interface Preferences {
  targets: string[];
  interval_sec: number;
  timeout_sec: number;
  flap_min_count: number;
  flap_window_min: number;
  notify: boolean;
  sound: boolean;
  start_minimized: boolean;
  paused: boolean;
  theme: "light" | "dark";
}
export interface Sample {
  at: string;
  latency: number | null;
  target: string;
}
export interface HistoryRow {
  type: "outage" | "glitch";
  start: string;
  end: string | null;
  duration: number;
}
export interface Snapshot {
  revision: number;
  status: "up" | "down" | "warning" | "checking" | "paused";
  last_latency: number | null;
  last_checked: string | null;
  last_target: string | null;
  session_start: string;
  generated_at: string;
  samples: Sample[];
  targets: {
    name: string;
    ok: boolean | null;
    latency: number | null;
    checked: string | null;
  }[];
  stats: {
    success_pct: number;
    checks: number;
    outages: number;
    glitches: number;
    downtime: number;
    longest: number;
  };
  active_outage: { start: string; duration: number } | null;
  flapping: boolean;
  history: HistoryRow[];
  warning: string;
}
export interface Bootstrap {
  preferences: Preferences;
  snapshot: Snapshot;
  logs_directory: string;
  bundled: boolean;
  autostart: boolean;
  backend_error?: string;
}
export interface Api {
  bootstrap(): Promise<Bootstrap>;
  preferences(patch: Partial<Preferences>): Promise<Bootstrap>;
  pause(): Promise<Bootstrap>;
  resume(): Promise<Bootstrap>;
  openLogs(): Promise<boolean>;
  exportHistory(): Promise<boolean>;
  autostart(enabled: boolean): Promise<boolean>;
  tray(): Promise<boolean>;
  quit(): Promise<boolean>;
  onSnapshot(callback: (snapshot: Snapshot) => void): () => void;
  onError(callback: (error: string) => void): () => void;
}
declare global {
  interface Window {
    vpnwatch?: Api;
  }
}
