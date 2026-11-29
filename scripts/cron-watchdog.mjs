// BS-01 / G-20 (b53b): slot-aware watchdog for cron.yml, run by .github/workflows/cron-fallback.yml.
// For each cron.yml job, take the newest scheduled slot at or before now. If that slot is more than
// GRACE_MIN minutes past and the job has no success completed at or after the slot, dispatch it.
// track-record is idempotent per 6-hour slot (b53 slot key); broker-sync runs once a day.
// Uses only the workflow's GITHUB_TOKEN (GH_TOKEN). Reads no repo secrets and calls no app route.
export const GRACE_MIN = 45;
export const MAX_DISPATCHES_PER_SLOT = 2;

function aucklandWall(ms) {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Pacific/Auckland",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ms));
  const read = (type) => parts.find((part) => part.type === type)?.value ?? "";
  return { hour: Number(read("hour")), minute: Number(read("minute")) };
}

function isCaptureSlot(wall) {
  const minutes = wall.hour * 60 + wall.minute;
  if (minutes < 6 * 60 + 7 || minutes > 23 * 60 + 59) return false;
  return wall.minute === 7 || wall.minute === 27 || wall.minute === 47;
}

/** Latest :07/:27/:47 slot from 17:07 UTC through 10:47 UTC whose Auckland clock is inside 06:07–23:59. */
export function latestAucklandCapture(now) {
  const t = new Date(now).getTime();
  const anchor = new Date(t);
  let best = null;
  const hours = [17, 18, 19, 20, 21, 22, 23, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  for (let day = -2; day <= 1; day++) {
    for (const hour of hours) {
      for (const minute of [7, 27, 47]) {
        const utc = Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), anchor.getUTCDate() + day, hour, minute, 0, 0);
        if (utc > t) continue;
        if (!isCaptureSlot(aucklandWall(utc))) continue;
        if (best == null || utc > best) best = utc;
      }
    }
  }
  return best ?? latestDaily(t, 17, 7);
}

/**
 * A daily-prices job is on time only when its log shows ran=true and inserted>0, or complete=true.
 * A ran=false no-op is not success, even when the GitHub job conclusion is success.
 */
export function dailyPricesOnTime(text) {
  const source = String(text || "");
  const re = /\[daily-prices\] ran=(true|false) inserted=(\d+) gaps=\d+ deferred=\d+ credits=\d+ complete=(true|false)/g;
  let last = null;
  for (const match of source.matchAll(re)) last = match;
  if (!last) return false;
  const ran = last[1] === "true";
  const inserted = Number(last[2]);
  const complete = last[3] === "true";
  return (ran && inserted > 0) || complete;
}

export const JOBS = [
  { job: "broker-sync", slot: (now) => latestDaily(now, 16, 7) }, // cron.yml "7 16 * * *" (05:07 NZDT)
  { job: "track-record", slot: (now) => latestEvery6h(now, 23) }, // cron.yml "23 */6 * * *"
  { job: "daily-prices", slot: (now) => latestAucklandCapture(now) }, // every 20 min, 06:07–23:59 Auckland
];

export function latestDaily(now, h, m) {
  const d = new Date(now);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, m);
  if (t > d.getTime()) t -= 86_400_000;
  return t;
}

export function latestEvery6h(now, m) {
  const d = new Date(now);
  let t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), Math.floor(d.getUTCHours() / 6) * 6, m);
  if (t > d.getTime()) t -= 6 * 3_600_000;
  return t;
}

/**
 * Pure decision. successes: ISO completed_at of this job's successful runs. dispatchesSince: number of
 * cron.yml workflow_dispatch runs created at or after the slot. busy: a cron.yml run is queued/running.
 */
export function decide({ now, slot, successes, dispatchesSince = 0, busy = false }) {
  const t = new Date(now).getTime();
  if (t - slot <= GRACE_MIN * 60_000) return { dispatch: false, reason: "within grace" };
  if (successes.some((s) => Date.parse(s) >= slot)) return { dispatch: false, reason: "on time" };
  if (busy) return { dispatch: false, reason: "cron.yml run queued or running" };
  if (dispatchesSince >= MAX_DISPATCHES_PER_SLOT) return { dispatch: false, reason: "dispatch limit for this slot" };
  return { dispatch: true, reason: "slot missed" };
}

async function main() {
  const repo = process.env.REPO;
  const token = process.env.GH_TOKEN;
  const api = async (path, init = {}) => {
    const r = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", ...(init.headers || {}) },
    });
    if (!r.ok) throw new Error(`${init.method || "GET"} ${path}: HTTP ${r.status}`);
    return r.status === 204 ? null : r.json();
  };
  const apiText = async (path) => {
    const r = await fetch(`https://api.github.com/repos/${repo}${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
    });
    if (!r.ok) return "";
    return r.text();
  };
  const now = Date.now();
  const runs = (await api("/actions/workflows/cron.yml/runs?per_page=40")).workflow_runs;
  const busy = runs.some((r) => r.status === "queued" || r.status === "in_progress");
  const jobsByRun = new Map();
  for (const r of runs) jobsByRun.set(r.id, (await api(`/actions/runs/${r.id}/jobs`)).jobs);
  for (const { job, slot: slotOf } of JOBS) {
    const slot = slotOf(now);
    const finished = [...jobsByRun.values()].flat().filter((j) => j.name === job && j.conclusion === "success" && j.completed_at);
    const successes = [];
    for (const j of finished) {
      if (job === "daily-prices") {
        const text = await apiText(`/actions/jobs/${j.id}/logs`);
        if (!dailyPricesOnTime(text)) continue;
      }
      successes.push(j.completed_at);
    }
    const dispatchesSince = runs.filter((r) => r.event === "workflow_dispatch" && Date.parse(r.created_at) >= slot).length;
    const d = decide({ now, slot, successes, dispatchesSince, busy });
    const slotIso = new Date(slot).toISOString();
    if (d.dispatch) {
      console.log(`::notice title=cron-fallback::${job} slot ${slotIso} missed; dispatching cron.yml job=${job}`);
      await api("/actions/workflows/cron.yml/dispatches", { method: "POST", body: JSON.stringify({ ref: "main", inputs: { job } }) });
    } else {
      console.log(`${job} slot ${slotIso}: ${d.reason}`);
    }
  }
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((e) => {
    console.error(String(e?.message || e).slice(0, 200));
    process.exit(1);
  });
}
