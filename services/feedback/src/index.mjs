// Copyright (C) 2026 Mateusz Jaskolowski and Strandivo contributors
// SPDX-License-Identifier: GPL-3.0-or-later

// feedback.strandivo.com: where Help → Send Feedback… sends a report (part 4 of
// docs/updates-feedback-usage-plan.md). It checks the report with the app's own rules
// (src/lib/feedback.ts), files it as an issue in the repository as a GitHub App's bot,
// with a token made for that report that can only write issues, and answers with the
// issue's number. The issue is public, so the
// reporter's email address and any attached file never go in it: they are emailed to the
// maintainer alone, with the issue's link. It logs nothing (wrangler.toml) and keeps
// only two numbers a day (schema.sql): the reports that came and the ones GitHub turned
// down. Past DAILY_REPORTS of the first less the second, reports are turned away; past
// DAILY_FAILURES of the second, GitHub isn't asked again that day. How often one network
// sends is held back by Cloudflare's rate limiter.

import { codeSpan, crashLines, describeSystem, FEEDBACK_KINDS, fenced, reportProblem } from "../../../src/lib/feedback.ts";

export const REPO = "Mateusz-Jaskolowski/Strandivo";
const GITHUB_HEADERS = { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28", "user-agent": "strandivo-feedback" };
/** A report with the largest file the app attaches, as JSON, and some room. */
export const MAX_BYTES = 2_600_000;
/** GitHub's own labels where they fit, so the repository needs only "from-app" added. */
export const LABELS = { bug: "bug", idea: "enhancement", question: "question" };
const FROM = "noreply@strandivo.com";
/**
 * Reports taken in a day (UTC), from everyone together. An app can't keep a secret, so
 * anyone can send reports; this caps the issues a flood makes in a day, and the emails
 * about them. A report GitHub turns down gives its place back; one turned away keeps it.
 * Past the limit, reports are turned away until the next day, and the maintainer hears so
 * when the day fills.
 */
export const DAILY_REPORTS = 30;
/**
 * Reports GitHub may turn down in a day before it isn't asked again until the next. They
 * give their places back, so this keeps a day of refusals (an outage, the App suspended
 * during a flood) from being endless calls to GitHub.
 */
export const DAILY_FAILURES = 100;

// Any origin: the app's page is tauri://localhost on a Mac and http://tauri.localhost on
// Windows, and the service takes no cookies or credentials, so nothing is gained by naming them.
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
  "access-control-max-age": "86400"
};

