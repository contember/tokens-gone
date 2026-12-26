import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { ApiData, Filters, UsageRow } from './types';
import {
  activityStats,
  applyFilters,
  daily,
  dayStatsToHeatmap,
  estimateMissingActivity,
  promptDaysToHeatmap,
  recentBurn,
  sessions,
  type Totals,
} from './aggregate';
import { fmtMoney } from './format';
import { localDayRange, selectedLocalDay, shiftLocalDay } from './dates';
import { ActiveFilters } from './components/ActiveFilters';
import { ActivityHeatmap, type HeatmapMode } from './components/ActivityHeatmap';
import { BreakdownTable } from './components/BreakdownTable';
import { Hero } from './components/Hero';
import { HourGrid } from './components/HourGrid';
import { errorMessage, SessionDetail } from './components/SessionDetail';
import { SessionTable } from './components/SessionTable';
import { RequestTable } from './components/RequestTable';
import type { SessionInfo } from './aggregate';
import { StatStrip } from './components/StatStrip';
import { Timeline } from './components/Timeline';

const EMPTY_FILTERS: Filters = {
  from: null,
  to: null,
  projects: new Set(),
  models: new Set(),
  harnesses: new Set(),
};

const LIVE_REFRESH_INTERVAL_MS = 5000;

export function App() {
  const [data, setData] = useState<ApiData | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [refreshing, setRefreshing] = useState(false);
  const [autoRefresh, setAutoRefresh] = useState(false);

  async function load() {
    const r = await fetchOk('/api/data');
    const body: ApiData = await r.json();
    setData(body);
    setErr(null);
  }

  useEffect(() => {
    load().catch((e) => setErr(errorText(e)));
  }, []);

  async function refresh() {
    setRefreshing(true);
    try {
      await fetchOk('/api/refresh', { method: 'POST' });
      await load();
    } catch (e) {
      setErr(errorText(e));
    } finally {
      setRefreshing(false);
    }
  }

  // Auto-refresh tick. The interval starts immediately when toggled on,
  // and `refresh` already guards against overlapping calls via local
  // state — but we still skip ticks while one is in flight so a slow
  // scan doesn't queue up.
  useEffect(() => {
    if (!autoRefresh) return;
    let cancelled = false;
    let inFlight = false;
    const id = setInterval(async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        await refresh();
      } finally {
        if (!cancelled) inFlight = false;
      }
    }, LIVE_REFRESH_INTERVAL_MS);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [autoRefresh]);

  const loadError = err !== null && <LoadError message={err} onRetry={refresh} retrying={refreshing} />;

  if (!data)
    return (
      <div className="app">
        {loadError || <div className="loading">Reading transcripts…</div>}
      </div>
    );

  return (
    <Dashboard
      data={data}
      loadError={loadError}
      filters={filters}
      setFilters={setFilters}
      onRefresh={refresh}
      refreshing={refreshing}
      autoRefresh={autoRefresh}
      onToggleAutoRefresh={() => setAutoRefresh((v) => !v)}
    />
  );
}

