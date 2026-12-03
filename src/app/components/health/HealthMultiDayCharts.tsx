'use client';

import {
  ResponsiveContainer,
  BarChart,
  Bar,
  LineChart,
  Line,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ReferenceLine,
} from 'recharts';

interface DayMetric {
  date: string;
  steps: number | null;
  calories: number | null;
  resting_hr: number | null;
  max_hr: number | null;
  sleep_duration_minutes: number | null;
  sleep_deep_minutes: number | null;
  sleep_light_minutes: number | null;
  sleep_rem_minutes: number | null;
  sleep_awake_minutes: number | null;
  sleep_score: number | null;
  body_battery_end: number | null;
  stress_avg: number | null;
  distance_meters: number | null;
  hrv_last_night: number | null;
  hrv_weekly_avg: number | null;
  hrv_status: string | null;
}

interface Props {
  metrics: DayMetric[];
  isDarkMode: boolean;
}

function fmtShortDate(date: string) {
  return new Date(date + 'T12:00:00').toLocaleDateString(undefined, {
    month: 'short',
    day: 'numeric',
  });
}

function fmtMins(mins: number | null): string {
  if (mins == null || mins === 0) return '—';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

const SLEEP_COLORS = {
  deep: '#6366f1',
  light: '#60a5fa',
  rem: '#a78bfa',
  awake: '#fb923c',
};

export default function HealthMultiDayCharts({ metrics, isDarkMode }: Props) {
  const d = isDarkMode;
  const grid   = d ? '#374151' : '#e5e7eb';
  const text   = d ? '#9ca3af' : '#6b7280';
  const card   = `rounded-xl border p-4 ${d ? 'bg-gray-800/60 border-gray-700' : 'bg-gray-50 border-gray-200'}`;
  const title  = `text-xs font-semibold uppercase tracking-wide mb-3 ${d ? 'text-gray-400' : 'text-gray-500'}`;

  // Prepare chart-ready data (oldest → newest)
  const data = [...metrics].sort((a, b) => a.date.localeCompare(b.date)).map((m) => ({
    label:       fmtShortDate(m.date),
    date:        m.date,
    steps:       m.steps,
    calories:    m.calories,
    restingHr:   m.resting_hr,
    maxHr:       m.max_hr,
    sleepTotal:  m.sleep_duration_minutes != null ? +(m.sleep_duration_minutes / 60).toFixed(2) : null,
    sleepDeep:   m.sleep_deep_minutes   != null ? +(m.sleep_deep_minutes   / 60).toFixed(2) : null,
    sleepLight:  m.sleep_light_minutes  != null ? +(m.sleep_light_minutes  / 60).toFixed(2) : null,
    sleepRem:    m.sleep_rem_minutes    != null ? +(m.sleep_rem_minutes    / 60).toFixed(2) : null,
    sleepAwake:  m.sleep_awake_minutes  != null ? +(m.sleep_awake_minutes  / 60).toFixed(2) : null,
    sleepScore:  m.sleep_score,
    bodyBattery: m.body_battery_end,
    stress:      m.stress_avg,
    hrv:         m.hrv_last_night ?? m.hrv_weekly_avg,
    distance:    m.distance_meters != null ? +(m.distance_meters / 1000).toFixed(2) : null,
  }));

  const hasSteps    = data.some((r) => r.steps    != null);
  const hasSleep    = data.some((r) => r.sleepTotal != null);
  const hasHr       = data.some((r) => r.restingHr != null);
  const hasHrv      = data.some((r) => r.hrv       != null);
  const hasBattery  = data.some((r) => r.bodyBattery != null);
  const hasStress   = data.some((r) => r.stress    != null);

  const tooltipStyle = {
    backgroundColor: d ? '#1f2937' : '#ffffff',
    border: `1px solid ${d ? '#374151' : '#e5e7eb'}`,
    borderRadius: 8,
    fontSize: 12,
    color: d ? '#f3f4f6' : '#111827',
  };

  const axisProps = {
    tick: { fontSize: 11, fill: text },
    axisLine: { stroke: grid },
    tickLine: false,
  };

  return (
    <div className="space-y-4">

      {/* ── Steps ──────────────────────────────────────────────── */}
      {hasSteps && (
        <div className={card}>
          <p className={title}>👟 Steps</p>
          <ResponsiveContainer width="100%" height={160}>
            <BarChart data={data} barCategoryGap="30%">
              <CartesianGrid vertical={false} stroke={grid} />
              <XAxis dataKey="label" {...axisProps} />
              <YAxis {...axisProps} tickFormatter={(v) => v >= 1000 ? `${(v / 1000).toFixed(0)}k` : v} />
              <Tooltip
                contentStyle={tooltipStyle}
                formatter={(v: number) => [v?.toLocaleString(), 'Steps']}
              />
              <Bar dataKey="steps" fill="#3b82f6" radius={[4, 4, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}

      {/* ── Sleep ──────────────────────────────────────────────── */}
      {hasSleep && (
        <div className={card}>
          <p className={title}>😴 Sleep (hours)</p>
          <ResponsiveContainer width="100%" height={160}>
            <BarChart data={data} barCategoryGap="30%" stackOffset="none">
              <CartesianGrid vertical={false} stroke={grid} />
              <XAxis dataKey="label" {...axisProps} />
              <YAxis {...axisProps} tickFormatter={(v) => `${v}h`} />
              <Tooltip
                contentStyle={tooltipStyle}
                formatter={(v: number, name: string) => [`${v}h`, name]}
              />
              <Legend wrapperStyle={{ fontSize: 11, color: text }} />
              <ReferenceLine y={8} stroke={d ? '#4b5563' : '#d1d5db'} strokeDasharray="3 3" />
              <Bar dataKey="sleepDeep"  name="Deep"  stackId="s" fill={SLEEP_COLORS.deep}  radius={[0, 0, 0, 0]} />
              <Bar dataKey="sleepRem"   name="REM"   stackId="s" fill={SLEEP_COLORS.rem}   radius={[0, 0, 0, 0]} />
              <Bar dataKey="sleepLight" name="Light" stackId="s" fill={SLEEP_COLORS.light} radius={[0, 0, 0, 0]} />
              <Bar dataKey="sleepAwake" name="Awake" stackId="s" fill={SLEEP_COLORS.awake} radius={[4, 4, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      )}

      {/* ── Heart Rate ─────────────────────────────────────────── */}
      {hasHr && (
        <div className={card}>
          <p className={title}>❤️ Heart Rate (bpm)</p>
          <ResponsiveContainer width="100%" height={160}>
            <LineChart data={data}>
              <CartesianGrid vertical={false} stroke={grid} />
              <XAxis dataKey="label" {...axisProps} />
              <YAxis {...axisProps} domain={['auto', 'auto']} />
              <Tooltip
                contentStyle={tooltipStyle}
                formatter={(v: number, name: string) => [`${v} bpm`, name]}
              />
              <Legend wrapperStyle={{ fontSize: 11, color: text }} />
              <Line
                type="monotone"
                dataKey="restingHr"
                name="Resting HR"
                stroke="#f43f5e"
                strokeWidth={2}
                dot={{ r: 3, fill: '#f43f5e' }}
                connectNulls
              />
              <Line
                type="monotone"
                dataKey="maxHr"
                name="Max HR"
                stroke="#fb923c"
                strokeWidth={2}
                strokeDasharray="4 2"
                dot={{ r: 3, fill: '#fb923c' }}
                connectNulls
              />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}

      {/* ── HRV ────────────────────────────────────────────────── */}
      {hasHrv && (
        <div className={card}>
          <p className={title}>🫀 HRV (ms)</p>
          <ResponsiveContainer width="100%" height={140}>
            <LineChart data={data}>
              <CartesianGrid vertical={false} stroke={grid} />
              <XAxis dataKey="label" {...axisProps} />
              <YAxis {...axisProps} domain={['auto', 'auto']} />
              <Tooltip
                contentStyle={tooltipStyle}
                formatter={(v: number) => [`${v} ms`, 'HRV']}
              />
              <Line
                type="monotone"
                dataKey="hrv"
                name="HRV"
                stroke="#8b5cf6"
                strokeWidth={2}
                dot={{ r: 3, fill: '#8b5cf6' }}
                connectNulls
              />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}

      {/* ── Body Battery & Stress ──────────────────────────────── */}
      {(hasBattery || hasStress) && (
        <div className={card}>
          <p className={title}>⚡ Body Battery &amp; Stress</p>
          <ResponsiveContainer width="100%" height={140}>
            <LineChart data={data}>
              <CartesianGrid vertical={false} stroke={grid} />
              <XAxis dataKey="label" {...axisProps} />
              <YAxis {...axisProps} domain={[0, 100]} />
              <Tooltip
                contentStyle={tooltipStyle}
                formatter={(v: number, name: string) => [`${v}`, name]}
              />
              <Legend wrapperStyle={{ fontSize: 11, color: text }} />
              {hasBattery && (
                <Line
                  type="monotone"
                  dataKey="bodyBattery"
                  name="Body Battery"
                  stroke="#22c55e"
                  strokeWidth={2}
                  dot={{ r: 3, fill: '#22c55e' }}
                  connectNulls
                />
              )}
              {hasStress && (
                <Line
                  type="monotone"
                  dataKey="stress"
                  name="Stress"
                  stroke="#f59e0b"
                  strokeWidth={2}
                  strokeDasharray="4 2"
                  dot={{ r: 3, fill: '#f59e0b' }}
                  connectNulls
                />
              )}
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}

    </div>
  );
}