const answer = (status, body) => new Response(JSON.stringify(body), { status, headers: { ...CORS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

/**
 * The issue's text. What the reporter wrote is fenced as plain text, and the name to
 * credit is inline code, so neither can mention anyone, link anywhere or change how the
 * issue looks; the rest is the app's own, checked by reportProblem.
 */
export function issueBody(r) {
  const kind = FEEDBACK_KINDS.find(k => k.id === r.kind)?.label ?? r.kind;
  const lines = [`**${kind}**, sent from the app.`, ""];
  // Older copies send no name.
  if (r.name) lines.push(`Sent by: ${codeSpan(r.name)}`, "");
  if (r.details) lines.push(fenced(r.details), "");
  lines.push("| | |", "| --- | --- |", `| App | ${describeSystem(r.app)} |`, `| Open view | ${r.view} |`, "");
  // Older copies send no crash; everything in it is fenced, though the app made it.
  if (r.crash) lines.push("The app quit unexpectedly, and this is what it noted, with file paths removed:", "", fenced(crashLines(r.crash).join("\n")), "");
  if (r.errors?.length) lines.push("Recent errors, with file paths removed:", "", fenced(r.errors.join("\n")), "");
  const private_ = [r.email ? "an email address for an answer" : "", r.file ? "the open file" : ""].filter(Boolean);
  if (private_.length) lines.push(`_The reporter sent ${private_.join(" and ")}, which went to the maintainer alone._`, "");
  return lines.join("\n");
}

/** Base64 of UTF-8 text, in lines of 76 as email wants. */
function base64(text) {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin).replace(/.{76}(?=.)/g, "$&\r\n");
}

/** A header value that may not be ASCII (RFC 2047). */
const encodedWord = text => `=?UTF-8?B?${base64(text).replace(/\r\n/g, "")}?=`;

/** An email of the Worker's own to the maintainer: plain text, with an ASCII subject. */
function noticeEmail(subject, lines, to) {
  return [
    `From: Strandivo feedback <${FROM}>`,
    `To: <${to}>`,
    `Subject: ${subject}`,
    `Message-ID: <${crypto.randomUUID()}@strandivo.com>`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64(lines.join("\n")),
    ""
  ].join("\r\n");
}

/**
 * The maintainer's email when GitHub turns a report down, saying why, as the Worker keeps
 * no logs. Nothing from the report goes in: the reporter is told it wasn't taken and
 * still has it to send another way. With a database, only the day's first is sent
 * (`firstToday`), so an outage or a flood GitHub holds back doesn't fill the inbox.
 */
export function failureEmail(reason, to, firstToday = false) {
  return noticeEmail("A report couldn't be filed", [
    "A report sent from Strandivo couldn't be filed as an issue just now:",
    "",
    reason,
    "",
    "The reporter was told so and still has the report to send another way. Nothing from it is in this email.",
    ...(firstToday
      ? [
          "Only the day's first is emailed: reports later today may have been turned down too.",
          `After ${DAILY_FAILURES} in a day it stops asking GitHub until midnight UTC, even once GitHub is back. To start it again sooner: https://github.com/${REPO}/blob/main/services/feedback/README.md#if-it-is-flooded`
        ]
      : []),
    "",
    `Setting up the GitHub App: https://github.com/${REPO}/blob/main/services/feedback/README.md#the-github-app`
  ], to);
}

/**
 * The maintainer's email when the day's reports reach DAILY_REPORTS: sent when the day
 * fills, once, or again if a report GitHub turns down later makes room.
 */
export function limitEmail(day, to) {
  return noticeEmail("Today's limit of reports was reached", [
    `${DAILY_REPORTS} reports reached the feedback service today (${day}, UTC), its limit for a day. Until midnight UTC it turns reports away, and reporters are told to send theirs another way.`,
    "",
    `Today's issues from the app: https://github.com/${REPO}/issues?q=is%3Aissue+label%3Afrom-app+created%3A${day}`,
    "",
    "If they are spam, close them there. To stop the service, suspend the GitHub App's installation (GitHub, Settings, Applications). The limit is DAILY_REPORTS in services/feedback/src/index.mjs."
  ], to);
}

/** Why GitHub turned a request down, in its own words, on one line and cut short. */
async function refusal(res, what) {
  const body = await res.json().catch(() => null);
  const message = typeof body?.message === "string" ? `: ${body.message.replace(/\s+/g, " ").slice(0, 200)}` : "";
  return new Error(`GitHub answered ${res.status} ${what}${message}`);
}

/**
 * The attached file's name in the email. The app sends the open file as GenBank, named
 * `<title>.gb`; any other name gets ".gb" added, so a mail client or the system never
 * opens a file sent as `x.html` or `x.command` as a web page or a script.
 */
export function attachmentName(name) {
  // Both quoted MIME parameters use this name. Keep visible Unicode, including accents.
  const safe = name.replace(/["\\/\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "_");
  return /\.gb$/i.test(safe) ? safe : `${safe}.gb`;
}

/**
 * The maintainer's email: the issue's link, the reporter's address as Reply-To, so
 * answering goes to them, and the file attached. Every value in a header has been checked
 * (an address has no spaces or line breaks; a file name no control characters).
 */
export function maintainerEmail(r, issue, to, boundary = `sv-${crypto.randomUUID()}`) {
  const kind = FEEDBACK_KINDS.find(k => k.id === r.kind)?.label ?? r.kind;
  const text = [
    `${kind} #${issue.number}: ${r.summary}`,
    issue.url,
    "",
    r.email ? `The reporter would like an answer at ${r.email} (Reply-To). Their address is not in the issue.` : "The reporter left no email address.",
    r.file ? `They attached the open file, ${attachmentName(r.file.name)}. It is not in the issue.` : ""
  ].join("\n");
  const head = [
    `From: Strandivo feedback <${FROM}>`,
    `To: <${to}>`,
    ...(r.email ? [`Reply-To: <${r.email}>`] : []),
    `Subject: ${encodedWord(`${kind} #${issue.number}: ${r.summary}`)}`,
    `Message-ID: <${crypto.randomUUID()}@strandivo.com>`,
    `Date: ${new Date().toUTCString()}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`
  ];
  const parts = [["Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "", base64(text)].join("\r\n")];
  if (r.file) {
    const name = attachmentName(r.file.name);
    parts.push([`Content-Type: text/plain; charset=utf-8; name="${name}"`, `Content-Disposition: attachment; filename="${name}"`, "Content-Transfer-Encoding: base64", "", base64(r.file.contents)].join("\r\n"));
  }
  return [...head, "", ...parts.map(p => `--${boundary}\r\n${p}`), `--${boundary}--`, ""].join("\r\n");
}

// ---------- who files the issue ----------

const base64url = bytes => {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const base64urlText = text => base64url(new TextEncoder().encode(text));

/** A DER element: its tag, its length and its bytes. */
function der(tag, body) {
  const n = body.length;
  const length = n < 0x80 ? [n] : n < 0x100 ? [0x81, n] : n < 0x10000 ? [0x82, n >> 8, n & 0xff] : [0x83, n >> 16, (n >> 8) & 0xff, n & 0xff];
  return new Uint8Array([tag, ...length, ...body]);
}

/**
 * The App's private key as PKCS#8, which is all WebCrypto takes. GitHub hands out PKCS#1
 * ("BEGIN RSA PRIVATE KEY"), which is wrapped here as an RSA key of PKCS#8, so the file
 * GitHub gives can be set as the secret as it is. A key pasted with "\n" for its line
 * breaks works too.
 */
export function pkcs8(pem) {
  const m = /-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END (?:RSA )?PRIVATE KEY-----/.exec(pem.replace(/\\n/g, "\n"));
  if (!m) throw new Error("GITHUB_APP_PRIVATE_KEY isn't a private key in PEM.");
  const bytes = Uint8Array.from(atob(m[2].replace(/\s+/g, "")), c => c.charCodeAt(0));
  if (!m[1]) return bytes;
  // SEQUENCE { INTEGER 0, SEQUENCE { OID rsaEncryption, NULL }, OCTET STRING { the key } }
  const version = [0x02, 0x01, 0x00];
  const rsaEncryption = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  return der(0x30, [...version, ...rsaEncryption, ...der(0x04, bytes)]);
}

/**
 * The JSON Web Token a GitHub App signs to ask for an installation's token: RS256, issued
 * a minute back and good for nine, as GitHub takes ten at most and clocks drift.
 */
export async function appJwt(clientId, pem, now = Date.now()) {
  const iat = Math.floor(now / 1000) - 60;
  const head = base64urlText(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64urlText(JSON.stringify({ iat, exp: iat + 600, iss: clientId }));
  const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
  const key = await crypto.subtle.importKey("pkcs8", pkcs8(pem), algorithm, false, ["sign"]);
  const signature = await crypto.subtle.sign(algorithm, key, new TextEncoder().encode(`${head}.${claims}`));
  return `${head}.${claims}.${base64url(new Uint8Array(signature))}`;
}

/**
 * A token to file one report's issue: the GitHub App installation's, made for this report
 * and narrowed to this repository's issues, so issues show the App's bot as their author.
 */
export async function githubToken(env, fetchFn, now = Date.now()) {
  if (!env.GITHUB_APP_CLIENT_ID || !env.GITHUB_APP_INSTALLATION_ID || !env.GITHUB_APP_PRIVATE_KEY) {
    throw new Error("The GitHub App's secrets aren't all set.");
  }
  const installation = String(env.GITHUB_APP_INSTALLATION_ID).trim();
  if (!/^\d+$/.test(installation)) throw new Error("GITHUB_APP_INSTALLATION_ID isn't a number.");
  const jwt = await appJwt(String(env.GITHUB_APP_CLIENT_ID).trim(), env.GITHUB_APP_PRIVATE_KEY, now);
  const res = await fetchFn(`https://api.github.com/app/installations/${installation}/access_tokens`, {
    method: "POST",
    headers: { ...GITHUB_HEADERS, authorization: `Bearer ${jwt}`, "content-type": "application/json" },
    body: JSON.stringify({ repositories: [REPO.split("/")[1]], permissions: { issues: "write" } })
  });
  if (!res.ok) throw await refusal(res, "for a token");
  const { token } = await res.json();
  if (typeof token !== "string" || !token) throw new Error("GitHub gave no token.");
  return token;
}

async function createIssue(r, env, fetchFn) {
  const token = await githubToken(env, fetchFn);
  const res = await fetchFn(`https://api.github.com/repos/${REPO}/issues`, {
    method: "POST",
    headers: { ...GITHUB_HEADERS, authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ title: r.summary, body: issueBody(r), labels: ["from-app", LABELS[r.kind]] })
  });
  if (!res.ok) throw await refusal(res, "for the issue");
  const issue = await res.json();
  return { number: issue.number, url: issue.html_url };
}

// ---------- how much is sent ----------

/**
 * What the per-network limit counts a report against: an IPv4 address as it is, an IPv6
 * one by its first 64 bits. A home or a server is given a whole /64, so it could
 * otherwise send from a new address each time.
 */
export function networkKey(ip) {
  if (!ip) return "unknown";
  if (!ip.includes(":")) return ip;
  // An IPv4 address written at the end ("::ffff:192.0.2.1") takes two groups.
  const groups = s => (s ? s.split(":").flatMap(g => (g.includes(".") ? ["0", "0"] : [g])) : []);
  const [head, tail] = ip.toLowerCase().split("::");
  const front = groups(head);
  const back = tail === undefined ? [] : groups(tail);
  const all = [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back];
  return `${all.slice(0, 4).map(g => parseInt(g, 16).toString(16)).join(":")}::/64`;
}

/**
 * Adds one to the day's reports or failures (schema.sql). For reports it answers `n`, the
 * day's reports less those GitHub turned down, and `failures`; for failures, `n` is the
 * day's refusals. A place is taken before GitHub is asked and a refusal gives it back, so
 * reports sent together can't pass the limit.
 */
export const COUNT_SQL = {
  reports: "INSERT INTO days (day, reports) VALUES (?1, 1) ON CONFLICT (day) DO UPDATE SET reports = reports + 1 RETURNING reports - failures AS n, failures",
  failures: "INSERT INTO days (day, failures) VALUES (?1, 1) ON CONFLICT (day) DO UPDATE SET failures = failures + 1 RETURNING failures AS n"
};

/**
 * Adds one to the day's count of `what` and answers the row (COUNT_SQL), or null without
 * a database or when it fails. A report then goes through as it did before there was one:
 * reports matter more than the limit, and the per-network limit still holds.
 */
async function countToday(db, what, day) {
  if (!db) return null;
  try {
    const row = await db.prepare(COUNT_SQL[what]).bind(day).first();
    return typeof row?.n === "number" ? row : null;
  } catch {
    return null;
  }
}

/** Sends an email of the Worker's own; one that fails changes nothing for the reporter. */
async function notify(env, sendMail, email) {
  if (!env.MAINTAINER_EMAIL) return;
  try {
    await sendMail(env, email(env.MAINTAINER_EMAIL));
  } catch {
    // The reporter's answer is the same either way.
  }
}

async function sendWithBinding(env, raw) {
  const { EmailMessage } = await import("cloudflare:email");
  await env.MAILER.send(new EmailMessage(FROM, env.MAINTAINER_EMAIL, raw));
}

/**
 * Text with each lone half of a surrogate pair as U+FFFD, as encoding it as UTF-8 would. JSON
 * can spell one as an escape ("\ud83d"), plain ASCII on the wire, so it passes every check;
 * GitHub may not take it, and a header can't carry it.
 */
const wellFormed = text => text.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g, pair => (pair.length === 2 ? pair : "\uFFFD"));

/** Content-Length can be absent. Stop at the first chunk over the byte limit. */
async function readReport(body) {
  if (!body) return "";
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export async function handle(request, env, deps = {}) {
  const fetchFn = deps.fetch ?? fetch;
  const sendMail = deps.sendMail ?? sendWithBinding;
  const day = (deps.now ?? new Date()).toISOString().slice(0, 10);
  const url = new URL(request.url);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  if (url.pathname !== "/report") return answer(404, { error: "Not found." });
  if (request.method !== "POST") return answer(405, { error: "Only POST is answered here." });
  if (!(request.headers.get("content-type") ?? "").includes("application/json")) return answer(415, { error: "Send JSON." });
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BYTES) return answer(413, { error: "The report is too big." });

  // Per network, for a minute, by Cloudflare: we keep no addresses ourselves.
  if (env.LIMITER) {
    const { success } = await env.LIMITER.limit({ key: networkKey(request.headers.get("cf-connecting-ip")) });
    if (!success) return answer(429, { error: "Too many reports from this network just now." });
  }

  let report;
  try {
    const text = await readReport(request.body);
    if (text === null) return answer(413, { error: "The report is too big." });
    report = JSON.parse(text, (_key, value) => (typeof value === "string" ? wellFormed(value) : value));
  } catch {
    return answer(400, { error: "The report isn't JSON." });
  }
  const problem = reportProblem(report);
  if (problem) return answer(400, { error: problem });

  // Everyone's reports together, for the day. Not 429, which copies of the app take to
  // mean "wait a minute": every copy shows any other answer's reason as it is.
  const today = await countToday(env.COUNTS, "reports", day);
  if (today !== null && today.failures >= DAILY_FAILURES) return answer(502, { error: "GitHub didn't take the issue just now." });
  if (today !== null && today.n > DAILY_REPORTS) {
    if (today.n === DAILY_REPORTS + 1) await notify(env, sendMail, to => limitEmail(day, to));
    return answer(503, { error: "Too many reports today." });
  }

  let issue;
  try {
    issue = await createIssue(report, env, fetchFn);
  } catch (e) {
    const reason = (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 300);
    const failures = today === null ? null : (await countToday(env.COUNTS, "failures", day))?.n ?? null;
    if (failures === null || failures === 1) await notify(env, sendMail, to => failureEmail(reason, to, failures === 1));
    return answer(502, { error: "GitHub didn't take the issue just now." });
  }

  // The issue is filed whatever happens to the email: the dialog then says the address
  // or file didn't get through, so the reporter can write instead.
  let emailed = true;
  if (report.email || report.file) {
    try {
      if (!env.MAINTAINER_EMAIL) throw new Error("No maintainer address.");
      await sendMail(env, maintainerEmail(report, issue, env.MAINTAINER_EMAIL));
    } catch {
      emailed = false;
    }
  }
  return answer(200, { number: issue.number, emailed });
}

export default { fetch: (request, env) => handle(request, env) };
