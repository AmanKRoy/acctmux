// Prometheus text counters. Label sets are capped per metric so a hostile or buggy tool name cannot grow memory without
// bound and one noisy metric cannot starve another. Metrics keyed only by upstream (child starts, failures) never fold:
// their series count is bounded by the config. For acctmux_calls_total only the tool label folds, to tool="other", so
// the upstream and outcome stay visible; any other metric past its cap falls into one overflow="true" series.
export const MAX_SERIES = 1000;
const FOLD_TOOL = new Set(["acctmux_calls_total"]);
const NEVER_FOLD = new Set(["acctmux_child_starts_total", "acctmux_child_failures_total"]);
const MAX_LABEL = 100;

const counters = new Map(); // metric -> Map(labelString -> value)

// Cuts to MAX_LABEL code points (never inside a surrogate pair) and replaces any lone surrogate.
const LONE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const clip = (v) => Array.from(String(v).slice(0, MAX_LABEL * 2).replace(LONE, "")).slice(0, MAX_LABEL).join("");
const esc = (v) => String(v).replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
export const labelString = (labels) => Object.entries(labels).map(([k, v]) => `${k}="${esc(clip(v))}"`).join(",");

export function inc(metric, labels = {}, by = 1) {
  let series = counters.get(metric);
  if (!series) { series = new Map(); counters.set(metric, series); }
  let key = labelString(labels);
  if (!series.has(key) && !NEVER_FOLD.has(metric) && series.size >= MAX_SERIES) {
    key = FOLD_TOOL.has(metric) && "tool" in labels ? labelString({ ...labels, tool: "other" }) : 'overflow="true"';
  }
  series.set(key, (series.get(key) ?? 0) + by);
}

export const resetMetrics = () => counters.clear();

const HELP = {
  acctmux_calls_total: "Tool calls forwarded to an upstream account, by outcome (ok, tool_error, router_error, rate_limited, breaker_open, auth, exception).",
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
