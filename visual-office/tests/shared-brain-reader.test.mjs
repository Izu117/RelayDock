import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentActivity } from "../agent-activity.mjs";
import { MAX_ITEM, MAX_ITEMS, MAX_RAW_LINE, MAX_STATUS, createBrainDiscovery, createSharedBrainCache, discoverBrainProjects, parseHandoff, parseHandoffTime, parseRouter, readSharedBrain as readNotes, sanitize } from "../shared-brain-reader.mjs";
import { parseTranscriptTail, watchProjects } from "../session-watch.mjs";

// Explicit project names for the synthetic router and handoff fixtures.
const FIXTURE_PROJECTS = new Map([
  ["alpha", "Alpha"], ["beta", "Beta"], ["gamma", "Gamma"],
  ["delta", "Delta"], ["epsilon", "Epsilon"], ["relay", "RelayDock"],
]);
const readSharedBrain = (options) => readNotes({ projects: FIXTURE_PROJECTS, ...options });
const PRIVATE = "_" + "private";
const DECODE = "pha10_" + "decode";
const ROUTER = `# Router bàn giao theo dự án

| Dự án | Snapshot | Trạng thái |
| --- | --- | --- |
| Beta Restoration | [Beta](handoffs/Beta.md) | Slice #8 nghiệm thu; \`4173\` đang chạy. |
| Alpha | [Alpha](handoffs/Alpha.md) | **LOCAL** \`80a3e50a\`, chờ Owner duyệt commit. |
| Archive-Lab | [Archive-Lab](handoffs/Archive-Lab.md) | Đã hủy. |
| RelayDock | [RelayDock](handoffs/RelayDock.md) | \`main\` @ \`1f27487\`, liên hệ owner@example.com. |

Chỉ ghi đè nguyên tử handoffs/<Project>.md.
`;
const RELAY = `# RelayDock — Snapshot bàn giao

- **Cập nhật:** 2026-12-02
- **Workspace:** \`G:\\Workspaces\\RelayDock\`
- **Trạng thái:** Đã commit cục bộ \`1f27487\`, đồng bộ routing.

## Phép kiểm đã xác minh

- verify_brain PASS.

## Cổng đang chờ

- Push \`1f27487\` cần Owner duyệt.
- Dọn 4 tệp cục bộ.
- Gate ba.
- Gate bốn bị cắt.

## 1–3 bước tiếp theo

1. Quyết định push.
2. Quyết định 4 tệp.
`;
const ALPHA = `# Alpha · VNEXT

## Trạng thái LOCAL (Claude kiểm trực tiếp 01/12)

- HEAD \`80a3e50a\`, D1 id 0f1e2d3c-4b5a-4697-8a7b-6c5d4e3f2a1b, account 0123456789abcdef0123456789abcdef.
  - nested detail is not an item
- Token: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123 và sk-live-abcdef123456.
- Dữ liệu ở G:\\data\\${PRIVATE}\\users.json và runs/${DECODE}/out.

## Lệnh chờ (Neon ghi; Claude cập nhật trạng thái)

- Lệnh này không phải trạng thái.

## Chờ Owner (Neon trình)

- ${"Rất dài ".repeat(60)}

## Bước kế đề xuất (mỗi bước một packet)

- Packet nhỏ.
`;

