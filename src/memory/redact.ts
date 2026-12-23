/**
 * Replace known secret shapes with `[redacted]`. The store adapter
 * (libsql-db.ts) and the Embedder call this on every text, so no writer has to.
 *
 * The text can be JSON, thus no pattern goes across a quote or a backslash.
 * Each pattern starts at one fixed place and has a limit or cannot fail after a
 * long scan, so the time stays linear.
 *
 * ponytail: shapes only. A secret with no known prefix, no key name and no URL
 * around it stays. `backant-memory forget` removes such a row.
 */
const MARK = "[redacted]";

// Not inside a longer word. "\n" can be two characters here (JSON text).
const START = String.raw`(?<=^|[^\w-]|\\[nrt])`;

const PROVIDER_KEY = new RegExp(
  START +
    "(?:" +
    [
      String.raw`sk-[\w-]{20,}`, // OpenAI, Anthropic, OpenRouter
      String.raw`[sr]k_(?:live|test)_\w{10,}`, // Stripe
      String.raw`whsec_[\w+/=]{16,}`,
      String.raw`gh[pousr]_\w{30,}`, // GitHub
      String.raw`github_pat_\w{30,}`,
      String.raw`glpat-[\w-]{20,}`, // GitLab
      String.raw`(?:AKIA|ASIA)[A-Z0-9]{16}(?!\w)`, // AWS
      String.raw`AIza[\w-]{35}`, // Google
      String.raw`GOCSPX-[\w-]{20,}`,
      String.raw`ya29\.[\w-]{20,}`,
      String.raw`xox[abeoprs]-[\w-]{10,}`, // Slack
      String.raw`xapp-[\w-]{20,}`,
      String.raw`npm_[A-Za-z0-9]{36,}`,
      String.raw`pypi-[\w-]{50,}`,
      String.raw`hf_[A-Za-z0-9]{30,}`, // Hugging Face
      String.raw`gsk_[A-Za-z0-9]{40,}`, // Groq
      String.raw`xai-[A-Za-z0-9]{40,}`,
      String.raw`r8_[A-Za-z0-9]{30,}`, // Replicate
      String.raw`do[opr]_v1_[a-f0-9]{40,}`, // DigitalOcean
      String.raw`shp(?:at|ca|pa|ss)_[A-Fa-f0-9]{32,}`, // Shopify
      String.raw`SG\.[\w-]{16,}\.[\w-]{16,}`, // SendGrid
      String.raw`hvs\.[\w-]{20,}`, // Vault
      String.raw`lin_api_\w{30,}`,
      String.raw`sbp_[a-f0-9]{40,}`, // Supabase
      String.raw`AGE-SECRET-KEY-1[A-Z0-9]{50,}`,
      String.raw`eyJ[\w-]{8,}\.eyJ[\w-]{8,}(?:\.[\w-]*)?`, // JWT
    ].join("|") +
    ")",
  "g",
);

const SLACK_HOOK = /(hooks\.slack\.com\/services\/)[\w/]{20,}/g;

