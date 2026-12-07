import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { watchProjects } from "../session-watch.mjs";
import { officeSnapshot } from "../src/office-snapshot.ts";
import { iso, multiProjectWorktrees } from "./fixtures/synthetic-watch-fixtures.mjs";

const COLD_SAMPLES = 40;
const WARM_SAMPLES = 100;
const WARMUP_POLLS = 10;
const POLL_MS = 1000;

function percentiles(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (fraction) => Number(sorted[Math.ceil(sorted.length * fraction) - 1].toFixed(3));
  return { p50: at(0.5), p95: at(0.95) };
}

function benchmark(samples, prepare, projectCount) {
  const watch = [], snapshot = [], total = [];
  for (let index = 0; index < samples; index++) {
    const { options, now } = prepare(index);
    const start = performance.now();
    const payload = watchProjects(options);
    const watched = performance.now();
    const result = officeSnapshot(payload, now);
    const finished = performance.now();
    // Keep the measurement honest if a future watcher stops reading any of the expected projects.
    assert.equal(Object.keys(result?.desks ?? {}).length, projectCount);
    assert.equal(result.at, now);
    assert.ok(result.desks.alpha.lanes.some(({ id }) => id === "model-gpt-6-2-astra"));
    assert.ok(result.desks["fixture-studio"].lanes.some(({ id }) => id === "model-o5-mini"));
    watch.push(watched - start);
    snapshot.push(finished - watched);
    total.push(finished - start);
  }
  return { samples, watchProjects: percentiles(watch), officeSnapshot: percentiles(snapshot), sourceToSnapshot: percentiles(total) };
}

/** A deterministic corpus and clock drive wall-clock timings. Cold means empty reader caches, with no OS cache flush. */
export function watchLatencyBaseline() {
  const fixture = multiProjectWorktrees();
  try {
    const projectCount = fixture.workload.coreProjects + fixture.workload.discoveredProjects;
    const cold = benchmark(COLD_SAMPLES, () => ({ options: fixture.createOptions(), now: fixture.now }), projectCount);
    const reader = fixture.createOptions();
    for (let i = 0; i < WARMUP_POLLS; i++) {
      const now = fixture.now + i * POLL_MS;
      officeSnapshot(watchProjects({ ...reader, now }), now);
    }
    const warm = benchmark(WARM_SAMPLES, (index) => {
      const now = fixture.now + (WARMUP_POLLS + index) * POLL_MS;
      return { options: { ...reader, now }, now };
    }, projectCount);
    return {
      benchmark: "watch latency baseline",
      unit: "ms",
      percentileMethod: "nearest rank",
      node: process.version,
      platform: `${process.platform}-${process.arch}`,
      fixture: { now: iso(fixture.now), ...fixture.workload, warmupPolls: WARMUP_POLLS, warmPollIntervalMs: POLL_MS },
      cold,
      warm,
    };
  } finally {
    fixture.cleanup();
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(JSON.stringify(watchLatencyBaseline(), null, 2));
}
