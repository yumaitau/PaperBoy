"use client";

import { useMemo, useState } from "react";
import { EmailActivityChart } from "@/components/dashboard/email-activity-chart";
import { PaperCard } from "@/components/paper/paper-card";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { DashboardActivityPoint, DashboardBucket } from "@/lib/dashboard";

const legend = [
  { className: "legend-delivered", label: "Delivered" },
  { className: "legend-opened", label: "Opened" },
  { className: "legend-clicked", label: "Clicked" },
];

/**
 * Renders activity in the supplied order, with daily/weekly selection for day buckets.
 * Supply chronological daily points: daily mode passes them through, while weekly
 * mode sums delivered, opened, and clicked counts in consecutive seven-point groups,
 * including a final partial group. It does not sort, fill gaps, or align calendar weeks.
 * Month buckets are already aggregated and pass through without a granularity selector.
 */
export function EmailActivityPanel({
  bucket,
  data,
}: {
  bucket: DashboardBucket;
  data: DashboardActivityPoint[];
}) {
  const [granularity, setGranularity] = useState<"daily" | "weekly">("daily");
  const chartData = useMemo(() => {
    if (bucket === "month" || granularity === "daily") return data;

    const points: DashboardActivityPoint[] = [];
    for (let index = 0; index < data.length; index += 7) {
      const group = data.slice(index, index + 7);
      const first = group[0];
      const last = group.at(-1);
      if (!first || !last) continue;
      points.push({
        clicked: group.reduce((total, point) => total + point.clicked, 0),
        date: first.date === last.date ? first.date : `${first.date}–${last.date}`,
        delivered: group.reduce((total, point) => total + point.delivered, 0),
        opened: group.reduce((total, point) => total + point.opened, 0),
      });
    }
    return points;
  }, [bucket, data, granularity]);

  return (
    <PaperCard className="activity-panel">
      <header className="paper-panel-header">
        <h2>Email activity</h2>
        {bucket === "day" ? (
          <Select
            onValueChange={(value) =>
              setGranularity(value === "weekly" ? "weekly" : "daily")
            }
            value={granularity}
          >
            <SelectTrigger aria-label="Chart granularity" className="paper-select-label">
              {/* Said here as well, or the control is blank until the scripts run. */}
              <SelectValue>{granularity === "weekly" ? "Weekly" : "Daily"}</SelectValue>
            </SelectTrigger>
            <SelectContent align="end">
              <SelectItem value="daily">Daily</SelectItem>
              <SelectItem value="weekly">Weekly</SelectItem>
            </SelectContent>
          </Select>
        ) : (
          <span className="paper-select-label activity-bucket-label">Monthly</span>
        )}
      </header>
      <div aria-label="Chart legend" className="activity-legend">
        {legend.map((item) => (
          <span key={item.label}>
            <i className={item.className} />
            {item.label}
          </span>
        ))}
      </div>
      <EmailActivityChart data={chartData} />
    </PaperCard>
  );
}