// With an end line: all of the block. Cut before the end line: the base64 lines.
// The begin line alone is code, not a key.
const PEM =
  /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----(?:(?:(?!-----)[^"'`])*-----END [A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?-----|(?:(?:\s|\\[nr])*[A-Za-z0-9+/=]{16,})+)/g;

const URL_PASSWORD = /(:\/\/[^\s/:@"'`\\]*:)([^\s/"'`\\]+)(?=@)/g;

const AUTH_HEADER = /\b(Bearer|Basic)(\s{1,5})([\w.~+/-]{8,}={0,2})/gi;

const SEPARATOR = String.raw`(?:\\{0,3}["'\x60])?(?:[ \t]{0,5}(?:=>|:=|[:=])[ \t]{0,5}| is |(?<=--[\w-]{1,40}) )(\\{0,3}["'\x60])?`;
const ASSIGNMENT = new RegExp(
  "(?:(passwords?|passwd|passwort|passphrase|pwd)|" +
    String.raw`(?:passw|secret|token|credential|authorization|(?:api|access|account|auth|encryption|master|private|service|signing)[_ -]?key)[\w-]{0,30})` +
    SEPARATOR,
  "gi",
);
// The first part has a limit because a rejected value is scanned again.
const QUOTED = /[^"'`\\\r\n]{7,200}/y;
const BARE = /[^\s"'`\\,;&]{7,200}/y;
const REST = /[^\s"'`\\,;&]*/y;

/** Letters and digits change often: a generated value, not words. */
function isRandom(v: string): boolean {
  const changes = v.match(/[a-z](?=[A-Z\d])|[A-Z](?=\d)|\d(?=[A-Za-z])/g)?.length ?? 0;
  return /\d/.test(v) && changes >= 3 && changes / v.length >= 0.18;
}

/** A path, a URL, a template or a placeholder, not the secret itself. */
const REFERENCE = /^(?:[~.]{0,2}\/[a-z.]|[a-z][\w+.-]{0,20}:\/\/|\$[A-Za-z_{(]|%[\w({]|[<{[(‹⟦*])/;
/** Code without quotes: a call, a generic type, an index or a property. */
const CODE = /^(?:[\w$.:?!-]*[([<{‹⟦]|[A-Za-z_$][\w$]*(?:(?:\??\.|::)[A-Za-z_$][\w$]*)+[)\]}.]*$)/;
const PLACEHOLDER = /^(?:[a-z_-]*pass(?:word|wd)?|[a-z_-]*secret|x+|\*+)\d*$/i;

function isSecretValue(v: string, password: boolean, quoted: boolean): boolean {
  if (REFERENCE.test(v) || PLACEHOLDER.test(v) || (!quoted && CODE.test(v))) return false;
  if (!password) return v.length >= 16 && !/\s/.test(v) && isRandom(v);
  return /[A-Za-z]/.test(v) && /[\d!#$%^&*@+]/.test(v) && !/\s/.test(v);
}

function redactAssignments(text: string): string {
  let out = "";
  let pos = 0;
  ASSIGNMENT.lastIndex = 0;
  for (let m = ASSIGNMENT.exec(text); m; m = ASSIGNMENT.exec(text)) {
    const start = ASSIGNMENT.lastIndex;
    const value = m[2] ? QUOTED : BARE;
    value.lastIndex = start;
    const v = value.exec(text)?.[0];
    if (!v || !isSecretValue(v, m[1] !== undefined, m[2] !== undefined)) continue;
    REST.lastIndex = start + v.length;
    REST.exec(text);
    out += text.slice(pos, start) + MARK;
    pos = ASSIGNMENT.lastIndex = REST.lastIndex;
  }
  return pos ? out + text.slice(pos) : text;
}

/** The same for a source file: a key block keeps its lines and their indentation, so the code around it stays correct. */
export const redactFile = (text: string): string => redact(text.replace(PEM, (key) => key.replace(/\S[^\r\n]*/g, MARK)));

/** A sentence about a login or a key. */
const TOLD = /pass(?:word|wort|wörter|phrase|code)|kennw(?:ort|örter)|credential|zugangsdaten|log[ -]?in\b|token|secret|\bkey\b|schlüssel/i;
/** "The password for the staging database is S3cret!Pass99", "with the password S3cret!Pass99". */
const TOLD_PASSWORD = /((?:password|passwort|kennwort|passphrase|passcode|secret)\b(?:[^.!?\n]{0,80}?\b(?:is|ist|was|war|lautet))?\s+)([^\s"'`,;()]{6,200})/gi;
/** A file, a version, a mail address or a number with a unit. */
const PLAIN = /^(?:.*\.[a-z]{1,5}|v?\d+(?:[.,:-]\d+)*[a-z%]{0,3}|[^\s@]+@[^\s@]+\.[a-z]{2,})$/i;

/**
 * For the words of a person: there the value is often not next to its name. The word must look like a
 * password or a key, because "we store passwords with argon2id" is a fact that must stay.
 * `question`: the text answers it, so the name can be there and the text can be the value alone.
 */
export function redactSpoken(text: string, question = ""): string {
  const hide = (word: string, isSecret: (w: string) => boolean): string => {
    const w = word.replace(/[.!?:]+$/, "");
    return !PLAIN.test(w) && !REFERENCE.test(w) && isSecret(w) ? MARK + word.slice(w.length) : word;
  };
  const mixed = (w: string) => w.length >= 8 && !w.includes("/") && [/[a-z]/, /[A-Z]/, /\d/, /[!#$%^&*?@+]/].every((re) => re.test(w));
  const generated = (w: string) => w.length >= 16 && /\d/.test(w) && /[a-z]/i.test(w) && (isRandom(w) || /^[\da-f-]+$/i.test(w));
  if (/password|passwort|kennwort|passphrase|passcode|secret/i.test(question) && /^\S{6,200}$/.test(text)) text = hide(text, (w) => isSecretValue(w, true, false) || mixed(w) || generated(w));
  let before = question; // "Here is the password for staging. S3cret!Pass99"
  return redact(text).replace(/[^\n]+?(?:[.!?](?=\s)|\n|$)/g, (sentence) => {
    const told = TOLD.test(before) || TOLD.test(sentence);
    before = sentence;
    return !told ? sentence : sentence
      .replace(TOLD_PASSWORD, (_, head: string, word: string) => head + hide(word, (w) => isSecretValue(w, true, false)))
      .replace(/[^\s"'`,;()]{8,200}/g, (word) => hide(word, (w) => mixed(w) || generated(w)));
  });
}

export function redact(text: string): string {
  if (text.length < 8) return text;
  const t = text
    .replace(PEM, MARK)
    .replace(PROVIDER_KEY, (k) => (k.startsWith("sk-") && !/\d/.test(k) ? k : MARK)) // "sk-fading-circle-..." is CSS
    .replace(SLACK_HOOK, `$1${MARK}`)
    .replace(URL_PASSWORD, (all, head: string, pw: string) => (REFERENCE.test(pw) || PLACEHOLDER.test(pw) ? all : head + MARK))
    .replace(AUTH_HEADER, (all, scheme: string, gap: string, v: string) => {
      const secret = /^basic$/i.test(scheme)
        ? /^[\x20-\x7e]*:[\x20-\x7e]*$/.test(Buffer.from(v, "base64").toString("latin1"))
        : v.length >= 16 && isRandom(v);
      return secret ? scheme + gap + MARK : all;
    });
  return redactAssignments(t);
}