/** Fetches `url`; an error status throws with the server's `{ error }` message. */
async function fetchOk(url: string, init?: RequestInit): Promise<Response> {
  const r = await fetch(url, init);
  if (r.ok) return r;
  const body: unknown = await r.json().catch(() => null);
  throw new Error(errorMessage(body) ?? `${r.status} ${r.statusText}`);
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function LoadError({
  message,
  onRetry,
  retrying,
}: {
  message: string;
  onRetry: () => void;
  retrying: boolean;
}) {
  return (
    <div className="error load-error">
      <span role="alert">Could not load usage data. {message}</span>
      {/* Not `disabled`: that would drop keyboard focus on every retry. */}
      <button type="button" onClick={retrying ? undefined : onRetry} aria-disabled={retrying}>
        {retrying ? 'Retrying' : 'Retry'}
      </button>
    </div>
  );
}

function Dashboard({
  data,
  loadError,
  filters,
  setFilters,
  onRefresh,
  refreshing,
  autoRefresh,
  onToggleAutoRefresh,
}: {
  data: ApiData;
  loadError: ReactNode;
  filters: Filters;
  setFilters: (f: Filters) => void;
  onRefresh: () => void;
  refreshing: boolean;
  autoRefresh: boolean;
  onToggleAutoRefresh: () => void;
}) {
  const filtered = useMemo<UsageRow[]>(
    () => applyFilters(data.entries, filters),
    [data.entries, filters],
  );

  // Single hot pass over filtered entries: totals + token-type breakdown
  // + per-entry totals + per-key buckets for the breakdown tables. Doing
  // it in one loop costs the same as one Array.filter iteration; doing it
  // across five useMemos used to dominate render time on 100k+ datasets.
  const aggregates = useMemo(() => {
    const t: Totals = {
      count: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: 0, cost: 0,
    };
    let inputCost = 0, outputCost = 0, cwriteCost = 0, creadCost = 0;
    const byModel = new Map<string, { totals: Totals; entries: UsageRow[] }>();
    const byProject = new Map<string, { totals: Totals; entries: UsageRow[] }>();

    for (let i = 0; i < filtered.length; i++) {
      const e = filtered[i]!;
      const cost = e.ci + e.co + e.cwc + e.crc;

      t.count += e.n;
      t.input += e.i; t.output += e.o; t.cacheWrite += e.cc; t.cacheRead += e.cr;
      t.total += e.i + e.o + e.cc + e.cr;
      t.cost += cost;
      inputCost += e.ci; outputCost += e.co;
      cwriteCost += e.cwc; creadCost += e.crc;

      let m = byModel.get(e.m);
      if (!m) {
        m = { totals: emptyTotals(), entries: [] };
        byModel.set(e.m, m);
      }
      addToTotals(m.totals, e, cost);
      m.entries.push(e);

      let p = byProject.get(e.p);
      if (!p) {
        p = { totals: emptyTotals(), entries: [] };
        byProject.set(e.p, p);
      }
      addToTotals(p.totals, e, cost);
      p.entries.push(e);
    }

    const byModelRows = [...byModel.entries()]
      .map(([key, v]) => ({ key, totals: v.totals, entries: v.entries }))
      .sort((a, b) => b.totals.cost - a.totals.cost);
    const byProjectRows = [...byProject.entries()]
      .map(([key, v]) => ({ key, totals: v.totals, entries: v.entries }))
      .sort((a, b) => b.totals.cost - a.totals.cost);

    return {
      t,
      costByType: { input: inputCost, output: outputCost, cwrite: cwriteCost, cread: creadCost },
      byModelRows,
      byProjectRows,
    };
  }, [filtered]);
  const t = aggregates.t;
  const costByType = aggregates.costByType;

  const [heatmapMode, setHeatmapMode] = useState<HeatmapMode>('cost');

  const yearWindow = useMemo(() => {
    const now = Date.now();
    return { from: shiftLocalDay(now, -364), to: shiftLocalDay(now, 1) };
  }, []);

  // Heatmap always covers a full year ending today. Date filters are
  // ignored (so the heatmap context is preserved when drilling in via a
  // cell click), but model/project filters apply.
  const yearDays = useMemo(() => {
    if (data.entries.length === 0) return [];
    const yearEntries = applyFilters(data.entries, {
      from: yearWindow.from,
      to: null,
      projects: filters.projects,
      models: filters.models,
      harnesses: filters.harnesses,
    });
    return daily(yearEntries, yearWindow.from, yearWindow.to);
  }, [data.entries, filters.projects, filters.models, filters.harnesses, yearWindow]);

  // Prompt history is independent of session JSONLs and survives Claude
  // Code's cleanupPeriodDays sweep — so this is the only data source that
  // covers periods where session files have been pruned.
  const promptHeatmap = useMemo(
    () =>
      promptDaysToHeatmap(
        data.promptActivity ?? [],
        yearWindow.from,
        yearWindow.to,
        filters.projects,
      ),
    [data.promptActivity, filters.projects, yearWindow],
  );

  // Detect days where prompts exist but session entries don't — and put a
  // rough cost on them so the user has a sense of how much the cleanup
  // sweep cost them in lost accounting.
  const missingActivity = useMemo(
    () =>
      estimateMissingActivity(
        data.entries,
        data.promptActivity ?? [],
        yearWindow.from,
        yearWindow.to,
      ),
    [data.entries, data.promptActivity, yearWindow],
  );

  const costHeatmap = useMemo(
    () => dayStatsToHeatmap(yearDays, missingActivity.byDate),
    [yearDays, missingActivity],
  );
  const heatmapDays = heatmapMode === 'cost' ? costHeatmap : promptHeatmap;

  const stats = useMemo(() => activityStats(yearDays), [yearDays]);
  const burn = useMemo(() => recentBurn(filtered), [filtered]);

  // Currently-selected single-day filter — used to ring the heatmap cell.
  const selectedDayMs = useMemo<number | null>(
    () => selectedLocalDay(filters.from, filters.to),
    [filters.from, filters.to],
  );

  function toggleDay(dayMs: number | null) {
    if (dayMs === null) {
      setFilters({ ...filters, from: null, to: null });
    } else {
      setFilters({ ...filters, ...localDayRange(dayMs) });
    }
  }

  function toggleFilter(key: 'projects' | 'models', value: string) {
    const next = new Set(filters[key]);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    setFilters({ ...filters, [key]: next });
  }

  const byModelRows = aggregates.byModelRows;
  const byProjectRows = aggregates.byProjectRows;
  const sess = useMemo(() => sessions(filtered, data.sessionMeta), [filtered, data.sessionMeta]);
  const [selectedSession, setSelectedSession] = useState<SessionInfo | null>(null);

  function selectSessionById(sessionId: string) {
    const visibleSession = sess.find((session) => session.s === sessionId);
    if (visibleSession) {
      setSelectedSession(visibleSession);
      return;
    }
    const rows = data.entries.filter((entry) => entry.s === sessionId);
    const fallback = sessions(rows, data.sessionMeta)[0];
    if (fallback) setSelectedSession(fallback);
  }

  const contextLine = useMemo(() => {
    if (filtered.length === 0) return 'no entries match filters';
    const first = new Date(filtered[0]!.t);
    const last = new Date(filtered[filtered.length - 1]!.t);
    const fmt = (d: Date) =>
      d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
    if (first.toDateString() === last.toDateString()) return fmt(first);
    return `${fmt(first)} → ${fmt(last)}`;
  }, [filtered]);

  return (
    <div className="app">
      <header className="app-head">
        <div className="brand">
          <span className="brand-mark">tokens-gone</span>
          <span className="brand-sub">Agent usage</span>
        </div>
        <div className="right">
          <span>
            <span className="stat-dot" />
            {data.requests.toLocaleString()} entries · {data.stats.files} files · {data.stats.tookMs}ms
          </span>
          <button
            className={`live-toggle${autoRefresh ? ' active' : ''}`}
            onClick={onToggleAutoRefresh}
            title={
              autoRefresh
                ? 'Disable 5s auto-refresh'
                : 'Auto-refresh every 5s and extrapolate spend between ticks'
            }
          >
            <span className="live-dot" aria-hidden />
            {autoRefresh ? 'Live' : 'Go live'}
          </button>
          <button
            className={`refresh${refreshing ? ' spinning' : ''}`}
            onClick={onRefresh}
            disabled={refreshing}
          >
            {refreshing ? 'Refreshing' : 'Refresh'}
          </button>
        </div>
      </header>

      {loadError}

      <ActiveFilters filters={filters} setFilters={setFilters} entries={data.entries} />

      <Hero totals={t} costByType={costByType} contextLine={contextLine} live={autoRefresh} />

      <div className="section">
        <div className="section-head">
          <h2>Activity · past year</h2>
          <div className="head-right">
            <span className="meta">click any day to drill in</span>
            <HeatmapModeToggle mode={heatmapMode} onChange={setHeatmapMode} />
          </div>
        </div>
        {missingActivity.affectedDays > 0 && (
          <MissingDataNotice missing={missingActivity} mode={heatmapMode} />
        )}
        <ActivityHeatmap
          days={heatmapDays}
          mode={heatmapMode}
          selectedDayMs={selectedDayMs}
          onDayClick={toggleDay}
        />
        <StatStrip stats={stats} burnPerHour={burn.perHour} />
      </div>

      <div className="section">
        <Timeline entries={filtered} rangeFrom={filters.from} rangeTo={filters.to} />
      </div>

      <div className="section cols-2">
        <BreakdownTable
          rows={byModelRows}
          title="By model"
          keyLabel="Model"
          isModel
          onRowClick={(k) => toggleFilter('models', k)}
          selected={filters.models}
          decomposeBy="type"
        />
        <BreakdownTable
          rows={byProjectRows}
          title="By project"
          keyLabel="Project"
          onRowClick={(k) => toggleFilter('projects', k)}
          selected={filters.projects}
          decomposeBy="model"
        />
      </div>

      <div className="section">
        <div className="section-head">
          <h2>When you work</h2>
          <span className="meta">hour of day × weekday</span>
        </div>
        <HourGrid entries={filtered} />
      </div>

      <div className="section">
        <SessionTable sessions={sess} onSelect={setSelectedSession} />
      </div>

      <div className="section">
        <RequestTable
          filters={filters}
          generatedAt={data.generatedAt}
          sessionMeta={data.sessionMeta}
          onSelectSession={selectSessionById}
        />
      </div>

      {selectedSession && (
        <SessionDetail
          session={selectedSession}
          onClose={() => setSelectedSession(null)}
        />
      )}

      <footer className="app-foot">
        <ThemeSwitch />
      </footer>
    </div>
  );
}

function MissingDataNotice({
  missing,
  mode,
}: {
  missing: {
    affectedDays: number;
    fullyMissingDays: number;
    missingPrompts: number;
    estimatedCost: number;
  };
  mode: HeatmapMode;
}) {
  const partial = missing.affectedDays - missing.fullyMissingDays;
  const dayBreakdown =
    partial > 0
      ? `${missing.fullyMissingDays} fully wiped + ${partial} partial`
      : `${missing.fullyMissingDays} fully wiped`;
  return (
    <div className="missing-notice" role="note">
      <span className="missing-notice-swatch" aria-hidden />
      <span>
        <strong>{missing.affectedDays}</strong> days have orphan prompts —
        their session JSONLs were swept by Claude Code's{' '}
        <code>cleanupPeriodDays</code> ({dayBreakdown}). Prompts survived
        in <code>history.jsonl</code>, so we can{' '}
        {mode === 'cost' ? (
          <>
            estimate lost spend at{' '}
            <strong>~{fmtMoney(missing.estimatedCost)}</strong> across{' '}
            {missing.missingPrompts.toLocaleString()} orphan prompts — rough
            average of cost-per-prompt on days with intact data.
          </>
        ) : (
          <>
            still chart them here. (Cost mode hatches the{' '}
            {missing.fullyMissingDays} fully-wiped days;{' '}
            <strong>~{fmtMoney(missing.estimatedCost)}</strong> est. lost
            spend.)
          </>
        )}
      </span>
    </div>
  );
}

function HeatmapModeToggle({
  mode,
  onChange,
}: {
  mode: HeatmapMode;
  onChange: (m: HeatmapMode) => void;
}) {
  return (
    <div className="seg-switch" role="group" aria-label="Heatmap metric">
      <button
        type="button"
        aria-pressed={mode === 'cost'}
        onClick={() => onChange('cost')}
        title="Color cells by cost (incomplete past cleanup window)"
      >
        Cost
      </button>
      <button
        type="button"
        aria-pressed={mode === 'prompts'}
        onClick={() => onChange('prompts')}
        title="Color cells by prompt count (complete history)"
      >
        Prompts
      </button>
    </div>
  );
}

type ThemePref = 'system' | 'light' | 'dark';

function readThemePref(): ThemePref {
  try {
    const stored = localStorage.getItem('theme');
    if (stored === 'light' || stored === 'dark') return stored;
  } catch {}
  return 'system';
}

function applyTheme(pref: ThemePref): void {
  const resolved =
    pref === 'system'
      ? matchMedia('(prefers-color-scheme: light)').matches
        ? 'light'
        : 'dark'
      : pref;
  document.documentElement.dataset.theme = resolved;
}

function ThemeSwitch() {
  const [pref, setPref] = useState<ThemePref>(readThemePref);

  useEffect(() => {
    applyTheme(pref);
    if (pref !== 'system') return;
    const mq = matchMedia('(prefers-color-scheme: light)');
    const onChange = () => applyTheme('system');
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [pref]);

  function pick(next: ThemePref) {
    setPref(next);
    try {
      if (next === 'system') localStorage.removeItem('theme');
      else localStorage.setItem('theme', next);
    } catch {}
  }

  const opts: ThemePref[] = ['system', 'light', 'dark'];
  return (
    <div className="theme-switch" role="group" aria-label="Theme">
      <span className="lbl">Theme</span>
      <div className="group">
        {opts.map((o) => (
          <button
            key={o}
            type="button"
            aria-pressed={pref === o}
            onClick={() => pick(o)}
          >
            {o[0]!.toUpperCase() + o.slice(1)}
          </button>
        ))}
      </div>
    </div>
  );
}

function emptyTotals(): Totals {
  return { count: 0, input: 0, output: 0, cacheWrite: 0, cacheRead: 0, total: 0, cost: 0 };
}

function addToTotals(t: Totals, e: UsageRow, cost: number): void {
  t.count += e.n;
  t.input += e.i;
  t.output += e.o;
  t.cacheWrite += e.cc;
  t.cacheRead += e.cr;
  t.total += e.i + e.o + e.cc + e.cr;
  t.cost += cost;
}
