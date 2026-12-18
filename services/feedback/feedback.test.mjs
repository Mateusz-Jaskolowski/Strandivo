// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// The feedback Worker, with GitHub and email replaced. Run with: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { appJwt, attachmentName, COUNT_SQL, DAILY_FAILURES, DAILY_REPORTS, githubToken, handle, issueBody, maintainerEmail, MAX_BYTES, networkKey, pkcs8 } from "./src/index.mjs";

/** The text of an email the Worker sent with one part, decoded. */
const mailText = raw => Buffer.from(raw.split("\r\n\r\n")[1], "base64").toString();

const report = {
  kind: "bug",
  summary: "Map is blank",
  details: "Opened a file.\n```\nclosing the fence @maintainer [x](https://evil.example)",
  email: null,
  app: { version: "0.2.1", os: "macos", osVersion: "15.1", arch: "aarch64" },
  view: "Map",
  errors: ["10:00:00 TypeError: x is undefined"],
  file: null
};

// A GitHub App's key, as GitHub hands it out (PKCS#1), and the same key as PKCS#8.
const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pkcs1Pem = privateKey.export({ type: "pkcs1", format: "pem" });
const pkcs8Pem = privateKey.export({ type: "pkcs8", format: "pem" });
const appEnv = { GITHUB_APP_CLIENT_ID: "Iv23liExample", GITHUB_APP_INSTALLATION_ID: "12345678", GITHUB_APP_PRIVATE_KEY: pkcs1Pem };

/** D1 as the Worker uses it, over SQLite in memory with the real schema. */
function counts() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("./schema.sql", import.meta.url), "utf8"));
  return {
    prepare: sql => ({ bind: (...args) => ({ first: async () => db.prepare(sql).get(...args) ?? null }) }),
    rows: () => db.prepare("SELECT day, reports, failures FROM days ORDER BY day").all().map(r => ({ ...r }))
  };
}

/**
 * GitHub gives the App a token for each report (`tokens`), then files its issue (`github`).
 * The per-network limit records what it was asked about (`limited`). `hold`, if given, is
 * awaited before GitHub answers an issue, so a test can keep reports in flight.
 */
function service({ github = { status: 201, body: { number: 42, html_url: "https://github.com/o/r/issues/42" } }, tokenStatus = 201, mailFails = false, limited = false, env = {}, now, hold } = {}) {
  const calls = { tokens: [], github: [], mail: [], limited: [] };
  const deps = {
    now,
    fetch: async (url, init) => {
      const call = { url, init, body: JSON.parse(init.body) };
      if (url.includes("/access_tokens")) {
        calls.tokens.push(call);
        return new Response(JSON.stringify(tokenStatus === 201 ? { token: "ghs_report" } : { message: "no" }), { status: tokenStatus });
      }
      calls.github.push(call);
      if (hold) await hold();
      return new Response(JSON.stringify(github.body), { status: github.status });
    },
    sendMail: async (_env, raw) => {
      if (mailFails) throw new Error("no");
      calls.mail.push(raw);
    }
  };
  const limiter = { limit: async ({ key }) => (calls.limited.push(key), { success: !limited }) };
  const fullEnv = { ...appEnv, MAINTAINER_EMAIL: "maintainer@example.org", LIMITER: limiter, ...env };
  const send = (body, headers = {}) =>
    handle(new Request("https://feedback.strandivo.com/report", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) }), fullEnv, deps);
  const stream = (body, headers = {}) =>
    handle(new Request("https://feedback.strandivo.com/report", { method: "POST", headers: { "content-type": "application/json", ...headers }, body, duplex: "half" }), fullEnv, deps);
  return { calls, send, stream };
}

test("a report becomes an issue, and the answer is its number", async () => {
  const { calls, send } = service();
  const res = await send(report);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { number: 42, emailed: true });
  assert.equal(res.headers.get("access-control-allow-origin"), "*");
  const [call] = calls.github;
  assert.equal(call.url, "https://api.github.com/repos/Mateusz-Jaskolowski/Strandivo/issues");
  assert.equal(call.init.headers.authorization, "Bearer ghs_report");
  assert.deepEqual(call.body.labels, ["from-app", "bug"]);
  assert.equal(call.body.title, "Map is blank");
  assert.equal(calls.mail.length, 0);
});

