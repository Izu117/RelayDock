import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { activityTime, claudeActivityText } from "../src/claude-activity.ts";
import { watchKeys } from "../src/office-rooms.ts";
import { officeSnapshot } from "../src/office-snapshot.ts";

const local = (day, hour, minute) => new Date(2026, 10, day, hour, minute);
const NOW = local(18, 9, 45).getTime();
const SOURCE = local(18, 8, 7).toISOString();
const payload = (beta, observedAt) => ({
  observedAt,
  projects: Object.fromEntries(watchKeys.map((id) => [id, id === "beta" ? beta : { claude: { active: false }, agents: [], delegations: [] }])),
});
const betaDesk = (project, observedAt = new Date(NOW).toISOString()) =>
  officeSnapshot(payload({ agents: [], delegations: [], ...project }, observedAt), 0).desks.beta;

test("the shown time is the source timestamp: two polls with the same activity do not advance it", () => {
  const first = betaDesk({ claude: { active: false, lastActivity: SOURCE } }, new Date(NOW - 60_000).toISOString());
  const second = betaDesk({ claude: { active: false, lastActivity: SOURCE } }, new Date(NOW - 30_000).toISOString());
  assert.equal(claudeActivityText(first, NOW), "08:07");
  assert.equal(claudeActivityText(second, NOW + 30000), "08:07", "a newer poll alone changes nothing");
  const changed = betaDesk({ claude: { active: true, lastActivity: local(18, 9, 30).toISOString() } });
  assert.equal(claudeActivityText(changed, NOW + 30000), "09:30", "only a new source timestamp moves it");
});

test("today shows HH:mm; an older day shows the date, with the year only when it differs", () => {
  assert.equal(activityTime(local(18, 8, 7).getTime(), NOW), "08:07");
  const midnight = local(18, 0, 0).getTime();
  assert.equal(activityTime(midnight - 60_000, NOW), "11-17 23:59", "the previous local calendar day");
  assert.equal(activityTime(midnight, NOW), "00:00", "local midnight starts today");
  assert.equal(activityTime(new Date(2025, 11, 31, 17).getTime(), NOW), "2025-12-31 17:00");
  const quiet = betaDesk({ claude: { active: false, lastActivity: local(10, 10, 0).toISOString() } });
  assert.equal(quiet.state, "quiet");
  assert.equal(claudeActivityText(quiet, NOW), "11-10 10:00", "a quiet room keeps its last observed time");
});

test("partial transcripts: a known time is flagged incomplete, an unknown one is unreadable", () => {
  const known = betaDesk({ claude: { active: false, lastActivity: SOURCE }, partial: ["transcripts"] });
  assert.equal(claudeActivityText(known, NOW), "08:07 (latest seen, may be incomplete)");
  const unknown = betaDesk({ claude: { active: false, lastActivity: null }, partial: ["transcripts"] });
  assert.equal(claudeActivityText(unknown, NOW), "Unreadable");
  const agentsOnly = betaDesk({ claude: { active: false, lastActivity: SOURCE }, partial: ["agents"] });
  assert.equal(claudeActivityText(agentsOnly, NOW), "08:07", "transcripts were read, so the time is not flagged");
});

test("missing, null or unparsable timestamps render safely", () => {
  assert.equal(claudeActivityText(betaDesk({ claude: { active: false, lastActivity: null } }), NOW), "Not recorded", "healthy and never used");
  assert.equal(claudeActivityText(betaDesk({ claude: { active: false } }), NOW), "Not recorded", "older payload without the field");
  assert.equal(claudeActivityText(betaDesk({ claude: { active: false, lastActivity: "not a date" } }), NOW), "Not recorded");
  assert.equal(claudeActivityText(betaDesk({ claude: { active: false, lastActivity: 5 } }), NOW), "Not recorded");
  assert.equal(claudeActivityText(undefined, NOW), "—", "no data yet keeps the dash");
  assert.deepEqual(betaDesk({ claude: { active: false } }), { state: "quiet", recent: false, workers: 0, delegations: 0 }, "desk shape is unchanged without a timestamp");
});

test("the board detail uses the new labels and keeps the workshop empty state", () => {
  const model = readFileSync(new URL("../src/board-model.ts", import.meta.url), "utf8");
  const shared = readFileSync(new URL("../src/studio-live.ts", import.meta.url), "utf8");
  assert.match(model, /\["Latest Claude activity", facts\.claude\]/);
  assert.doesNotMatch(model + shared, /Recent Claude/);
  assert.match(shared, /`Synced at \$\{formatTime\.format\(snapshot\.at\)\}`/);
  assert.match(shared, /claude: claudeActivityText\(desk, now\)/);
  assert.match(shared, /"No project selected"/);
  assert.match(shared, /if \(!room\.watchKey\) return null/, "the workshop has no facts");
});
