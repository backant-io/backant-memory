import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compare, definitions, findPlaces, pauseIfSlow, prefetch } from "../../src/hooks/prefetch.js";
import type { RecallHit } from "../../src/tools/memory/recall.js";

const COOKIE = `import base64

class SessionStore:
    """Keeps sessions."""

    def open_session(self, request):
        return request.cookies.get("session")

    def sign_cookie(self, value, secret_key):
        # The old keys stay valid for reading.
        return base64.b64encode(value + secret_key)
`;
const BILLING = `def charge_invoice(invoice, amount):
    """Send the invoice amount to the bank."""
    return bank.send(invoice.id, amount)

def refund_invoice(invoice):
    return bank.refund(invoice.id)
`;

let repo: string;
let config: string;
const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", ...a], { stdio: ["ignore", "pipe", "ignore"] });
const put = (f: string, text: string) => { mkdirSync(join(repo, f, ".."), { recursive: true }); writeFileSync(join(repo, f), text); };
const ask = async (prompt: string, hits: RecallHit[] = [], seen = new Set<string>()) => prefetch(repo, prompt, await findPlaces(repo, prompt), hits, seen);
const hit = (sources: string[], content = "Q: x A: y"): RecallHit => ({ id: "stm_1", content, weight: 1, score: 1, sources, type: "observation", tier: "stm" }) as RecallHit;

beforeAll(() => {
  // A folder name can hold a wildcard character: in a deny rule only the part of the user is a pattern.
  repo = mkdtempSync(join(tmpdir(), "prefetch-[client]-"));
  // The settings of the person who runs the tests must not count.
  config = mkdtempSync(join(tmpdir(), "prefetch-config-"));
  vi.stubEnv("CLAUDE_CONFIG_DIR", config);
  vi.stubEnv("CLAUDE_PROJECT_DIR", "");
  git("init", "-q");
  put("src/session.py", COOKIE);
  put("src/billing.py", BILLING);
  put("tests/test_session.py", "def test_sign_cookie_secret_key_session():\n    assert sign_cookie\n");
  put("src/other.py", "def unrelated():\n    return 1\n");
  git("add", "."); git("commit", "-q", "-m", "x");
});
afterAll(() => { vi.unstubAllEnvs(); for (const d of [repo, config]) rmSync(d, { recursive: true, force: true }); });

describe("compare: the words find candidates, the embedding model decides if the prompt is about them", () => {
  const PROMPT = "How is the session cookie signed with the secret key when a key is rotated?";
  /** A model that finds the candidates this near to the prompt. */
  const judged = async (prompt: string, near: number, asked: string[] = []) => {
    const embed = async (text: string) => { asked.push(text); return new Float32Array(text.includes("Query: ") ? [1, 0] : [near, Math.sqrt(1 - near * near)]); };
    return prefetch(repo, prompt, await compare(repo, prompt, await findPlaces(repo, prompt), embed)).text;
  };

  it("shows no code when the words fit and the meaning does not", async () => {
    expect((await ask(PROMPT)).text).toContain("sign_cookie");
    expect(await judged(PROMPT, 0.2)).toBe("");
  });

  it("shows code when the meaning fits and the words alone are not sufficient", async () => {
    const prompt = "Accounting says the refund of an invoice arrives two times";
    expect((await ask(prompt)).text).toBe("");
    expect(await judged(prompt, 0.6)).toContain("refund_invoice");
  });

  it("needs less nearness when the words fit very well", async () => {
    expect(await judged("What does the bank get for an invoice?", 0.43)).toContain("charge_invoice");
    expect(await judged("Why does the customer get the refund of an invoice two times?", 0.43)).toBe("");
  });

  it("gives the model the prompt and one outline of the candidates, and does not ask it when almost no word fits", async () => {
    const asked: string[] = [];
    await judged("The session with the lawyers about the new office lease and the parking spaces takes place tomorrow afternoon", 1, asked);
    expect(asked).toEqual([]);
    await judged(PROMPT, 1, asked);
    expect(asked).toHaveLength(2);
    expect(asked[0]).toContain(PROMPT);
    expect(asked[1]).toContain("src/session.py sign_cookie def sign_cookie(self, value, secret_key):");
  });
});