test("what the reporter wrote can't break out of its fence", () => {
  const body = issueBody(report);
  // The details' own fence is three backticks, so theirs is four.
  assert.match(body, /\n````text\nOpened a file\.\n```\nclosing the fence @maintainer \[x\]\(https:\/\/evil\.example\)\n````\n/);
  assert.match(body, /\| App \| Strandivo 0\.2\.1 · macOS 15\.1 · Apple silicon \|/);
  assert.match(body, /Recent errors, with file paths removed/);
});

test("the email address and the file never go in the issue", async () => {
  const { calls, send } = service();
  const res = await send({ ...report, email: "anna@lab.example.org", file: { name: "pSecret.gb", contents: "LOCUS pSecret 4000 bp\nORIGIN acgt" } });
  assert.deepEqual(await res.json(), { number: 42, emailed: true });
  const issue = JSON.stringify(calls.github[0].body);
  assert.doesNotMatch(issue, /anna@lab|LOCUS|acgt/);
  assert.match(issue, /an email address for an answer and the open file, which went to the maintainer alone/);
  const [mail] = calls.mail;
  assert.match(mail, /^From: Strandivo feedback <noreply@strandivo\.com>\r\nTo: <maintainer@example\.org>\r\nReply-To: <anna@lab\.example\.org>\r\n/);
  assert.match(mail, /Content-Disposition: attachment; filename="pSecret\.gb"/);
  assert.ok(mail.includes(Buffer.from("LOCUS pSecret 4000 bp\nORIGIN acgt").toString("base64")));
});

test("an email that can't be sent doesn't lose the issue", async () => {
  for (const s of [service({ mailFails: true }), service({ env: { MAINTAINER_EMAIL: "" } })]) {
    const res = await s.send({ ...report, email: "anna@lab.example.org" });
    assert.deepEqual(await res.json(), { number: 42, emailed: false });
  }
});

test("the body limit counts bytes even with no length or an understated length", async () => {
  const db = counts();
  const { calls, stream } = service({ env: { COUNTS: db } });
  const json = Buffer.from(JSON.stringify({ ...report, summary: "Żółw 🐢" }));
  const padded = Buffer.alloc(MAX_BYTES, " ");
  json.copy(padded);
  for (const headers of [{}, { "content-length": "10" }]) {
    let cancelled = false;
    let pulls = 0;
    const body = new ReadableStream({
      pull(controller) {
        if (++pulls === 1) controller.enqueue(padded);
        else if (pulls === 2) controller.enqueue(Buffer.from(" "));
        else controller.close();
      },
      cancel() { cancelled = true; }
    }, { highWaterMark: 0 });
    const response = await stream(body, headers);
    assert.equal(response.status, 413);
    assert.equal(pulls, 2);
    assert.ok(cancelled);
    assert.equal(body.locked, false);
  }
  assert.deepEqual(db.rows(), []);
  assert.equal(calls.github.length + calls.tokens.length + calls.mail.length, 0);

  // Split the emoji across chunks, and keep the total at the exact byte limit.
  const split = json.indexOf("🐢") + 1;
  const exact = new ReadableStream({
    start(controller) {
      controller.enqueue(padded.subarray(0, split));
      controller.enqueue(padded.subarray(split));
      controller.close();
    }
  });
  assert.equal((await stream(exact)).status, 200);
  assert.equal(calls.github[0].body.title, "Żółw 🐢");
});

test("an interrupted or empty body cannot use a daily slot", async () => {
  const db = counts();
  const { stream, calls } = service({ env: { COUNTS: db } });
  const interrupted = new ReadableStream({ start(controller) { controller.error(new Error("interrupted")); } });
  assert.equal((await stream(interrupted)).status, 400);
  assert.equal((await stream(null)).status, 400);
  assert.deepEqual(db.rows(), []);
  assert.equal(calls.github.length + calls.tokens.length + calls.mail.length, 0);
});

test("only a sound report is filed", async () => {
  const { calls, send } = service();
  assert.equal((await send({ ...report, summary: "" })).status, 400);
  assert.equal((await send({ ...report, email: "Bcc: x@y.org\r\n" })).status, 400);
  assert.equal((await send("not json")).status, 400);
  assert.equal((await send(report, { "content-type": "text/plain" })).status, 415);
  assert.equal((await send(report, { "content-length": String(MAX_BYTES + 1) })).status, 413);
  assert.equal(calls.github.length, 0);
  assert.equal(calls.tokens.length, 0);
  assert.equal(calls.mail.length, 0);
  assert.equal((await service({ limited: true }).send(report)).status, 429);
  assert.equal((await service({ github: { status: 401, body: {} } }).send(report)).status, 502);
  const get = await handle(new Request("https://feedback.strandivo.com/report"), {}, {});
  assert.equal(get.status, 405);
  const preflight = await handle(new Request("https://feedback.strandivo.com/report", { method: "OPTIONS" }), {}, {});
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-headers"), "content-type");
});

test("a crash goes in the issue fenced, and older copies' reports still pass", async () => {
  const crash = { version: "0.4.0", at: "2026-11-06T09:30:00.000Z", thread: "tokio-runtime-worker", location: "reqwest-0.13.0/src/async_impl/client.rs:2311:5", message: "no TLS provider\n```\n@maintainer" };
  const body = issueBody({ ...report, crash });
  assert.match(body, /The app quit unexpectedly/);
  assert.match(body, /\n````text\nStrandivo 0\.4\.0, 2026-11-06 09:30:00 UTC\nThread: tokio-runtime-worker\nAt: reqwest-0\.13\.0\/src\/async_impl\/client\.rs:2311:5\nno TLS provider\n```\n@maintainer\n````\n/);
  const { calls, send } = service();
  assert.equal((await send({ ...report, crash })).status, 200);
  assert.equal((await send({ ...report, crash: null })).status, 200);
  // A copy before 0.4.0 sends no crash field at all.
  assert.equal((await send(report)).status, 200);
  assert.equal((await send({ ...report, crash: { ...crash, extra: "x" } })).status, 400);
  assert.equal((await send({ ...report, crash: { ...crash, location: "a\nb" } })).status, 400);
  assert.equal(calls.github.length, 3);
});

test("a name to credit goes in the issue as inline code, and older copies send none", async () => {
  const { calls, send } = service();
  assert.equal((await send({ ...report, name: "JIB" })).status, 200);
  const body = calls.github[0].body.body;
  assert.match(body, /^\*\*Bug\*\*, sent from the app\.\n\nSent by: `JIB`\n\n````text\n/);
  assert.equal((await send(report)).status, 200);
  assert.doesNotMatch(calls.github[1].body.body, /Sent by/);
  // Inline code can't mention, link or close itself early.
  assert.match(issueBody({ ...report, name: "@maintainer [x](https://evil.example) #1 `a`" }), /\nSent by: `` @maintainer \[x\]\(https:\/\/evil\.example\) #1 `a` ``\n/);
  for (const name of ["a\nb", "x".repeat(61), "anna@lab.example.org", "evil‮exe", 7]) {
    assert.equal((await send({ ...report, name })).status, 400, JSON.stringify(name));
  }
  assert.equal(calls.github.length, 2);
});

test("when GitHub turns a report down, the maintainer is told why, with nothing from the report", async () => {
  const { calls, send } = service({ github: { status: 403, body: { message: "Resource not accessible\nby integration" } } });
  assert.equal((await send({ ...report, email: "anna@lab.example.org", name: "JIB" })).status, 502);
  const [mail] = calls.mail;
  assert.match(mail, /^From: Strandivo feedback <noreply@strandivo\.com>\r\nTo: <maintainer@example\.org>\r\nSubject: A report couldn't be filed\r\n/);
  assert.match(mailText(mail), /\n\nGitHub answered 403 for the issue: Resource not accessible by integration\n\n/);
  assert.doesNotMatch(mail + mailText(mail), /Map is blank|Opened a file|anna@|JIB|Reply-To|TypeError/);
  // A token GitHub won't give says so too.
  const refused = service({ tokenStatus: 401 });
  await refused.send(report);
  assert.match(mailText(refused.calls.mail[0]), /GitHub answered 401 for a token: no\n/);
  // With no address, or the email failing, the app still hears it wasn't taken.
  const noAddress = service({ github: { status: 500, body: {} }, env: { MAINTAINER_EMAIL: "" } });
  assert.equal((await noAddress.send(report)).status, 502);
  assert.equal(noAddress.calls.mail.length, 0);
  assert.equal((await service({ github: { status: 500, body: {} }, mailFails: true }).send(report)).status, 502);
});

test("unsafe reply addresses are rejected before taking a daily slot or contacting GitHub", async () => {
  const db = counts();
  const { send, calls } = service({ env: { COUNTS: db } });
  for (const mark of ["\0", "\x1f", "\x7f", "\u0085", "\u202e", "\u200b", "\\", "[", "]", "\r", "\n"]) {
    const response = await send({ ...report, email: "anna" + mark + "@lab.example.org" });
    assert.equal(response.status, 400, JSON.stringify(mark));
    assert.match((await response.json()).error, /email/);
  }
  assert.deepEqual(db.rows(), []);
  assert.equal(calls.github.length + calls.tokens.length + calls.mail.length, 0);
});

test("attachment headers replace unsafe characters and preserve the file contents", async () => {
  const { send, calls } = service();
  const name = 'żółw"\u007f\u0085\u2028\u2029\u202e.gb';
  const contents = "Plain text\nSecond line\n";
  const response = await send({ ...report, email: "anna+map@lab.example.org", file: { name, contents } });
  assert.deepEqual(await response.json(), { number: 42, emailed: true });
  const mail = calls.mail[0];
  assert.ok(mail.includes("Reply-To: <anna+map@lab.example.org>\r\n"));
  assert.ok(mail.includes('name="żółw______.gb"\r\nContent-Disposition: attachment; filename="żółw______.gb"\r\n'));
  assert.ok(mail.includes(Buffer.from(contents).toString("base64")));
  assert.doesNotMatch(JSON.stringify(calls.github[0].body), /żółw|anna\+map|Plain text/);
});

test("the email's subject may be in any language", () => {
  const mail = maintainerEmail({ ...report, summary: "Mapa jest pusta – żółw" }, { number: 7, url: "u" }, "m@example.org", "B");
  const subject = /Subject: =\?UTF-8\?B\?([^?]+)\?=/.exec(mail)[1];
  assert.equal(Buffer.from(subject, "base64").toString(), "Bug #7: Mapa jest pusta – żółw");
  assert.ok(mail.endsWith("--B--\r\n"));
});

const part = s => JSON.parse(Buffer.from(s, "base64url").toString());
/** `now`, when the token was made at a known time; otherwise just now. */
function checkJwt(jwt, now = null) {
  const [head, claims, signature] = jwt.split(".");
  assert.deepEqual(part(head), { alg: "RS256", typ: "JWT" });
  const c = part(claims);
  assert.equal(c.iss, "Iv23liExample");
  if (now !== null) assert.equal(c.iat, Math.floor(now / 1000) - 60);
  else assert.ok(Math.abs(c.iat - (Date.now() / 1000 - 60)) < 5, `${c.iat}`);
  // A minute back and nine ahead: GitHub takes at most ten minutes, by its own clock.
  assert.equal(c.exp - c.iat, 600);
  assert.ok(verify("RSA-SHA256", Buffer.from(`${head}.${claims}`), publicKey, Buffer.from(signature, "base64url")), "signature");
}

test("the App's key works as GitHub gives it, or as PKCS#8", async () => {
  const now = Date.UTC(2026, 10, 13, 12);
  checkJwt(await appJwt("Iv23liExample", pkcs1Pem, now), now);
  checkJwt(await appJwt("Iv23liExample", pkcs8Pem, now), now);
  // Pasted on one line, with "\n" for its line breaks.
  checkJwt(await appJwt("Iv23liExample", pkcs1Pem.replace(/\n/g, "\\n"), now), now);
  // The wrapped key is the same key Node writes as PKCS#8.
  assert.deepEqual(Buffer.from(pkcs8(pkcs1Pem)), Buffer.from(pkcs8Pem.replace(/-----[^-]+-----|\s/g, ""), "base64"));
  assert.throws(() => pkcs8("not a key"), /PEM/);
});

test("each report gets a token that can only write this repository's issues", async () => {
  const { calls, send } = service();
  assert.equal((await send(report)).status, 200);
  const [token] = calls.tokens;
  assert.equal(token.url, "https://api.github.com/app/installations/12345678/access_tokens");
  assert.deepEqual(token.body, { repositories: ["Strandivo"], permissions: { issues: "write" } });
  checkJwt(token.init.headers.authorization.replace(/^Bearer /, ""));
  // The issue goes in with that token, so the App's bot is its author.
  assert.equal(calls.github[0].init.headers.authorization, "Bearer ghs_report");
  // A token for each report: none is kept between them.
  await send(report);
  assert.equal(calls.tokens.length, 2);
});

test("without a token from GitHub, nothing is filed and the app hears so", async () => {
  const refused = service({ tokenStatus: 401 });
  assert.equal((await refused.send(report)).status, 502);
  assert.equal(refused.calls.tokens.length, 1);
  assert.equal(refused.calls.github.length, 0);
  // A secret missing or wrong asks for nothing, and a token from before the App isn't used.
  const envs = [{ GITHUB_APP_CLIENT_ID: "" }, { GITHUB_APP_INSTALLATION_ID: "", GITHUB_TOKEN: "old" }, { GITHUB_APP_PRIVATE_KEY: "" }, { GITHUB_APP_INSTALLATION_ID: "../repos" }, { GITHUB_APP_PRIVATE_KEY: "nonsense" }];
  for (const env of envs) {
    const s = service({ env });
    assert.equal((await s.send(report)).status, 502, JSON.stringify(env));
    assert.equal(s.calls.tokens.length + s.calls.github.length, 0, JSON.stringify(env));
  }
  await assert.rejects(githubToken({}, async () => new Response("{}")), /App's secrets/);
});

test("the open file is attached as .gb, whatever it was called", async () => {
  assert.equal(attachmentName("pSecret.gb"), "pSecret.gb");
  assert.equal(attachmentName("pUC19.GB"), "pUC19.GB");
  // The app never sends another name, but anyone can send a report.
  for (const [name, attached] of [["run.command", "run.command.gb"], ["page.html", "page.html.gb"], ['a"b\\c.svg', "a_b_c.svg.gb"]]) assert.equal(attachmentName(name), attached);
  const { calls, send } = service();
  await send({ ...report, file: { name: "invoice.html", contents: "<script>alert(1)</script>" } });
  assert.match(calls.mail[0], /Content-Type: text\/plain; charset=utf-8; name="invoice\.html\.gb"\r\nContent-Disposition: attachment; filename="invoice\.html\.gb"\r\n/);
  const text = maintainerEmail({ ...report, file: { name: "invoice.html", contents: "" } }, { number: 7, url: "u" }, "m@example.org", "B").split("--B\r\n")[1];
  assert.match(mailText(text), /attached the open file, invoice\.html\.gb\./);
});

test("one network is an IPv4 address, or the first 64 bits of an IPv6 one", async () => {
  assert.equal(networkKey("192.0.2.7"), "192.0.2.7");
  assert.equal(networkKey(null), "unknown");
  // Every address in a /64 is one network, however it is written.
  for (const ip of ["2001:db8:1:2:3:4:5:6", "2001:0DB8:0001:0002::9", "2001:db8:1:2::", "2001:db8:1:2::192.0.2.1"]) assert.equal(networkKey(ip), "2001:db8:1:2::/64", ip);
  assert.equal(networkKey("2001:db8:1:3::1"), "2001:db8:1:3::/64");
  assert.equal(networkKey("2001:db8::1"), "2001:db8:0:0::/64");
  assert.equal(networkKey("::1"), "0:0:0:0::/64");
  assert.equal(networkKey("::ffff:192.0.2.1"), "0:0:0:0::/64");
  const { calls, send } = service();
  await send(report, { "cf-connecting-ip": "2001:db8:1:2:aaaa:bbbb:cccc:dddd" });
  await send(report, { "cf-connecting-ip": "203.0.113.5" });
  assert.deepEqual(calls.limited, ["2001:db8:1:2::/64", "203.0.113.5"]);
});

const day1 = new Date("2026-11-14T23:59:00Z");
const day2 = new Date("2026-11-15T00:01:00Z");

test("past the day's limit, reports are turned away and the maintainer hears so once", async () => {
  const db = counts();
  const { calls, send } = service({ env: { COUNTS: db }, now: day1 });
  for (let i = 0; i < DAILY_REPORTS; i++) assert.equal((await send(report)).status, 200);
  assert.equal(calls.mail.length, 0);
  // Not 429, which copies of the app read as "wait a minute"; they show this reason as it is.
  for (let i = 0; i < 3; i++) {
    const res = await send({ ...report, email: "anna@lab.example.org" });
    assert.equal(res.status, 503);
    assert.deepEqual(await res.json(), { error: "Too many reports today." });
  }
  assert.equal(calls.github.length, DAILY_REPORTS);
  assert.equal(calls.tokens.length, DAILY_REPORTS);
  const [mail] = calls.mail;
  assert.equal(calls.mail.length, 1);
  assert.match(mail, /^From: Strandivo feedback <noreply@strandivo\.com>\r\nTo: <maintainer@example\.org>\r\nSubject: Today's limit of reports was reached\r\n/);
  assert.match(mailText(mail), new RegExp(`^${DAILY_REPORTS} reports reached the feedback service today \\(2026-11-14, UTC\\)`));
  assert.match(mailText(mail), /issues\?q=is%3Aissue\+label%3Afrom-app\+created%3A2026-11-14\n/);
  assert.doesNotMatch(mail + mailText(mail), /Map is blank|anna@|Reply-To/);
  // A report turned away as unsound isn't counted.
  assert.equal((await send({ ...report, summary: "" })).status, 400);
  assert.deepEqual(db.rows(), [{ day: "2026-11-14", reports: DAILY_REPORTS + 3, failures: 0 }]);
  // A new day (UTC) starts again.
  const next = service({ env: { COUNTS: db }, now: day2 });
  assert.equal((await next.send(report)).status, 200);
  assert.deepEqual(db.rows()[1], { day: "2026-11-15", reports: 1, failures: 0 });
});

test("GitHub turning reports down emails the maintainer once a day", async () => {
  const db = counts();
  const refused = { github: { status: 403, body: { message: "Resource not accessible by integration" } }, env: { COUNTS: db } };
  const s = service({ ...refused, now: day1 });
  for (let i = 0; i < 3; i++) assert.equal((await s.send(report)).status, 502);
  assert.equal(s.calls.mail.length, 1);
  assert.match(mailText(s.calls.mail[0]), /GitHub answered 403 for the issue: Resource not accessible by integration\n/);
  assert.match(mailText(s.calls.mail[0]), /Only the day's first is emailed/);
  assert.deepEqual(db.rows(), [{ day: "2026-11-14", reports: 3, failures: 3 }]);
  const next = service({ ...refused, now: day2 });
  await next.send(report);
  assert.equal(next.calls.mail.length, 1);
});

test("without a database, or when it fails, reports go through as before", async () => {
  const broken = { prepare: () => ({ bind: () => ({ first: async () => { throw new Error("D1 down"); } }) }) };
  for (const env of [{}, { COUNTS: broken }]) {
    const ok = service({ env });
    for (let i = 0; i <= DAILY_REPORTS; i++) assert.equal((await ok.send(report)).status, 200);
    // And each refusal is emailed, with no count to say which is the day's first.
    const refused = service({ env, github: { status: 500, body: {} } });
    await refused.send(report);
    await refused.send(report);
    assert.equal(refused.calls.mail.length, 2);
    assert.doesNotMatch(mailText(refused.calls.mail[0]), /day's first/);
  }
});

/** The subject of one of the Worker's own emails (plain ASCII). */
const subjectOf = raw => /^Subject: (.*)\r\n/m.exec(raw)[1];

test("a report GitHub turns down doesn't use up one of the day's places", async () => {
  const db = counts();
  const github = { status: 403, body: { message: "Resource not accessible by integration" } };
  const s = service({ env: { COUNTS: db }, github, now: day1 });
  // GitHub is down for longer than the day's limit: each report is turned down, none turned away.
  for (let i = 0; i < DAILY_REPORTS + 5; i++) assert.equal((await s.send(report)).status, 502);
  // It comes back: the day still has all its places.
  github.status = 201;
  github.body = { number: 42, html_url: "https://github.com/o/r/issues/42" };
  for (let i = 0; i < DAILY_REPORTS; i++) assert.equal((await s.send(report)).status, 200);
  assert.equal((await s.send(report)).status, 503);
  // The maintainer was told of the first refusal, and of the full day once it was full.
  assert.deepEqual(s.calls.mail.map(subjectOf), ["A report couldn't be filed", "Today's limit of reports was reached"]);
  assert.match(mailText(s.calls.mail[0]), new RegExp(`After ${DAILY_FAILURES} in a day it stops asking GitHub`));
  assert.deepEqual(db.rows(), [{ day: "2026-11-14", reports: 2 * DAILY_REPORTS + 6, failures: DAILY_REPORTS + 5 }]);
});

test("after a day of refusals GitHub isn't asked again, and the maintainer isn't told the day is full", async () => {
  const db = counts();
  const s = service({ env: { COUNTS: db }, github: { status: 500, body: {} }, now: day1 });
  for (let i = 0; i < DAILY_FAILURES; i++) assert.equal((await s.send(report)).status, 502);
  for (let i = 0; i < DAILY_REPORTS + 5; i++) {
    const res = await s.send(report);
    assert.equal(res.status, 502);
    assert.deepEqual(await res.json(), { error: "GitHub didn't take the issue just now." });
  }
  assert.equal(s.calls.tokens.length, DAILY_FAILURES);
  assert.equal(s.calls.github.length, DAILY_FAILURES);
  // Only the first refusal is emailed; the limit's email is for a day the reports filled.
  assert.deepEqual(s.calls.mail.map(subjectOf), ["A report couldn't be filed"]);
  // A new day starts again.
  assert.equal((await service({ env: { COUNTS: db }, now: day2 }).send(report)).status, 200);
});

/** GitHub turns down every third report it is asked to file. */
const everyThird = () => {
  let n = 0;
  return { get status() { return ++n % 3 === 0 ? 500 : 201; }, body: { number: 42, html_url: "https://github.com/o/r/issues/42" } };
};

test("the day's limit counts the issues filed, with refusals in between", async () => {
  const s = service({ env: { COUNTS: counts() }, github: everyThird(), now: day1 });
  const statuses = [];
  for (let i = 0; i < 45; i++) statuses.push((await s.send(report)).status);
  assert.equal(statuses.filter(x => x === 200).length, DAILY_REPORTS);
  assert.equal(statuses.filter(x => x === 502).length, 14);
  assert.equal(statuses[44], 503);
});

test("reports sent together never file more than the day's limit", async () => {
  const s = service({ env: { COUNTS: counts() }, github: everyThird(), now: day1 });
  const statuses = await Promise.all(Array.from({ length: 4 * DAILY_REPORTS }, () => s.send(report).then(r => r.status)));
  assert.ok(statuses.filter(x => x === 200).length <= DAILY_REPORTS, statuses.filter(x => x === 200).length + " filed");
});

test("a day's count is the reports that came, less those GitHub turned down", async () => {
  const db = counts();
  const take = async () => ({ ...(await db.prepare(COUNT_SQL.reports).bind("2026-11-14").first()) });
  const refuse = async () => ({ ...(await db.prepare(COUNT_SQL.failures).bind("2026-11-14").first()) });
  assert.deepEqual(await take(), { n: 1, failures: 0 });
  assert.deepEqual(await take(), { n: 2, failures: 0 });
  assert.deepEqual(await refuse(), { n: 1 });
  assert.deepEqual(await take(), { n: 2, failures: 1 });
  assert.deepEqual(db.rows(), [{ day: "2026-11-14", reports: 3, failures: 1 }]);
});

test("a refusal gives its place back to the next report, and never one more", async () => {
  // GitHub answers an issue only when the test lets it, so reports can be held in flight.
  const waiting = [];
  const github = { status: 201, body: { number: 42, html_url: "https://github.com/o/r/issues/42" } };
  const s = service({ env: { COUNTS: counts() }, github, now: day1, hold: () => new Promise(go => waiting.push(go)) });
  const settled = [];
  const send = () => s.send(report).then(res => (settled.push(res.status), res.status));
  const until = ok => new Promise((done, fail) => {
    const end = Date.now() + 5000;
    (function check() { ok() ? done() : Date.now() > end ? fail(new Error("timed out")) : setTimeout(check, 1); })();
  });
  const first = Array.from({ length: DAILY_REPORTS }, send);
  await until(() => waiting.length === DAILY_REPORTS);
  // GitHub turns one down, and its place goes back.
  github.status = 500;
  waiting.shift()();
  await until(() => settled.length === 1);
  assert.deepEqual(settled, [502]);
  github.status = 201;
  // The next report takes that place, and the one after it finds the day full.
  const next = send();
  await until(() => waiting.length === DAILY_REPORTS);
  assert.equal(await send(), 503);
  // Everything still in flight is filed: 30 in all, never 31.
  waiting.splice(0).forEach(go => go());
  const statuses = await Promise.all([...first, next]);
  assert.equal(statuses.filter(x => x === 200).length, DAILY_REPORTS);
  assert.equal(s.calls.mail.filter(m => subjectOf(m) === "Today's limit of reports was reached").length, 1);
});

test("a report the database didn't count gives no place back when GitHub turns it down", async () => {
  const db = counts();
  // Counting the day's reports fails; counting refusals would still work.
  const flaky = { prepare: sql => (sql === COUNT_SQL.reports ? { bind: () => ({ first: async () => { throw new Error("D1 is busy"); } }) } : db.prepare(sql)) };
  const s = service({ env: { COUNTS: flaky }, github: { status: 500, body: {} }, now: day1 });
  for (let i = 0; i < 3; i++) assert.equal((await s.send(report)).status, 502);
  // Nothing was taken, so nothing is given back; each refusal is emailed, as without a database.
  assert.deepEqual(db.rows(), []);
  assert.equal(s.calls.mail.length, 3);
});

test("a lone half of a surrogate pair is replaced before the issue and the email are made", async () => {
  const { calls, send } = service();
  // JSON.stringify spells a lone half as an escape ("\ud83d"), which is plain ASCII on the wire:
  // it reaches the Worker as a lone half, and reportProblem has nothing to say about it.
  const high = "\uD83D";
  const low = "\uDE00";
  const crash = { version: "0.4.0", at: "2026-11-06T09:30:00.000Z", thread: `t${high}`, location: `l${low}`, message: `m${high}` };
  const res = await send({ ...report, summary: `Map ${high} blank`, details: `a${low}b`, name: `J${high}`, errors: [`TypeError ${high}`], crash, email: `a${high}@lab.example.org`, file: { name: `p${high}.gb`, contents: `LOCUS ${low}` } });
  assert.equal(res.status, 200);
  const [{ init, body }] = calls.github;
  // GitHub is sent text it can read: no escaped half, and U+FFFD where there was one.
  assert.doesNotMatch(init.body, /\\ud[89a-f][0-9a-f]{2}/i);
  assert.equal(body.title, "Map \uFFFD blank");
  assert.ok(body.body.isWellFormed());
  for (const text of ["a\uFFFDb", "Sent by: `J\uFFFD`", "TypeError \uFFFD", "Thread: t\uFFFD", "At: l\uFFFD", "\nm\uFFFD\n"]) assert.ok(body.body.includes(text), text);
  // The email's headers, written raw, carry U+FFFD too.
  assert.ok(calls.mail[0].isWellFormed());
  assert.ok(calls.mail[0].includes("Reply-To: <a\uFFFD@lab.example.org>"));
  assert.ok(calls.mail[0].includes('filename="p\uFFFD.gb"'));
  // A low half before a high one are two lone halves, not a pair.
  await send({ ...report, summary: `${low}${high}` });
  assert.equal(calls.github[1].body.title, "\uFFFD\uFFFD");
});

test("whole emoji and other text go through as they are", async () => {
  const { calls, send } = service();
  const text = "Map \u{1F600} blank, żółw, 日本語, \u{1F9EC}";
  assert.equal((await send({ ...report, summary: text, details: text, name: "Zoë \u{1F9EC}" })).status, 200);
  const { title, body } = calls.github[0].body;
  assert.equal(title, text);
  assert.ok(body.includes(`\n${text}\n`));
  assert.ok(body.includes("Sent by: `Zoë \u{1F9EC}`"));
});
