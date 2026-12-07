import assert from "node:assert/strict";
import test from "node:test";
import { officeSnapshot } from "../src/office-snapshot.ts";
import { rooms, watchKeys } from "../src/office-rooms.ts";

// The dedicated 2D view is retired; these cases keep the snapshot projection it shared with the work board.
const makePayload = () => ({
  observedAt: "2026-11-17T06:30:00Z",
  projects: Object.fromEntries(watchKeys.map((id) => [id, { claude: { active: false }, agents: [], delegations: [] }])),
});

test("the office projects genuine per-project signals into distinct states", () => {
  const payload = makePayload();
  payload.projects.beta.claude.active = true;
  payload.projects.alpha.agents = [{ state: "stopped" }, { state: "running" }];
  payload.projects.delta.delegations = [{ state: "ended" }, { state: "running" }];
  const detail = officeSnapshot(payload, 0);
  assert.equal(detail.at, Date.parse(payload.observedAt));
  assert.deepEqual(detail.desks.beta, { state: "recent", recent: true, workers: 0, delegations: 0 });
  assert.deepEqual(detail.desks.alpha, { state: "running", recent: false, workers: 1, delegations: 0 });
  assert.deepEqual(detail.desks.delta, { state: "running", recent: false, workers: 0, delegations: 1 });
  assert.deepEqual(Object.keys(detail.desks), ["alpha", "beta", "gamma", "delta", "epsilon", "relay"]);
});

test("RelayDock is its own project desk, and the empty room has no watch key", () => {
  const payload = makePayload();
  payload.projects.relay = { claude: { active: true }, agents: [{ state: "running" }], delegations: [{ state: "running" }] };
  const detail = officeSnapshot(payload, 0);
  assert.deepEqual(detail.desks.relay, { state: "running", recent: true, workers: 1, delegations: 1 });
  assert.deepEqual(detail.desks.beta, { state: "quiet", recent: false, workers: 0, delegations: 0 }, "relay activity stays on the relay desk");
  const empty = rooms.find((room) => room.id === "unassigned");
  assert.equal(empty.watchKey, null);
  assert.equal(empty.name, "Workshop");
  assert.equal(officeSnapshot(makePayload(), 0).desks[empty.id], undefined);
  const withoutIzu = makePayload();
  delete withoutIzu.projects.relay;
  assert.equal(officeSnapshot(withoutIzu, 0), null, "relay is a required watch key now");
});

test("missing projects and malformed signals produce no snapshot", () => {
  const payload = makePayload();
  delete payload.projects.delta;
  assert.equal(officeSnapshot(payload, 0), null);
  const malformed = makePayload();
  malformed.projects.beta.agents = [null];
  assert.equal(officeSnapshot(malformed, 0), null);
  assert.equal(officeSnapshot({ projects: null }, 0), null);
});

test("the older watch shape marks missing worker counts unknown", () => {
  const payload = makePayload();
  delete payload.projects.beta.agents;
  payload.observedAt = "invalid";
  const detail = officeSnapshot(payload, 123);
  assert.equal(detail.at, 123);
  assert.equal(detail.desks.beta.workers, null);
});

test("the demo room list has stable generic ids and an unassigned workshop", () => {
  assert.deepEqual(rooms.map((room) => room.id), ["alpha", "beta", "gamma", "delta", "epsilon", "relay", "unassigned"]);
  assert.deepEqual(rooms.filter((room) => room.watchKey).map((room) => [room.id, room.name, room.watchKey]), [
    ["alpha", "Alpha", "alpha"], ["beta", "Beta", "beta"], ["gamma", "Gamma", "gamma"],
    ["delta", "Delta", "delta"], ["epsilon", "Epsilon", "epsilon"], ["relay", "RelayDock", "relay"],
  ]);
  assert.deepEqual(watchKeys, ["alpha", "beta", "gamma", "delta", "epsilon", "relay"]);
  assert.equal(rooms.some((room) => /archive-lab/i.test(room.id + room.name)), false);
});

test("a malformed partial marker is never read as healthy", () => {
  const payload = makePayload();
  payload.projects.delta.partial = "oops";
  const desks = officeSnapshot(payload, 0).desks;
  assert.equal(desks.delta.state, "partial");
  const unexpected = makePayload();
  unexpected.projects.delta.partial = ["unexpected"];
  assert.deepEqual(officeSnapshot(unexpected, 0).desks.delta.partial, { agents: true, transcripts: true }, "an unknown source name is not healthy");
  assert.equal(officeSnapshot(unexpected, 0).desks.delta.state, "partial");
  assert.equal(desks.beta.state, "quiet");
});

test("the running state follows a positively observed worker, including next to partial data", () => {
  const payload = makePayload();
  payload.projects.alpha.agents = [{ state: "running" }];
  payload.projects.alpha.partial = ["transcripts"];
  payload.projects.beta.claude.active = true;
  payload.projects.delta.partial = ["agents", "transcripts"];
  const { desks } = officeSnapshot(payload, 1);
  assert.equal(desks.alpha.state, "running", "partial data does not hide a positively observed running worker");
  assert.equal(desks.beta.state, "recent", "recent is not running");
  assert.equal(desks.delta.state, "partial", "unverified is not running");
});
