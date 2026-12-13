# Historical Log Investigation with Loki (`observability_log_labels` & `observability_logs`)

## Source Discovery & Stream Selector Rules

1. **Discover labels and values first**:
   - Call `observability_log_labels` to list label names, then inspect relevant label values to confirm which hosts, namespaces, or services actually ship logs. Schema label names alone are not a source inventory.
   - Never assume Slurm, systemd, or job logs are collected at a site without verifying label values.
2. **Non-empty LogQL stream matcher**:
   - Every Loki stream selector must contain at least one label matcher that cannot match an empty string (for example `{namespace="mosaic"}` or `{host=~"dgx-.+"}`).
   - A rejected LogQL query is not a connectivity failure — inspect selector syntax and parameters before retrying.
3. **Scope preservation**:
   - Retain the user's requested host/service source constraints across follow-up turns; changing the time window or filtering for error keywords does not authorize broadening to unrelated log sources.

## Time Windows, Limits, and Numeric Aggregations

- **Window & entry caps**: Default window is `1h` (maximum `24h`); default entry limit is `100` (maximum `1000`). Pass explicit ISO 8601 `start` and `end` timestamps for older incidents.
- **Handling `limitReached`**: When `limitReached: true`, additional matching lines exist; narrow the time window or add pipeline filters rather than inferring total log volume from the capped entry count. Returned timestamps preserve Loki nanosecond strings.
- **Numeric LogQL (`count_over_time`, `rate`)**:
  - Use `mode: "instant"` for a single evaluation at `end` with the lookback inside the LogQL range vector.
  - Use default range mode (`start`, `end`, optional `step` in seconds) for trends.
  - Aggregate across streams when reporting totals, and distinguish counts over log timestamps from collector/Loki ingestion-rate metrics.