describe("prefetch", () => {
  const PROMPT = "How is the session cookie signed with the secret key when a key is rotated?";

  it("gives the current code of the definition that the prompt needs, with line numbers", async () => {
    const { text, ids } = await ask(PROMPT);
    expect(text).toContain("### src/session.py:9-11 sign_cookie");
    expect(text).toContain("11\t        return base64.b64encode(value + secret_key)");
    expect(text).not.toContain("charge_invoice");
    expect(ids).toContain("code:src/session.py:sign_cookie");
  });

  it.each([
    ["Read"], ["Read(src/**)"], ["Read(./src/session.py)"], ["Read(session.py)"], ["Read(*.py)"], ["Read(/src)"], ["Read(//REPO/src/s?ssion.py)"], ["Read(//LINK/src/**)"],
  ])("shows no code of a file that the user closed with %s", async (rule) => {
    // WHY: Claude Code does not apply its deny rules to a file that a hook reads.
    const link = `${repo}-link`;
    symlinkSync(repo, link);
    put(".claude/settings.local.json", JSON.stringify({ permissions: { deny: ["Bash(rm *)", rule.replace("//REPO", `/${repo}`).replace("//LINK", `/${link}`)] } }));
    try { expect((await ask(PROMPT)).text).not.toContain("sign_cookie"); } finally { rmSync(join(repo, ".claude"), { recursive: true }); rmSync(link); }
  });

  it("applies the deny rules of the user settings, and no rule that is about other files or tools", async () => {
    const deny = (...rules: string[]) => writeFileSync(join(config, "settings.json"), JSON.stringify({ permissions: { deny: rules } }));
    deny("Read(session.py)");
    expect((await ask(PROMPT)).text).toBe("");
    deny("Read(.env)", "Read(~/.ssh/**)", "Read(/src/**)", "Read(session)", "Edit(src/**)", "Bash");
    expect((await ask(PROMPT)).text).toContain("sign_cookie");
    writeFileSync(join(config, "settings.json"), "{ not json");
    expect((await ask(PROMPT)).text).toBe("");
    rmSync(join(config, "settings.json"));
    // The rules of an organization are in a file of their own.
    writeFileSync(join(config, "remote-settings.json"), JSON.stringify({ permissions: { deny: ["Read(/src/session.py)"] } }));
    expect((await ask(PROMPT)).text).toBe("");
    rmSync(join(config, "remote-settings.json"));
  });

  it("closes a folder whose name looks like a set of characters", async () => {
    put("app/[id]/session.py", COOKIE.replace("sign_cookie", "sign_other_cookie"));
    const show = async () => (await ask("How does sign_other_cookie use the secret key for the session?")).text;
    expect(await show()).toContain("sign_other_cookie");
    for (const rule of ["Read(app/[id]/**)", String.raw`Read(/app/\[id\]/session.py)`]) {
      put(".claude/settings.json", JSON.stringify({ permissions: { deny: [rule] } }));
      expect(await show(), rule).not.toContain("def sign_other_cookie");
    }
    for (const d of [".claude", "app"]) rmSync(join(repo, d), { recursive: true });
  });

  it("applies the local settings of the main checkout in a worktree", async () => {
    const wt = `${repo}-wt`;
    git("worktree", "add", "-q", "--detach", wt);
    const show = async () => prefetch(wt, PROMPT, await findPlaces(wt, PROMPT)).text;
    expect(await show()).toContain("sign_cookie");
    put(".claude/settings.local.json", JSON.stringify({ permissions: { deny: ["Read(/src/**)"] } }));
    try { expect(await show()).toBe(""); } finally { rmSync(join(repo, ".claude"), { recursive: true }); git("worktree", "remove", "--force", wt); }
  });

  it("does not show a secret that is in the code, and keeps the line numbers", async () => {
    const key = ["sk", "proj", "a1B2c3D4e5F6g7H8i9J0k1L2"].join("-");
    put("src/session.py", COOKIE.replace("# The old keys stay valid for reading.", `secret_key = secret_key or "${key}"`));
    const { text } = await ask(PROMPT);
    put("src/session.py", COOKIE);
    expect(text).not.toContain(key);
    expect(text).toContain('10\t        secret_key = secret_key or "[redacted]"');
    expect(text).toContain("11\t        return base64");
  });

  it("does not show the end of a key block that begins before the part that is shown", async () => {
    // WHY: the filter knows a key by its first line, and a long definition is cut.
    const line = "QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo0MTIzNDU2Nzg5";
    const dashes = "-".repeat(5);
    const body = [`    key = """${dashes}BEGIN PRIVATE KEY${dashes}`, ...Array(60).fill(line), `${dashes}END PRIVATE KEY${dashes}"""`, ...Array(40).fill("    session_cookie = sign(session_cookie, secret_key)")];
    put("src/session.py", ["def sign_session_cookie(secret_key):", ...body].map((l, i) => (i && !l.startsWith(" ") ? `    ${l}` : l)).join("\n") + "\n");
    const { text } = await ask(PROMPT);
    put("src/session.py", COOKIE);
    expect(text).toContain("103\t    session_cookie = sign(session_cookie, secret_key)");
    expect(text).toContain("[redacted]");
    expect(text).not.toContain(line);
  });

  it("leaves a repo that is too large to search alone after two slow prompts, for a day", async () => {
    // A git that writes without an end is the same as one with no result in time.
    const bin = mkdtempSync(join(tmpdir(), "prefetch-git-"));
    writeFileSync(join(bin, "git"), "#!/bin/sh\nexec yes src/session.py:1:session\n");
    chmodSync(join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}:/usr/bin:/bin`);
    const slow = (await findPlaces(repo, PROMPT)).slow;
    vi.stubEnv("PATH", process.env.PATH!.replace(`${bin}:`, ""));
    expect(slow).toBe(true);

    pauseIfSlow(bin, repo).record(true);
    expect(pauseIfSlow(bin, repo).skip).toBe(false);
    pauseIfSlow(bin, repo).record(false); // a cold disk is slow one time
    pauseIfSlow(bin, repo).record(true);
    expect(pauseIfSlow(bin, repo).skip).toBe(false);
    pauseIfSlow(bin, repo).record(true);
    expect(pauseIfSlow(bin, repo).skip).toBe(true);
    expect(pauseIfSlow(bin, `${repo}/src`).skip).toBe(false);
    const dayAgo = new Date(Date.now() - 25 * 60 * 60 * 1000);
    for (const f of readdirSync(join(bin, "slow-search"))) utimesSync(join(bin, "slow-search", f), dayAgo, dayAgo);
    expect(pauseIfSlow(bin, repo).skip).toBe(false);
    rmSync(bin, { recursive: true });
  });

  it("reads the working tree, so an edit after the commit is visible", async () => {
    put("src/session.py", COOKIE.replace("base64.b64encode", "hmac_sha256"));
    expect((await ask(PROMPT)).text).toContain("hmac_sha256(value + secret_key)");
    put("src/session.py", COOKIE);
  });

  it("is silent on prompts that name no place in the code: a wrong place costs tokens on each later turn", async () => {
    for (const p of ["commit this and open a pull request", "run the tests and tell me the result", "please make it shorter and more friendly", "continue with the next step", "deploy the website to production today", "you are fully responsible for this project now"]) {
      expect((await ask(p)).text, p).toBe("");
    }
  });

  it("gives a prompt in another language the same code", async () => {
    // WHY: a word that is in no source file counted as evidence against the code, and in a German
    // prompt this is almost each word. 1 of 36 German questions got code, against 36 of 36 in English.
    for (const p of [
      "Wie wird das Session-Cookie signiert, und was passiert mit dem alten Schlüssel, wenn ich SECRET_KEY ändere?",
      "Comment est signé le cookie de session, et que devient l'ancienne clé quand je change SECRET_KEY ?",
      "¿Cómo se firma la cookie de session y qué pasa con la clave antigua si cambio SECRET_KEY?",
      "Как подписывается session cookie и что будет со старым ключом, если я изменю SECRET_KEY?",
    ]) expect((await ask(p)).text, p).toContain("def sign_cookie(");
    for (const p of ["Danke, das ist gut. Mach bitte weiter mit dem nächsten Punkt.", "Schreib den Text für den Kunden in einem freundlichen Ton", "Merci, continue avec le point suivant"]) expect((await ask(p)).text, p).toBe("");
  });

  it("finds a new file that is not committed: that is where the work is", async () => {
    put("src/refund.py", "def refund_partial_amount(invoice, share):\n    return invoice.total * share\n");
    expect((await ask("How is the refund of a partial amount of an invoice computed?")).text).toContain("src/refund.py:1-2 refund_partial_amount");
    rmSync(join(repo, "src/refund.py"));
  });

  it("puts a file that the prompt names first, also when other files have more of the words", async () => {
    const text = (await ask("Why does session cookie secret key signing break the invoice refund in billing.py?")).ids.join(" ");
    expect(text).toContain("code:src/billing.py:refund_invoice");
  });

  it("does not show generated code", async () => {
    put("src/generated/session_pb2.py", "def sign_cookie_secret_key_session_rotated():\n    return 'generated'\n");
    expect((await ask(PROMPT)).text).not.toContain("generated");
    rmSync(join(repo, "src/generated"), { recursive: true });
  });

  it("does not show tests as the place of an answer", async () => {
    expect((await ask(PROMPT)).text).not.toContain("tests/test_session.py");
  });

  it("names the place of a function that the shown code calls: the agent opens it without a search", async () => {
    put("src/session.py", COOKIE + "        \n    def rotate_cookie(self):\n        return normalize_bytes(self)\n\ndef normalize_bytes(x):\n    y = x\n    return y\n");
    const { text } = await ask("When does the session store rotate the cookie?");
    expect(text).toContain("return normalize_bytes(self)");
    expect(text).toMatch(/Other places in this area: .*src\/session\.py:16-18 normalize_bytes/);
    put("src/session.py", COOKIE);
  });

  it("does not repeat a definition that the session has already", async () => {
    const first = await ask(PROMPT);
    expect((await ask(PROMPT, [], new Set(first.ids))).text).not.toContain("sign_cookie\n");
  });

  it("memory changes the choice: a file that earlier work used comes first", async () => {
    const p = "What happens to an amount when the bank refuses the invoice session?";
    const rank = async (h: RecallHit[]) => (await ask(p, h)).ids;
    expect((await rank([hit(["src/session.py:6"])])).includes("code:src/session.py:open_session")).toBe(true);
    expect((await rank([])).includes("code:src/billing.py:charge_invoice")).toBe(true);
  });

  it("stays in the room that the memory rows leave: Claude Code hides a hook text above 10,000 characters", async () => {
    const body = Array.from({ length: 80 }, (_, i) => `        self.rotated_${i} = sign(cookie, secret, key, session)`).join("\n");
    put("src/long.py", Array.from({ length: 6 }, (_, i) => `def rotate_session_cookie_${i}(self):\n${body}\n`).join("\n"));
    git("add", "."); git("commit", "-q", "-m", "long");
    const pl = await findPlaces(repo, PROMPT);
    for (const room of [9_900, 6_000]) {
      const { text, ids } = prefetch(repo, PROMPT, pl, [], new Set(), room);
      expect(text.length).toBeLessThanOrEqual(room);
      expect(ids.length).toBeGreaterThan(0);
    }
    expect(prefetch(repo, PROMPT, pl, [], new Set(), 100).text).toBe("");
    git("rm", "-q", "-f", "src/long.py"); git("commit", "-q", "-m", "short");
  });

  it("does not follow a link that leaves the repo", async () => {
    const out = mkdtempSync(join(tmpdir(), "prefetch-out-"));
    writeFileSync(join(out, "leak.py"), "def sign_cookie_session_secret_key_rotated():\n    return 'outside'\n");
    symlinkSync(join(out, "leak.py"), join(repo, "src/leak.py"));
    git("add", "."); git("commit", "-q", "-m", "link");
    expect((await ask(PROMPT)).text).not.toContain("outside");
    rmSync(out, { recursive: true, force: true });
  });

  it("passes prompt text to git only as data", async () => {
    const marker = join(repo, "pwned");
    await ask(`$(touch ${marker}) \`touch ${marker}\` --output=${marker} session cookie secret key`);
    expect(execFileSync("ls", [repo]).toString()).not.toContain("pwned");
  });

  it("gives nothing outside a git repo", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prefetch-plain-"));
    expect(prefetch(dir, PROMPT, await findPlaces(dir, PROMPT)).text).toBe("");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("definitions", () => {
  const names = (f: string, t: string) => definitions(f, t).map((d) => `${d.name}:${d.start}-${d.end}`);
  it("finds the range of a definition in the main languages", () => {
    expect(names("a.go", "// Run it.\nfunc (c *Cmd) Run(a int) error {\n\treturn nil\n}\n\ntype Cmd struct {\n\tx int\n}\n")).toEqual(["Run:1-4", "Cmd:6-8"]);
    expect(names("a.rs", "pub(crate) fn walk(x: u8) -> bool {\n    x > 1\n}\n\n#[cfg(test)]\nmod tests {\n    fn t() {}\n}\n")).toEqual(["walk:1-3"]);
    expect(names("a.ts", "export async function load(): Promise<void> {\n  await x();\n}\nexport const LIMIT = 3;\n")).toEqual(["load:1-3", "LIMIT:4-4"]);
    expect(names("a.js", "app.set = function set(k, v) {\n  return k;\n};\n")).toEqual(["set:1-3"]);
  });
  it("finds methods in languages that have no keyword for them, and no calls or conditions", () => {
    expect(names("A.java", "public class Mail {\n    public static List<String> send(String to) {\n        if (to == null) {\n            return none(to);\n        }\n        retry(to);\n        return one(to);\n    }\n}\n")).toEqual(["Mail:1-9", "send:2-8"]);
    expect(names("a.c", "static int read_all(struct buf *b, int fd)\n{\n    while (more(fd)) {\n        fill(b);\n    }\n    return 0;\n}\n")).toEqual(["read_all:1-7"]);
    expect(names("a.cpp", "void Pool::grow(size_t n) {\n    slots.resize(n);\n}\n")).toEqual(["grow:1-3"]);
    expect(names("a.swift", "@MainActor private func refresh() async {\n    await load()\n}\n")).toEqual(["refresh:1-3"]);
  });
  it("a local variable is not a place: it would take the room of a function", () => {
    expect(names("a.js", "function handle(req) {\n  var trust = req.app;\n  return trust;\n}\nvar top = 1;\n")).toEqual(["handle:1-4", "top:5-5"]);
  });
});
