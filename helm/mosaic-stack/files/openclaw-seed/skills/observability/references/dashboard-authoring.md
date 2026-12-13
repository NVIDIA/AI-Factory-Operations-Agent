# Grafana Dashboard Authoring and Validation

Dashboard creation (`dashboard_create` / `grafana_dashboard_create`) is permitted in **View mode** because it saves visualizations without mutating monitored infrastructure. Never ask operators to import raw JSON manually when dashboard tools are registered.

## 5-Step Authoring Sequence (Prometheus, VictoriaMetrics, and Loki Panels)

1. **Discover datasources**:
   - Call `dashboard_list` or `grafana_dashboard_presets` first. Both return `datasources` (even when a dashboard search returns zero hits).
   - Keep **dashboard UIDs**, **datasource UIDs**, and **Loki source labels** distinct. Preserve VictoriaMetrics's discovered plugin type (`prometheus` or `victoriametrics-metrics-datasource`).
2. **Construct explicit `panels` array**:
   - For Prometheus/VictoriaMetrics panels, use a discovered datasource or the configured default with validated PromQL/MetricsQL.
   - For Loki panels, set `datasource: {"type": "loki", "uid": "<discovered-uid>"}` with a grounded non-empty LogQL `query`, and set `visualization: "logs"` for raw log lines.
3. **Resolve validation errors from tool evidence**:
   - Every panel is validated against its datasource and UI proxy before saving. If validation fails, inspect the returned issues and `availableDatasources`, then fix the UID/type/query from those choices. Never guess a UID or repeat an identical failed call.
4. **Verify empty series vs missing datasource**:
   - If a valid query returns empty data, check label names/values and widen an unspecified time window (while preserving any user-specified incident window), stating the window checked.
5. **Confirm creation**:
   - Claim success only when the tool returns `created: true` and all requested metric/log sources are represented accurately. Report any unavailable panel source explicitly rather than substituting unrelated metrics.
