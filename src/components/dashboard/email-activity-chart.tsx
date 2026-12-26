"use client";

import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { DashboardActivityPoint } from "@/lib/dashboard";

function ActivityTooltip({
  active,
  label,
  payload,
}: {
  active?: boolean;
  label?: string;
  payload?: Array<{ color?: string; name?: string; value?: number }>;
}) {
  if (!active || !payload?.length) return null;

  return (
    <div className="activity-tooltip">
      <strong>{label}</strong>
      {payload.map((entry, index) => (
        <span key={entry.name ?? index}>
          <i style={{ backgroundColor: entry.color }} />
          {entry.name}: {(entry.value ?? 0).toLocaleString("en-AU")}
        </span>
      ))}
    </div>
  );
}

function formatActivityAxisTick(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`;
  if (value >= 1_000) return `${Number((value / 1_000).toFixed(1))}K`;
  return String(value);
}

export function EmailActivityChart({ data }: { data: DashboardActivityPoint[] }) {
  return (
    <div className="activity-chart" role="img" aria-label="Delivered, opened, and clicked email events">
      <ResponsiveContainer height="100%" width="100%">
        <BarChart accessibilityLayer barCategoryGap="18%" barGap={1} data={data} margin={{ bottom: 0, left: -12, right: 4, top: 8 }}>
          <CartesianGrid stroke="var(--line)" strokeDasharray="2 4" vertical={false} />
          <XAxis axisLine={false} dataKey="date" interval="preserveStartEnd" tick={{ fill: "var(--ink-muted)", fontSize: 11 }} tickLine={false} />
          <YAxis allowDecimals={false} axisLine={false} tick={{ fill: "var(--ink-muted)", fontSize: 11 }} tickFormatter={formatActivityAxisTick} tickLine={false} width={42} />
          <Tooltip content={<ActivityTooltip />} cursor={{ fill: "var(--paper-dark)", opacity: 0.35 }} />
          {/* Side by side: an opened email was also delivered, so stacking counts it twice. */}
          <Bar dataKey="delivered" fill="var(--postal-blue)" isAnimationActive={false} name="Delivered" />
          <Bar dataKey="opened" fill="var(--chart-opened)" isAnimationActive={false} name="Opened" />
          <Bar dataKey="clicked" fill="var(--chart-clicked)" isAnimationActive={false} name="Clicked" />
        </BarChart>
      </ResponsiveContainer>
    </div>
  );
}