function brain(files) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), "izu-brain-"));
  mkdirSync(join(root, "handoffs"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
  return root;
}

test("Shared Brain rejects links or junctions in both root and handoff paths", (t) => {
  const base = brain({ "ACTIVE_HANDOFF.md": ROUTER, "handoffs/Alpha.md": ALPHA });
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const linkType = process.platform === "win32" ? "junction" : "dir";
  const parent = join(base, "parent");
  const target = join(parent, "subfolder");
  mkdirSync(target, { recursive: true });
  const index = `| \`${target}\` | [Alpha](handoffs/Alpha.md) |\n`;
  writeFileSync(join(target, "BRAIN_INDEX.md"), index);
  writeFileSync(join(target, "ACTIVE_HANDOFF.md"), ROUTER);
  const alias = join(base, "alias");
  symlinkSync(parent, alias, linkType);
  symlinkSync(join(base, "handoffs"), join(target, "handoffs"), linkType);

  const linkedRoot = join(alias, "subfolder");
  assert.deepEqual(discoverBrainProjects({ root: linkedRoot }), []);
  assert.deepEqual(readSharedBrain({ root: linkedRoot }), { available: false, projects: {} });
  assert.deepEqual(discoverBrainProjects({ root: target }).map(({ id }) => id), ["alpha"]);
  assert.deepEqual(readSharedBrain({ root: target }).projects.alpha, {
    status: "LOCAL 80a3e50a, chờ Owner duyệt commit.", updatedAt: null, summary: [], gates: null, nextSteps: null,
  });
});

test("Shared Brain rejects linked index, router, and handoff files", (t) => {
  const root = brain({ "outside.md": ROUTER, "handoffs/Alpha.md": ALPHA });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const index = join(root, "index-source.md");
  writeFileSync(index, `| \`${root}\` | [Alpha](handoffs/Alpha.md) |\n`);
  try {
    symlinkSync(index, join(root, "BRAIN_INDEX.md"), "file");
  } catch (error) {
    if (process.platform !== "win32" || !["EPERM", "EACCES"].includes(error.code)) throw error;
    t.skip("Creating file symlinks requires Windows Developer Mode or elevated privileges");
    return;
  }
  symlinkSync(join(root, "outside.md"), join(root, "ACTIVE_HANDOFF.md"), "file");
  symlinkSync(join(root, "handoffs/Alpha.md"), join(root, "handoffs/Beta.md"), "file");

  assert.deepEqual(discoverBrainProjects({ root }), []);
  const notes = readSharedBrain({ root });
  assert.equal(notes.available, true);
  assert.equal(notes.projects.alpha.status, null);
  assert.ok(notes.projects.alpha.summary.length);
  assert.equal(notes.projects.beta, null);
});

test("the router row and bounded handoff sections are parsed per project", () => {
  const root = brain({ "ACTIVE_HANDOFF.md": ROUTER, "handoffs/RelayDock.md": RELAY, "handoffs/Alpha.md": ALPHA });
  try {
    const mtime = new Date("2026-12-01T10:00:00Z");
    utimesSync(join(root, "handoffs/Alpha.md"), mtime, mtime);
    const out = readSharedBrain({ root });
    assert.equal(out.available, true);
    assert.deepEqual(Object.keys(out.projects), [...FIXTURE_PROJECTS.keys()]);
    assert.deepEqual(out.projects.relay, {
      status: "main @ 1f27487, liên hệ [redacted].",
      updatedAt: "2026-12-02",
      summary: ["Đã commit cục bộ 1f27487, đồng bộ routing."],
      gates: ["Push 1f27487 cần Owner duyệt.", "Dọn 4 tệp cục bộ.", "Gate ba."],
      nextSteps: ["Quyết định push.", "Quyết định 4 tệp."],
    });
    const alpha = out.projects.alpha;
    assert.equal(alpha.status, "LOCAL 80a3e50a, chờ Owner duyệt commit.");
    assert.equal(alpha.updatedAt, mtime.toISOString(), "no header date: the file mtime");
    assert.equal(alpha.summary.length, 3);
    assert.equal(alpha.nextSteps[0], "Packet nhỏ.");
    assert.equal(alpha.gates.length, 1, "the 'Lệnh chờ' list is not a gate");
    assert.doesNotMatch(JSON.stringify(alpha), /nested detail|Lệnh này/);
    // Beta has a router row (linked as Beta, named "Beta Restoration") and no handoff file; the others have nothing.
    // No handoff: gates and next steps are unknown (null), never a claimed empty list.
    assert.deepEqual(out.projects.beta, { status: "Slice #8 nghiệm thu; 4173 đang chạy.", updatedAt: null, summary: [], gates: null, nextSteps: null });
    for (const key of ["gamma", "delta", "epsilon"]) assert.equal(out.projects[key], null, key);
    assert.equal(JSON.stringify(out).includes("Archive-Lab"), false, "an unwatched router row is never returned");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("English and Vietnamese handoffs use the same sections and preamble fields", () => {
  for (const [updated, status, branch, summary, gates, nextSteps, noGate] of [
    ["Last updated", "Status", "Branch", "Summary", "Open Gates", "Next Steps", "No blocking gates."],
    ["UpdatedAt", "Summary", "Workspace", "Status", "Pending Gates", "Next Steps", "n/a"],
    ["Updated", "Status", "Branch", "Summary", "Blockers", "Next Steps", "No open blockers."],
    ["Cập nhật", "Trạng thái", "Nhánh", "Tóm tắt", "Cổng đang chờ", "Bước tiếp theo", "Chưa có cổng."],
  ]) {
    const header = `# Project\n- **${updated}:** 2026-12-02\n- **${branch}:** fixture\n`;
    assert.deepEqual(parseHandoff(header + `- **${status}:** Ready\n`), {
      updated: "2026-12-02", summary: ["Ready"], gates: [], nextSteps: [],
    });
    assert.deepEqual(parseHandoff(header + `## ${summary}\n- Verified\n## ${gates}\n- ${noGate}\n- Owner approval\n## ${nextSteps}\n- Run checks\n`), {
      updated: "2026-12-02", summary: ["Verified"], gates: ["Owner approval"], nextSteps: ["Run checks"],
    });
  }
});

test("naive handoff timestamps use host local time and explicit zones keep their offsets", (t) => {
  const base = "2026-12-02";
  const root = brain({
    "handoffs/RelayDock.md": RELAY.replace(base, "2026-12-02 08:30 (commit abc)"),
    "handoffs/Beta.md": RELAY.replace(base, "`2026-12-02T08:30:15` (commit abc)"),
    "handoffs/Epsilon.md": RELAY.replace(base, "2026-12-02\t08:30 +02:00"),
    "handoffs/Alpha.md": "# Project\nUpdated: 2026-12-02T08:30:15.123-0200\n",
    "handoffs/Delta.md": "# Project\nUpdated: 2026-12-02T08:30:15.123\n",
    "handoffs/Gamma.md": "# Project\nUpdated: 2026-12-02T08:30Z\n",
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { projects } = readSharedBrain({ root });
  assert.equal(projects.relay.updatedAt, new Date(2026, 11, 2, 8, 30).toISOString());
  assert.equal(projects.beta.updatedAt, new Date(2026, 11, 2, 8, 30, 15).toISOString());
  assert.equal(projects.epsilon.updatedAt, "2026-12-02T06:30:00.000Z");
  assert.equal(projects.alpha.updatedAt, "2026-12-02T10:30:15.123Z");
  assert.equal(projects.delta.updatedAt, new Date(2026, 11, 2, 8, 30, 15, 123).toISOString());
  assert.equal(projects.gamma.updatedAt, "2026-12-02T08:30:00.000Z");
});

test("invalid calendar dates, clock times and offsets fall back to file mtime", (t) => {
  const file = "handoffs/RelayDock.md";
  const root = brain({ [file]: RELAY });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mtime = new Date("2000-01-01T00:00:00Z");
  for (const header of ["2026-02-30", "2026-02-30T08:30Z", "2026-02-30 08:30", "2026-12-02T24:00",
    "2026-12-02 08:61", "2026-12-02T08:30:60", "2026-12-02T08:30+0260", "2026-12-02T08:30+020",
    "12026-12-02", "build2026-12-02", "2026-12-021", "2026-12-02\t99:99", "2026-12-02 T99:99",
    "2026-12-02T99:99", "2026-12-02 9:30", "2026-12-02 08:30 +0260", "2026-12-02\t08:30\t-02",
    "2026-12-02 +0200", "2026-12-02 08:30\tZ1", "2026-12-02 08:30\t99:99",
    "2026-12-02 08:30 +bad", "2026-12-02 08:30 + 0200", "2026-12-02 08:30\u00a0+99:00",
    "2026-12-02 08:30 GMT", "2026-12-02 UTC"]) {
    assert.equal(parseHandoffTime(parseHandoff("Updated: " + header).updated), null, header);
    writeFileSync(join(root, file), RELAY.replace("2026-12-02", header));
    utimesSync(join(root, file), mtime, mtime);
    assert.equal(readSharedBrain({ root }).projects.relay.updatedAt, mtime.toISOString(), header);
  }
});

test("quoted handoff dates and dates followed by prose retain their timestamps", (t) => {
  const file = "handoffs/RelayDock.md";
  const root = brain({ [file]: RELAY });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [header, expected] of [
    ['"2024-02-29"', "2024-02-29"],
    ["'2024-02-29'", "2024-02-29"],
    ["[2024-02-29] (Session 3)", "2024-02-29"],
    ["2024-02-29 - 3 checks completed", "2024-02-29"],
    ["2026-12-02 (Session 3)", "2026-12-02"],
    ['"2026-12-02 08:30\u00a0+02:00"', "2026-12-02T06:30:00.000Z"],
  ]) {
    writeFileSync(join(root, file), RELAY.replace("2026-12-02", header));
    assert.equal(readSharedBrain({ root }).projects.relay.updatedAt, expected, header);
  }
});

test("a skipped local day falls back to mtime in Pacific/Apia", (t) => {
  const file = "handoffs/RelayDock.md";
  const root = brain({ [file]: "# Project\nUpdated: 2011-12-30\n" });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const mtime = new Date("2000-01-01T00:00:00Z");
  utimesSync(join(root, file), mtime, mtime);

  const reader = new URL("../shared-brain-reader.mjs", import.meta.url).href;
  const script = `
    import assert from "node:assert/strict";
    import { parseHandoffTime, readSharedBrain } from ${JSON.stringify(reader)};
    assert.equal(Intl.DateTimeFormat().resolvedOptions().timeZone, "Pacific/Apia");
    assert.equal(parseHandoffTime("2011-12-30"), null);
    const previous = parseHandoffTime("2011-12-29");
    assert.equal(previous.nextDayStart, parseHandoffTime("2011-12-31").time);
    assert.equal(previous.nextDayStart - previous.time, 24 * 60 * 60 * 1000);
    assert.equal(readSharedBrain({ root: process.argv[1], projects: new Map([["relay", "RelayDock"]]) }).projects.relay.updatedAt, ${JSON.stringify(mtime.toISOString())});
  `;
  execFileSync(process.execPath, ["--input-type=module", "-e", script, root], {
    env: { ...process.env, TZ: "Pacific/Apia" },
    stdio: "inherit",
    timeout: 10_000,
  });
});

function taskLabel(label) {
  const record = {
    type: "assistant", timestamp: "2026-12-02T08:30:00Z",
    message: { content: [{
      type: "tool_use", name: "Bash", id: "redaction-fixture",
      input: { command: `codex exec "\nTASK: ${label}\n"` },
    }] },
  };
  return parseTranscriptTail(JSON.stringify(record), { fromStart: true }).delegations[0]?.label;
}

test("quoted secret keys and whole values are removed from Shared Brain notes and TASK labels", () => {
  const cases = [
    ['JSON {"password": "synthetic-secret-123"}, OK', "JSON {[redacted]}, OK"],
    ["JS {'token': 'a b c'}, OK", "JS {[redacted]}, OK"],
    ['Set `api-key` = `a b c`; OK', "Set [redacted]; OK"],
    [String.raw`JSON {\"password\": \"my \\\"top\\\" secret\", "mode": "dev"}`,
      'JSON {[redacted], "mode": "dev"}'],
    ['{"Authorization": "CustomScheme synthetic-secret", "mode": "dev"}', '{[redacted], "mode": "dev"}'],
    [String.raw`{\"Authorization\": \"synthetic-secret\"}`, "{[redacted]}"],
    ["Authorization: Basic synthetic-credential, still private", "[redacted]"],
    ["Authorization: Bearer synthetic-credential; still private", "[redacted]"],
    [String.raw`{\\"token\\": \\"synthetic-secret-3\\"}`, "{[redacted]}"],
    [String.raw`{\"payload\": \"{\\\"token\\\": \\\"synthetic-secret-2\\\"}\"}`,
      String.raw`{\"payload\": \"{[redacted]}\"}`],
    [String.raw`{"pass\u0077ord": "synthetic-secret-1"}`, "{[redacted]}"],
    [String.raw`{\"pass\\u0077ord\": \"synthetic-secret\", \"mode\": \"dev\"}`, String.raw`{[redacted], \"mode\": \"dev\"}`],
    [String.raw`{"pass\u0077ord_hint": "example", "mode": "\u0064ev"}`, String.raw`{"pass\u0077ord_hint": "example", "mode": "\u0064ev"}`],
    ['JSON {"password_hint": "example"}', 'JSON {"password_hint": "example"}'],
    ['Mention "password" in the instructions', 'Mention "password" in the instructions'],
  ];
  for (const depth of [0, 1, 2, 3, 7, 15]) {
    const wrapper = "\\".repeat(depth) + '"';
    const innerQuote = "\\".repeat(2 * depth + 1) + '"';
    const end = "\\".repeat(3 * depth + 2) + '"';
    cases.push([
      "{" + wrapper + "token" + wrapper + ": " + wrapper + "part" + innerQuote + "secret" + end + ', "mode": "dev"}',
      '{[redacted], "mode": "dev"}',
    ]);
  }
  for (const [input, expected] of cases) {
    assert.equal(sanitize(input), expected, input);
    const note = parseHandoff(`# Project\n## Summary\n- ${input}\n`);
    assert.deepEqual(note.summary, [expected]);
    assert.equal(taskLabel(input), expected);
  }
});

test("serialized and wrapped private paths are removed whole from Shared Brain notes and TASK labels", () => {
  const cases = [
    [String.raw`Read '\\fileserver\Users\alice\secret.txt'; OK`, "Read '[private path]'; OK"],
    ["Read '//fileserver/Users/alice/secret.txt', OK", "Read '[private path]', OK"],
    [String.raw`Open \\?\C:\Users\alice\secret.txt; OK`, "Open [private path]; OK"],
    [String.raw`Open \\?\UNC\fileserver\Users\alice\secret.txt; OK`, "Open [private path]; OK"],
    [String.raw`Open \\fileserver\C$\Users\alice\secret.txt; OK`, "Open [private path]; OK"],
    [`Open \\\\host\\share (work)\\${PRIVATE}\\secret.txt; OK`, "Open [private path]; OK"],
    [`(see \\\\host\\share\\folder (${PRIVATE})\\secret.txt) next`, "(see [private path]) next"],
    [`Open //host/share/${PRIVATE}/file.txt; OK`, "Open [private path]; OK"],
    [String.raw`Open C:\Users\alice (work (2))\secret.txt; OK`, "Open [private path]; OK"],
    [String.raw`Open C:\Users\o'neil\dir [1]\synthetic-private.txt`, "Open [private path]"],
    [String.raw`'see C:\Users\alice\file.txt' next`, "'see [private path]' next"],
    [String.raw`'see C:\Users\alice\file.txt', next`, "'see [private path]', next"],
    [String.raw`'see C:\Users\alice\file.txt'`, "'see [private path]'"],
    [String.raw`(see C:\Users\alice\AppData (1)\key.json) next`, "(see [private path]) next"],
    [String.raw`(see C:\Users\alice\file.txt) next`, "(see [private path]) next"],
    [JSON.stringify({ p: String.raw`\\host\Users\alice\secret.txt` }), '{"p":"[private path]"}'],
    [JSON.stringify({ p: String.raw`C:\\Users\\alice\\secret.txt` }), '{"p":"[private path]"}'],
    [String.raw`"\\host\Users\o'neil\secret.txt" next`, '"[private path]" next'],
    [String.raw`"C:\Users\alice\dir [1]\secret.txt" next`, '"[private path]" next'],
    [String.raw`'C:\Users\alice\dir [1])\secret.txt' next`, "'[private path]' next"],
    [String.raw`Read \"C:\\Users\\o'neil\\dir ]\\secret.txt\", OK`, String.raw`Read \"[private path]\", OK`],
    [String.raw`Read \\"C:\\Users\\o'neil\\dir )\\secret.txt\\", OK`, String.raw`Read \\"[private path]\\", OK`],
    [String.raw`[see C:\Users\alice\dir [1]\secret.txt] next`, "[see [private path]] next"],
    [String.raw`[see C:\Users\alice\file.txt] next`, "[see [private path]] next"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(sanitize(input), expected, input);
    const note = parseHandoff(`# Project\n## Summary\n- ${input}\n`);
    assert.deepEqual(note.summary, [expected]);
    assert.equal(taskLabel(input), expected.replace("[private path]", "[redacted]"));
  }
});

test("secrets, emails, D1/account ids and private paths never leave the reader", () => {
  const root = brain({ "ACTIVE_HANDOFF.md": ROUTER, "handoffs/Alpha.md": ALPHA });
  try {
    const text = JSON.stringify(readSharedBrain({ root }));
    for (const leak of ["owner@example.com", "0f1e2d3c-4b5a", "0123456789abcdef0123456789abcdef", "ghp_ABC", "sk-live", PRIVATE, DECODE, "users.json"]) {
      assert.equal(text.includes(leak), false, leak);
    }
    assert.match(text, /\[private path\]/);
    assert.match(text, /\[redacted\]/);
  } finally { rmSync(root, { recursive: true, force: true }); }
  for (const [input, leak] of [
    ["key api_key=abc123def", "abc123def"], ["Bearer eyJhbGciOi.x.y", "eyJhbGciOi"], ["mail a.b+c@mail.example.vn now", "mail.example.vn"],
    ["log C:\\Users\\admin\\.codex\\auth.json", "admin"], ["cfg ~/.config/opencode/opencode.json", ".config"], ["password: hunter2", "hunter2"],
    [`at \`G:\\AI\\${PRIVATE.toUpperCase()}\\x\``, PRIVATE.toUpperCase()],
  ]) {
    assert.equal(sanitize(input).includes(leak), false, input);
  }
  assert.equal(sanitize("commit `1f27487` on main"), "commit `1f27487` on main", "short commit hashes stay");
  for (const prefix of ["AKIA", "ASIA", "AIDA", "AROA"]) {
    assert.equal(sanitize(`AWS ${prefix}0123456789ABCDEF ready`), "AWS [redacted] ready");
  }
  assert.equal(sanitize(String.raw`Use secret="my \"top\" secret"; continue`), "Use [redacted]; continue");
  assert.equal(sanitize(String.raw`Use secret='it\'s top secret'; continue`), "Use [redacted]; continue");
});

test("GitLab and npm tokens are redacted in text and handoff gates", (t) => {
  const gitlab = ["glpat", "Synthetic_gitlab-123"].join("-");
  const npm = ["npm", "SyntheticNpm123"].join("_");
  assert.equal(sanitize(`Rotate ${gitlab} and ${npm}.`), "Rotate [redacted] and [redacted].");
  assert.equal(sanitize("Use npm and short labels glpat-dev and npm_ci."), "Use npm and short labels glpat-dev and npm_ci.");

  const root = brain({ "handoffs/RelayDock.md": `# Relay\n\n## Cổng đang chờ\n\n- Rotate \`${gitlab}\` and \`${npm}\`.\n` });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.deepEqual(readSharedBrain({ root }).projects.relay.gates, ["Rotate [redacted] and [redacted]."]);
});

test("Authorization headers, prefixed UUIDs, quoted-local-part emails and ;-glued profile paths are redacted", () => {
  for (const [input, leaks] of [
    ["Authorization: Basic dXNlcjpwYXNz", ["dXNlcjpwYXNz"]],
    ["Authorization: Basic YWJjZGVmZ2g=", ["YWJjZGVmZ2g="]],
    ['authorization: Digest username="jane", realm="corp", response="6629fae49393a053"', ["jane", "corp", "6629fae4"]],
    ["curl -H 'Authorization: Token abc def'", ["abc def", "Token"]],
    ["header Basic QWxhZGRpbjpvcGVuIHNlc2FtZQ== sent", ["QWxhZGRpbjpvcGVuIHNlc2FtZQ"]],
    ["header Basic dXNlcjpwYXNz sent", ["dXNlcjpwYXNz"]],
    ["Digest nonce=dcd98b7102dd2f0e8b11d0f600bfb0c093", ["dcd98b71"]],
    ["run session_0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b ok", ["0f1e2d3c", "4a5b"]],
    ["id x0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5bz", ["0f1e2d3c"]],
    ['mail "jane doe"@corp.example now', ["jane", "corp.example"]],
    ["log C:\\Users\\a;jane\\secret.txt end", ["jane", "secret.txt"]],
    ["log C:\\Users\\a,jane\\notes.md end", ["jane", "notes.md"]],
  ]) {
    const out = sanitize(input);
    for (const leak of leaks) assert.equal(out.includes(leak), false, `${input} → ${out}`);
    assert.match(out, /\[redacted\]|\[private path\]/, input);
  }
  assert.equal(sanitize("Basic setup done"), "Basic setup done", "a plain word after Basic stays");
  assert.equal(sanitize("Hồ sơ C:\\Users\\Jane Doe\\plan.md; xong."), "Hồ sơ [private path]; xong.", "a ; followed by a space still ends the path");
});

test("quoted spaced secrets, spaced private and profile paths, and dotless emails are redacted whole", () => {
  const root = brain({
    "ACTIVE_HANDOFF.md": `| Dự án | Snapshot | Trạng thái |\n| --- | --- | --- |\n| Epsilon | [Epsilon](handoffs/Epsilon.md) | password: "my secret pass" rồi token='a b c'; xong. |\n`,
    "handoffs/Epsilon.md": [
      "# Epsilon", "",
      "## Trạng thái", "",
      `- Ở \`G:\\Workspaces\\my folder\\${PRIVATE}\\secret file.md\` | còn lại.`,
      `- Log C:\\Users\\my name\\${PRIVATE}\\file.txt`,
      "- Hồ sơ C:\\Users\\Jane Doe\\Documents\\plan.md; xong.",
      "", "## Bước tiếp theo", "",
      "- Báo user@localhost và admin@local, giữ v1.2.",
      `- api_key = "k e y" và ${DECODE} at /home/jane doe/run notes.txt`,
      "",
    ].join("\n"),
  });
  try {
    const text = JSON.stringify(readSharedBrain({ root }));
    for (const leak of ["my secret pass", "secret pass", "a b c", "my folder", PRIVATE, "secret file", "file.txt", "my name", "Jane", "Doe", "plan.md",
      "user@localhost", "localhost", "admin@local", "k e y", DECODE, "jane", "run notes"]) {
      assert.equal(text.includes(leak), false, leak);
    }
    const epsilon = readSharedBrain({ root }).projects.epsilon;
    assert.match(epsilon.status, /^\[redacted\] rồi \[redacted\]; xong\.$/);
    assert.match(epsilon.summary[0], /^Ở \[private path\] \| còn lại\.$/, "a backtick ends the path, the rest of the line stays");
    assert.match(epsilon.nextSteps[0], /^Báo \[redacted\] và \[redacted\], giữ v1\.2\.$/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a 64 KiB adversarial line finishes fast, leaks nothing, and an over-long raw line is dropped", () => {
  const tail = ` C:\\Users\\Jane Doe\\x ${PRIVATE} password: "p w" ops@corp.example sk-live-abcdef123456`;
  const inputs = [
    "a".repeat(64 * 1024) + tail,
    "a.".repeat(32 * 1024) + tail,
    "[".repeat(64 * 1024) + tail,
    (PRIVATE + " ").repeat(9000) + tail,
    "x/".repeat(32 * 1024) + "@" + tail,
    "//host/share/".repeat(5000) + tail,
    "a@".repeat(32 * 1024) + tail,
    "\\".repeat(64 * 1024) + tail,
    ('\\"pass' + "\\\\u0077" + 'ord_hint\\" ').repeat(3072) + tail,
    "\\\\host\\share\\" + "\\".repeat(64 * 1024) + tail,
    'token=' + "\\".repeat(32 * 1024) + '"synthetic-secret' + "\\".repeat(32 * 1024) + '"' + tail,
  ];
  for (const input of inputs) {
    const started = performance.now();
    const out = sanitize(input);
    const took = performance.now() - started;
    assert.ok(took < 50, `sanitize took ${took.toFixed(1)} ms on ${input.slice(0, 8)}…`);
    for (const leak of ["Jane", "Doe", PRIVATE, "p w", "ops@corp", "sk-live", "synthetic-secret"]) assert.equal(out.includes(leak), false, leak);
  }
  const root = brain({
    "ACTIVE_HANDOFF.md": `| Dự án | Snapshot | Trạng thái |\n| --- | --- | --- |\n| Epsilon | [Epsilon](handoffs/Epsilon.md) | ${"a".repeat(MAX_RAW_LINE)} password: "p w" |\n`,
    "handoffs/Epsilon.md": `# Epsilon\n\n- Ngắn.\n- ${"b".repeat(MAX_RAW_LINE)} ${PRIVATE}\n`,
  });
  try {
    const started = performance.now();
    const epsilon = readSharedBrain({ root }).projects.epsilon;
    assert.ok(performance.now() - started < 100);
    assert.equal(epsilon.status, null, "the over-long router row is dropped whole, not cut");
    assert.deepEqual(epsilon.summary, ["Ngắn."]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a router row whose name and link disagree is dropped and never contaminates either project", () => {
  const rows = parseRouter([
    "| Dự án | Snapshot | Trạng thái |", "| --- | --- | --- |",
    "| Epsilon | [Delta](handoffs/Delta.md) | sai hàng |",
    "| Epsilon | [Epsilon](handoffs/Epsilon.md) | Epsilon đúng |",
    "| Delta | [Delta](handoffs/Delta.md) | Delta đúng |",
    "| Delta Tasks | [Delta](handoffs/Delta.md) | Delta nhắc lại |",
  ].join("\n"), FIXTURE_PROJECTS.values());
  assert.equal(rows.get("Epsilon"), "Epsilon đúng");
  assert.equal(rows.get("Delta"), "Delta đúng", "the contradictory row neither claimed it nor blocked the valid row");
  assert.equal([...rows.values()].includes("sai hàng"), false);
  assert.equal(rows.has("Delta Tasks"), false, "a linked row is keyed by its link only");
});

test("fenced code is skipped, and a garbage handoff yields no date and no gate claim", () => {
  const parsed = parseHandoff([
    "# Relay", "", "## Cổng đang chờ", "", "```md", "## Bước tiếp theo", "- Ví dụ trong fence", "```", "- Cổng thật.", "",
    "## Bước tiếp theo", "", "~~~", "1. Bước giả", "~~~", "1. Bước thật.", "",
  ].join("\n"));
  assert.deepEqual(parsed.gates, ["Cổng thật."]);
  assert.deepEqual(parsed.nextSteps, ["Bước thật."]);
  assert.doesNotMatch(JSON.stringify(parsed), /Ví dụ|giả/);
  assert.equal(parseHandoff("\u0000\u0001 random bytes\nno heading at all\n- not a handoff"), null);
  assert.equal(parseHandoff("```\n# Title inside a fence\n## Cổng\n- x\n```\n"), null, "only fenced content is not a handoff");

  const root = brain({
    "ACTIVE_HANDOFF.md": "| Dự án | Snapshot | Trạng thái |\n| --- | --- | --- |\n| Epsilon | [Epsilon](handoffs/Epsilon.md) | Đang chạy. |\n",
    "handoffs/Epsilon.md": "garbage\n- a\n\u0000",
    "handoffs/Beta.md": "garbage only\n",
  });
  try {
    const out = readSharedBrain({ root });
    assert.deepEqual(out.projects.epsilon, { status: "Đang chạy.", updatedAt: null, summary: [], gates: null, nextSteps: null }, "router status kept, nothing invented");
    assert.equal(out.projects.beta, null, "garbage alone is no note");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("explicit no-gate sentinels produce a verified empty gate list", () => {
  for (const sentinel of [
    "Không có cổng chặn; repo sẵn sàng chia sẻ public.", "Không có.", "Không có cổng nào.",
    "Chưa có cổng chờ", "Chưa có cổng đang chờ", "Chưa có:", "None", "**N/A**;", "—", "-", "0",
    "No pending gates", "No open blockers: ready.",
  ]) {
    assert.deepEqual(parseHandoff(`# Relay\n\n## Cổng đang chờ\n\n- ${sentinel}\n`).gates, [], sentinel);
  }
});

test("no-gate sentinels do not take space from real pending gates", () => {
  const parsed = parseHandoff([
    "# Relay", "", "## Cổng đang chờ", "",
    "- Không có cổng chặn; repo sẵn sàng.", "- None", "- No pending gates",
    "- Không có quyền ghi — chờ Owner duyệt", "- No access until Owner approves", "- Chờ xác nhận.", "- Cổng thứ tư.",
  ].join("\n"));
  assert.deepEqual(parsed.gates, ["Không có quyền ghi — chờ Owner duyệt", "No access until Owner approves", "Chờ xác nhận."]);
});

test("lengths are capped: status, item text and at most three items per list", () => {
  const long = "x ".repeat(400);
  const root = brain({
    "ACTIVE_HANDOFF.md": `| Dự án | Snapshot | Trạng thái |\n| --- | --- | --- |\n| Epsilon | [Epsilon](handoffs/Epsilon.md) | ${long} |\n`,
    "handoffs/Epsilon.md": `# Epsilon\n\n- a\n- b\n- c\n- d\n\n## Bước tiếp theo\n\n${["1", "2", "3", "4", "5"].map((n) => `${n}. ${long}`).join("\n")}\n`,
  });
  try {
    const epsilon = readSharedBrain({ root }).projects.epsilon;
    assert.ok(epsilon.status.length <= MAX_STATUS && epsilon.status.endsWith("…"));
    assert.deepEqual(epsilon.summary, ["a", "b", "c"], "no headed summary: the first top-level bullets");
    assert.equal(epsilon.nextSteps.length, MAX_ITEMS);
    for (const item of epsilon.nextSteps) assert.ok(item.length <= MAX_ITEM && item.endsWith("…"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("a missing or unreadable Shared Brain is unavailable and never throws", () => {
  assert.deepEqual(readSharedBrain({ root: join(tmpdir(), "izu-brain-does-not-exist-" + Date.now()) }), { available: false, projects: {} });
  const file = join(mkdtempSync(join(tmpdir(), "izu-brain-file-")), "not-a-dir");
  writeFileSync(file, "x");
  assert.deepEqual(readSharedBrain({ root: file }), { available: false, projects: {} });
  // Only the handoffs folder: still available, from the files alone.
  const root = brain({ "handoffs/Epsilon.md": "# Epsilon\n\n- Giữ tập riêng.\n" });
  try {
    const out = readSharedBrain({ root });
    assert.equal(out.available, true);
    assert.deepEqual(out.projects.epsilon.summary, ["Giữ tập riêng."]);
    assert.equal(out.projects.epsilon.status, null);
  } finally { rmSync(root, { recursive: true, force: true }); }
  assert.doesNotThrow(() => parseRouter(undefined));
  assert.doesNotThrow(() => parseHandoff(null));
});

test("the environment variable overrides the default root, and the cache rereads only after its window", () => {
  const root = brain({ "handoffs/Epsilon.md": "# Epsilon\n\n- Một.\n" });
  const saved = process.env.IZU_SHARED_BRAIN_ROOT;
  try {
    process.env.IZU_SHARED_BRAIN_ROOT = root;
    assert.deepEqual(readSharedBrain().projects.epsilon.summary, ["Một."]);
    let reads = 0;
    const cached = createSharedBrainCache({ ttlMs: 5000, read: (options) => { reads += 1; return readSharedBrain(options); }, root });
    cached(1000); cached(4000);
    assert.equal(reads, 1);
    writeFileSync(join(root, "handoffs/Epsilon.md"), "# Epsilon\n\n- Hai.\n");
    assert.deepEqual(cached(4999).projects.epsilon.summary, ["Một."]);
    cached.invalidate();
    assert.deepEqual(cached(5000).projects.epsilon.summary, ["Hai."]);
    assert.equal(reads, 2);
    cached(9999);
    assert.equal(reads, 2);
    cached(10000);
    assert.equal(reads, 3);
    const throwing = createSharedBrainCache({ read: () => { throw new Error("boom"); } });
    assert.deepEqual(throwing(0), { available: false, projects: {} });
  } finally {
    if (saved === undefined) delete process.env.IZU_SHARED_BRAIN_ROOT; else process.env.IZU_SHARED_BRAIN_ROOT = saved;
    rmSync(root, { recursive: true, force: true });
  }
});

test("discovery invalidation reloads the index and retired statuses inside the TTL", (t) => {
  const root = brain({});
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const index = join(root, "BRAIN_INDEX.md");
  const router = join(root, "ACTIVE_HANDOFF.md");
  const row = "| `Synthetic` | [Synthetic](handoffs/Synthetic.md) |";
  const discover = createBrainDiscovery({ root, projectsRoot: root, exists: () => true });
  assert.deepEqual(discover(1000), []);
  writeFileSync(index, row + "\n");
  assert.deepEqual(discover(1001), []);
  discover.invalidate();
  assert.deepEqual(discover(1002).map(({ id }) => id), ["synthetic"]);
  writeFileSync(router, row + " Retired |\n");
  discover.invalidate();
  assert.deepEqual(discover(1003), []);
});

test("the watcher attaches each project's own note and keeps every live field when Shared Brain fails", () => {
  const roots = new Map([...FIXTURE_PROJECTS.keys()].map((id) => [id, id + "-project"]));
  const claudeHome = mkdtempSync(join(tmpdir(), "izu-brain-claude-"));
  const base = { roots, claudeHome, now: Date.parse("2026-12-02T03:00:00Z"), listWorktrees: () => [] };
  const plainRun = watchProjects({ ...base, activity: new AgentActivity() });
  assert.equal(Object.values(plainRun.projects).some((project) => "sharedBrain" in project), false, "off for injected test activity");

  const root = brain({ "ACTIVE_HANDOFF.md": ROUTER, "handoffs/RelayDock.md": RELAY });
  try {
    const withBrain = watchProjects({ ...base, activity: new AgentActivity(), sharedBrain: () => readSharedBrain({ root }) });
    assert.equal(withBrain.projects.relay.sharedBrain.updatedAt, "2026-12-02");
    assert.equal(withBrain.projects.alpha.sharedBrain.status, "LOCAL 80a3e50a, chờ Owner duyệt commit.");
    assert.equal("sharedBrain" in withBrain.projects.epsilon, false, "no note, no field");
    assert.doesNotMatch(JSON.stringify(withBrain.projects.alpha), /1f27487/, "Hốc List never carries RelayDock's note");
    for (const failing of [() => { throw new Error("disk gone"); }, () => ({ available: false, projects: {} }), () => null, () => ({ available: true, projects: "junk" })]) {
      const out = watchProjects({ ...base, activity: new AgentActivity(), sharedBrain: failing });
      for (const id of roots.keys()) {
        assert.equal("sharedBrain" in out.projects[id], false, id);
        assert.deepEqual(out.projects[id], plainRun.projects[id], id + " live fields unchanged");
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
