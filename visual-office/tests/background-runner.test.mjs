import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { test } from "node:test";
import { backgroundRunner, classifySmoke } from "../background-runner.mjs";
import { verifiedRoot, verifyGitRoot } from "../cli-bridge.mjs";

test("smoke process completion alone does not prove a successful README read", () => {
  const state = { id: "2cad104a-e0f5-4e80-9a5a-7272181a4e47", state: "COMPLETED", result: "Could not open README" };
  assert.equal(classifySmoke(state).state, "FAILED");
  assert.equal(classifySmoke(state).processCompleted, true);
  assert.equal(classifySmoke(state).activity, "Process exited. Task failed because reading README.md could not be verified.");
  assert.equal(classifySmoke({ ...state, readmeRead: true }).state, "COMPLETED");
});

function client(verifyRoot = (project) => project === "alpha" ? process.cwd() : undefined, verifyGit = () => process.cwd()) {
  let handler;
  backgroundRunner(verifyRoot, verifyGit)
    .configureServer({ middlewares: { use: (_, callback) => { handler = callback; } } });
  return async (action, body) => {
    const request = Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      url: "/" + action, method: "POST", socket: { remoteAddress: "127.0.0.1" },
      headers: { host: "127.0.0.1:4173", origin: "http://127.0.0.1:4173", "x-izu-cli": "1" },
    });
    let code, response;
    await handler(request, {
      writeHead: (status) => { code = status; },
      end: (payload) => { response = JSON.parse(payload); },
    });
    return { code, response };
  };
}

test("background approvals are exact, revocable, and lost on server restart", async () => {
  const saved = process.env.IZU_PHASE4A_FIXTURE;
  const savedSmoke = process.env.IZU_PHASE4A_SMOKE;
  try {
    process.env.IZU_PHASE4A_SMOKE = "0";
    process.env.IZU_PHASE4A_FIXTURE = "1";
    const request = client();
    const draft = { id: randomUUID(), project: "alpha", prompt: "fixture contract", seconds: 60 };
    assert.equal((await request("approve", draft)).code, 409);
    assert.equal((await request("review", { ...draft, project: "outside" })).code, 409);
    const review = async () => (await request("review", draft)).response.token;
    const token = await review();
    assert.equal((await request("approve", { ...draft, id: randomUUID(), token })).code, 409);
    assert.equal((await request("approve", { ...draft, prompt: "modified", token })).code, 409);
    assert.equal((await request("approve", { ...draft, token })).code, 409);
    const revoked = await review();
    await request("reject", draft);
    assert.equal((await request("approve", { ...draft, token: revoked })).code, 409);
    const restart = await review();
    assert.equal((await client()("approve", { ...draft, token: restart })).code, 409);
    assert.equal((await request("status", draft)).response.state, "DRAFT");

    process.env.IZU_PHASE4A_FIXTURE = "0";
    const production = client();
    assert.deepEqual((await production("smoke", {})).response, {});
    const preview = (await production("review", draft)).response;
    assert.equal(preview.blocked, true);
    assert.equal((await production("approve", { ...draft, token: preview.token })).code, 409);
    assert.equal((await production("status", draft)).response.state, "DRAFT");
    process.env.IZU_PHASE4A_SMOKE = "1";
    const smoke = client();
    const fixed = (await smoke("smoke", {})).response;
    assert.equal(fixed.seconds, 60);
    assert.match(fixed.prompt, /^Read README\.md in the current repository/);
    assert.equal((await smoke("review", { ...fixed, prompt: "Different prompt" })).code, 409);
    assert.equal((await smoke("review", { ...fixed, id: randomUUID() })).code, 409);
    assert.equal((await smoke("approve", draft)).code, 409);
  } finally {
    if (saved === undefined) delete process.env.IZU_PHASE4A_FIXTURE;
    else process.env.IZU_PHASE4A_FIXTURE = saved;
    if (savedSmoke === undefined) delete process.env.IZU_PHASE4A_SMOKE;
    else process.env.IZU_PHASE4A_SMOKE = savedSmoke;
  }
});

test("/review and /approve refuse every watch-only board project through the real allowlist", async () => {
  const saved = process.env.IZU_PHASE4A_FIXTURE;
  try {
    for (const fixture of ["1", "0"]) {
      process.env.IZU_PHASE4A_FIXTURE = fixture;
      // The real verifiers; a fixture-mode Git check that always passes, so only the allowlist can refuse.
      const request = client(verifiedRoot, fixture === "1" ? () => process.cwd() : verifyGitRoot);
      for (const project of ["alpha", "beta", "gamma", "delta", "epsilon", "relay"]) {
        for (const action of ["review", "approve"]) {
          const { code, response } = await request(action, { id: randomUUID(), project, prompt: "fixture contract", seconds: 60, token: randomUUID() });
          assert.ok([400, 409].includes(code), `${action} ${project} (fixture=${fixture}) must be refused, got ${code}`);
          // Refused at root verification, before any approval or preview is built.
          assert.equal(response.error, "Could not verify the Git root.", `${action} ${project}`);
          assert.equal("token" in response, false);
        }
      }
    }
  } finally {
    if (saved === undefined) delete process.env.IZU_PHASE4A_FIXTURE;
    else process.env.IZU_PHASE4A_FIXTURE = saved;
  }
});
