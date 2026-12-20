// Prometheus text counters. Label sets are capped so a hostile or buggy tool name cannot grow memory without bound:
// past MAX_SERIES distinct series, new ones are folded into one "overflow" series per metric.
export const MAX_SERIES = 1000;

const counters = new Map(); // metric -> Map(labelString -> value)
let total = 0;

const esc = (v) => String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
export const labelString = (labels) => Object.entries(labels).map(([k, v]) => `${k}="${esc(String(v).slice(0, 100))}"`).join(",");

export function inc(metric, labels = {}, by = 1) {
  let series = counters.get(metric);
  if (!series) { series = new Map(); counters.set(metric, series); }
  let key = labelString(labels);
  if (!series.has(key) && total >= MAX_SERIES) key = 'overflow="true"';
  if (!series.has(key)) total++;
  series.set(key, (series.get(key) ?? 0) + by);
}

export const resetMetrics = () => { counters.clear(); total = 0; };

const HELP = {
  acctmux_calls_total: "Tool calls forwarded to an upstream account, by outcome (ok, tool_error, router_error, auth, exception).",
  acctmux_child_starts_total: "Upstream child processes started.",
  acctmux_child_failures_total: "Upstream child processes that failed to start or log in.",
  acctmux_pool_cooldown_members: "Pool members cooling down after a quota error.",
};

// `gauges` are computed by the caller at scrape time: [{ name, labels, value }].
export function render(gauges = []) {
  const out = [];
  for (const [metric, series] of counters) {
    out.push(`# HELP ${metric} ${HELP[metric] ?? metric}`, `# TYPE ${metric} counter`);
    for (const [labels, v] of series) out.push(`${metric}${labels ? `{${labels}}` : ""} ${v}`);
  }
  const byName = new Map();
  for (const g of gauges) byName.set(g.name, [...(byName.get(g.name) ?? []), g]);
  for (const [name, list] of byName) {
    out.push(`# HELP ${name} ${HELP[name] ?? name}`, `# TYPE ${name} gauge`);
    for (const g of list) out.push(`${name}${g.labels ? `{${labelString(g.labels)}}` : ""} ${g.value}`);
  }
  return out.join("\n") + "\n";
}
