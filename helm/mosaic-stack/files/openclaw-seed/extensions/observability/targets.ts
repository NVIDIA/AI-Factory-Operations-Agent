// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

type Sample = { metric: Record<string, string>; value?: [number, string] };
type Result = {
  status: string;
  data?: { resultType: string; result: Sample[] };
  warnings?: string[];
  isPartial?: boolean;
};

// Count one returned label set per series. A job or instance may occur more than once.
export function targetCounts(query: string, payload: Result) {
  if (query.trim() !== "up" || payload.status !== "success" || payload.data?.resultType !== "vector") return {};
  const rows = payload.data.result;
  if (!Array.isArray(rows) || rows.length === 0) return { targetCoverage: { state: "no_data" } };
  let up = 0;
  let down = 0;
  let unknown = 0;
  let timestamp: number | undefined;
  let mixedTime = false;
  for (const row of rows) {
    const value = row.value;
    if (!value || !Number.isFinite(value[0]) || row.metric?.__name__ !== "up") {
      unknown++;
      continue;
    }
    timestamp ??= value[0];
    if (timestamp !== value[0]) mixedTime = true;
    if (value[1] === "1") up++;
    else if (value[1] === "0") down++;
    else unknown++;
  }
  return {
    targetCoverage: {
      state: unknown || mixedTime || payload.isPartial || payload.warnings?.length ? "incomplete" : "observed",
      timestamp: mixedTime ? null : timestamp ?? null, series: rows.length, up, down, unknown,
    },
  };
}
