import { describe, it, expect, afterEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { redact } from "../../src/memory/redact.js";
import { openMemoryDb } from "../../src/memory/libsql-db.js";
import { writeStm } from "../../src/tools/memory/write-stm.js";
import { taskStateWrite } from "../../src/tools/memory/task-state-write.js";
import { Embedder } from "../../src/ollama/embeddings.js";
import type { OllamaClient } from "../../src/ollama/client.js";

// Every value is made at run time from parts, so no secret scanner reports this file.
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
const rnd = (n: number, alphabet = ALPHABET, seed = 7) => {
  let x = seed;
  return Array.from({ length: n }, () => alphabet[(x = (x * 48271) % 2147483647) % alphabet.length]).join("");
};
const hex = (n: number) => rnd(n, "0123456789abcdef");
const upper = (n: number) => rnd(n, "ABCDEFGHJKLMNPQRSTUVWXYZ234567");
const b64 = (s: string) => Buffer.from(s).toString("base64url");
const dashes = "-".repeat(5);
const pem = (kind: string, body: string, end = true) =>
  `${dashes}BEGIN ${kind}${dashes}\n${body}${end ? `\n${dashes}END ${kind}${dashes}` : ""}`;

// [name, text before, secret, text after]
const SECRETS: [string, string, string, string][] = [
  ["Anthropic", "use ", "sk-" + "ant-api03-" + rnd(90), " now"],
  ["OpenAI", "", "sk-" + "proj-" + rnd(60), "."],
  ["Stripe", "key: ", "sk_" + "live_" + rnd(24), ""],
  ["GitHub", "clone with ", "gh" + "p_" + rnd(36), " please"],
  ["GitHub fine grained", "", "github" + "_pat_" + rnd(22) + "_" + rnd(59), ""],
  ["GitLab", "", "gl" + "pat-" + rnd(20), ""],
  ["AWS id", "id ", "AK" + "IA" + upper(16), " and"],
  ["AWS secret", "aws_secret_access_key = ", rnd(18) + "/" + rnd(10) + "+" + rnd(10), "\nregion = eu"],
  ["Google", "?key=", "AI" + "za" + rnd(35), "&q=1"],
  ["Slack", "", "xo" + "xb-" + rnd(12, "123456789") + "-" + rnd(24), ""],
  ["Slack hook", "https://hooks.slack.com/services/", "T" + upper(8) + "/B" + upper(8) + "/" + rnd(24), ""],
  ["npm", "_authToken=", "np" + "m_" + rnd(36), ""],
  ["JWT", "cookie ", `${b64('{"alg":"HS256"}')}.${b64('{"sub":"1234567890"}')}.${rnd(43)}`, " expired"],
  ["PEM", "my key:\n", pem("RSA PRIVATE KEY", rnd(64) + "\n" + rnd(40) + "=="), "\nthanks"],
  ["PEM on one line", "my key: ", pem("OPENSSH PRIVATE KEY", rnd(64) + "\n" + rnd(40)).replace(/\n/g, " "), " thanks"],
  ["PEM without end", "", pem("PRIVATE KEY", rnd(64) + "\n" + rnd(40), false), ""],
  ["URL password", "postgres://app:", "Tr0ub" + "4dor", "@db.internal:5432/app"],
  ["URL password with @", "redis://:", "p@" + "ss9x", "@cache:6379"],
  ["Bearer", "Authorization: Bearer ", rnd(32), "\nAccept: */*"],
  ["Basic", "authorization: Basic ", Buffer.from("admin:" + "pw").toString("base64"), ""],
  ["password=", "DB_PASSWORD=", "hun" + "ter2", "\nDB_USER=app"],
  ["password in quotes", "const password = \"", "Swordfish" + "!", "\";"],
  ["password in a sentence", "the password is ", "Blue" + "Horse77", ", try it"],
  ["connection string", "Server=db;Password=", "Kq9" + "!vRt2", ";Database=x"],
  ["token: hex", "token: ", hex(40), ""],
  ["JSON", "{\"client_secret\": \"", rnd(32), "\", \"n\": 1}"],
  ["JSON in JSON", "{\\\"apiKey\\\": \\\"", rnd(32), "\\\"}"],
  ["CLI flag", "deploy --token ", rnd(24), " --prod"],
  ["API key in a sentence", "my api key is ", rnd(32), ""],
  ["long value", "GOOGLE_CREDENTIALS=", rnd(3000), " end"],
];

const uuid = `${hex(8)}-${hex(4)}-4${hex(3)}-a${hex(3)}-${hex(12)}`;
const KEEP = [
  `commit ${hex(40)} fixes ${hex(7)}`,
  `session ${uuid} ended`,
  `"integrity": "sha512-${rnd(86)}=="`,
  `checksum = "${hex(64)}"`,
  "src/auth/token-store.ts:42 calls refreshToken(oldToken2)",
  "password = os.environ['DB_PASSWORD_2']",
  "password: string; token?: Oauth2TokenResponse",
  "const token = utf8ToBase64Url2(header)",
  "token = request.headers.v2.token1",
  "password=password1, secret = SECRET_KEY_2024",
  "secret_file = /run/secrets/db1 and token_url = \"https://a.example/oauth2/v1/token2\"",
  "API_KEY=${API_KEY_V2} or $API_KEY_V2 or <your-api-key-123>",
  "max_tokens: 200000, input_tokens=1234567890123456789",
  "http://localhost:8080/@scope/pkg and git@github.com:owner/repo1.git",
  "Bearer authentication-scheme-is-required for the route",
  "Basic authentication with a password is required",
  `if (key.indexOf('${dashes}BEGIN PRIVATE KEY${dashes}') !== 0) throw new TypeError('${dashes}END PRIVATE KEY${dashes}')`,
  "class sk-fading-circle-delay-animation",
  "\"js-tokens\": \"^4.0.0\", \"node_modules/js-tokens\": {",
];

describe("redact", () => {
  it.each(SECRETS)("%s: the secret goes, the text around it stays", (_name, before, secret, after) => {
    const out = redact(before + secret + after);
    expect(out).toBe(`${before}[redacted]${after}`);
    expect(redact(out)).toBe(out);
  });

  it.each(KEEP)("keeps: %s", (text) => {
    expect(redact(text)).toBe(text);
  });

  it("leaves JSON valid when the value holds secrets", () => {
    const value = { note: SECRETS.map(([, a, s, b]) => a + s + b).join("\n"), last: "kept" };
    const out = JSON.parse(redact(JSON.stringify(value))) as typeof value;
    expect(out.last).toBe("kept");
    for (const [name, , secret] of SECRETS) {
      expect(out.note, name).not.toContain(secret);
    }
    expect(out.note).not.toContain("PRIVATE KEY");
  });

  // WHY: the hooks run on every prompt. A pattern that scans again from each
  // position takes minutes on these texts, not milliseconds.
  it("stays linear on 200 KB of hostile text", () => {
    const units = [
      "a", "a-", "A1", "=", " ", "\\n", "sk-", "sk-a", "eyJ", "eyJaaaaaaaa.", "://", "://a:", "a:b@", "token:", "token=a1B2", "secret-", "password",
      "password: ", "--token ", "Bearer ", "Bearer a1", "api key is ", `${dashes}BEGIN PRIVATE KEY${dashes}`, `${dashes}BEGIN PRIVATE KEY${dashes} a`, "token \"", "\"token\":\"a",
    ];
    for (const u of units) {
      const text = u.repeat(Math.ceil(200_000 / u.length));
      const before = process.cpuUsage(); // CPU time: a busy machine must not fail this
      redact(text);
      expect(process.cpuUsage(before).user / 1000, JSON.stringify(u)).toBeLessThan(1000);
    }
  });
});

describe("no secret reaches the store or the embedding call", () => {
  let dir = "";
  afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

  it("covers a plain row and a JSON row, in the file and at the embedder", async () => {
    dir = mkdtempSync(join(tmpdir(), "redact-"));
    const key = "sk-" + "ant-api03-" + rnd(80);
    const embedded: string[] = [];
    const client = { embed: async (r: { input: string }) => { embedded.push(r.input); return new Float32Array([1, 0, 0, 0]); } };
    const embedder = new Embedder({ client: client as unknown as OllamaClient, model: "m" });
    const file = join(dir, "t.db");
    const db = await openMemoryDb({ localPath: file, repo: "o/r" });
    await writeStm({ db, embedder, input: { type: "observation", content: `deploy uses ${key} today`, sources: [`curl -H ${key}`] } });
    await taskStateWrite({ db, embedder, input: { epic_id: "e1", title: `rotate ${key}`, status: "active", plan: [{ step: `first\n${key}`, status: "todo" }], open_threads: [], touched: [], blockers: [] } } as unknown as Parameters<typeof taskStateWrite>[0]);
    const rows = await db.all<{ content: string }>("SELECT content FROM memory");
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.content.includes("[redacted]"))).toBe(true);
    expect(embedded.join()).not.toContain(key);
    await db.all("PRAGMA wal_checkpoint(TRUNCATE)");
    await db.close();
    expect(readFileSync(file).includes(key)).toBe(false);
  });
});
