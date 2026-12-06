// Shared credential shapes for `check:secrets` (tracked files) and the PR
// rules check (titles, descriptions and commit messages). Findings carry only
// the rule name and line, never the matched text.

// ── 1. Credential shapes ──────────────────────────────────
//
// Each regex demands a realistic secret BODY after the prefix, so the bare
// prefix appearing in prose (this repo's own docs use these prefixes as
// examples) cannot match.
const RULES = [
  { name: "PostHog personal API key (phx_)", re: /\bphx_[A-Za-z0-9]{32,}/ },
  {
    name: "Supabase secret/service key (sb_secret_)",
    re: /\bsb_secret_[A-Za-z0-9_-]{20,}/,
  },
  { name: "Anthropic API key (sk-ant-)", re: /\bsk-ant-[A-Za-z0-9_-]{20,}/ },
  { name: "OpenAI API key (sk-…)", re: /\bsk-(?:proj-)?[A-Za-z0-9]{40,}/ },
  { name: "GitHub PAT (ghp_/gho_)", re: /\bgh[po]_[A-Za-z0-9]{36,}/ },
  {
    name: "GitHub App/user token (ghs_/ghu_/ghr_)",
    re: /\b(?:ghs_\d+_[A-Za-z0-9._-]{40,}|ghs_[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]{8,})+|gh[sur]_[A-Za-z0-9]{36,})\b/,
  },
  {
    name: "GitHub fine-grained PAT (github_pat_)",
    re: /\bgithub_pat_[A-Za-z0-9_]{50,}/,
  },
  { name: "GitLab PAT (glpat-)", re: /\bglpat-[A-Za-z0-9_-]{20,}/ },
  { name: "npm access token (npm_)", re: /\bnpm_[A-Za-z0-9]{36,}/ },
  { name: "Slack token (xox…)", re: /\bxox[baprs]-[A-Za-z0-9-]{20,}/ },
  { name: "Linear API key (lin_api_)", re: /\blin_api_[A-Za-z0-9_-]{20,}/ },
  { name: "Google API key (AIza)", re: /\bAIza[A-Za-z0-9_-]{35}\b/ },
  {
    name: "Stripe live secret key",
    re: /\b(?:sk|rk)_live_[A-Za-z0-9]{24,}/,
  },
  {
    name: "WorkOS API key (sk_)",
    re: /\bsk_(?:(?:test|live)_)?[A-Za-z0-9_-]{32,}\b/,
  },
  { name: "AWS access key id (AKIA)", re: /\bAKIA[0-9A-Z]{16}\b/ },
  {
    name: "Private key block",
    re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/,
  },
  // Database URLs that carry credentials AND point somewhere real. Exact host
  // and reserved suffix checks keep the everyday local fixtures green
  // (postgres://postgres:postgres@localhost:5432/… in CI services and
  // apps/control-plane/.env.example) while catching a managed/pooler endpoint — which is
  // how a production Postgres URL slipped into the tree unnoticed. Note that a
  // Supabase pooler URL carries the project ref in the USERNAME and often no
  // password at all, so a password is deliberately not required.
  {
    name: "Database URL with credentials (non-local host)",
    re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/[^\s"'`/@]+@[A-Za-z0-9][A-Za-z0-9.-]*(?::[0-9]+)?/,
    isFixture: (match) => {
      try {
        const hostname = new URL(match).hostname.toLowerCase().replace(/\.$/, "");
        return ["localhost", "127.0.0.1", "0.0.0.0", "host.docker.internal", "db"].includes(hostname) ||
          /\.(?:test|invalid|localhost)$/.test(hostname) ||
          /^(?:192\.0\.2|198\.51\.100|203\.0\.113)\.[0-9]{1,3}$/.test(hostname);
      } catch { return false; }
    },
  },
  // A Supabase project ref is exactly 20 lowercase alphanumerics. Anchoring on
  // that length keeps placeholders (`<ref>.supabase.co`, `ref.supabase.co`)
  // from matching while pinning a real project's hostname — which is enough to
  // enumerate its public API surface. Kept even though the product no longer
  // uses Supabase: this gate scans for credentials that leak IN, and material
  // from a retired project is exactly what gets pasted back into a repo.
  {
    name: "Supabase project ref hostname",
    re: /\b[a-z0-9]{20}\.supabase\.(?:co|in|net)\b/,
  },
];

// Supabase-issued JWTs are the one shape a plain regex cannot judge: the danger
// is entirely in the payload's `role`. Match a three-segment JWT, then decode
// the middle segment and only flag a Supabase-shaped claim set. This keeps
// synthetic JWT fixtures (packages/protocol's redaction tests build `eyJaaa…`
// strings that decode to nothing) out of the findings.
const JWT_RE = /\beyJ[A-Za-z0-9_-]{6,}\.([A-Za-z0-9_-]{12,})\.[A-Za-z0-9_-]{8,}\b/g;

function supabaseJwtRole(line) {
  JWT_RE.lastIndex = 0;
  let m;
  while ((m = JWT_RE.exec(line)) !== null) {
    let payload;
    try {
      payload = Buffer.from(m[1], "base64url").toString("utf8");
    } catch {
      continue;
    }
    if (!/[{,]\s*"/.test(payload)) continue; // not JSON — random base64
    const role = /"role"\s*:\s*"(service_role|anon)"/.exec(payload);
    if (role) return role[1];
    // `iss: supabase` with any role is still a project-scoped token.
    if (/"iss"\s*:\s*"[^"]*supabase/.test(payload)) return "supabase";
  }
  return null;
}

/** An obvious placeholder, not a credential: strip the vendor prefix and the
 *  remaining body is one character repeated (`ghp_0000…`, `sk-ant-xxxx…`,
 *  `AKIA0000000000000000`). Test fixtures need a token of REALISTIC LENGTH to
 *  exercise length-dependent masking/redaction, so they cannot simply be
 *  shortened below a rule threshold — and a body with ≤ 2 distinct characters
 *  carries no entropy and cannot be a real key. Anything more varied is treated
 *  as real. Rules whose match is a whole URL have no prefix to strip, so the
 *  full match is scored and they never qualify. */
const SECRET_PREFIX_RE =
  /^(?:AKIA|AIza|github_pat_|gh[pousr]_|glpat-|npm_|xox[baprs]-|lin_api_|(?:sk|rk)_live_|sk_(?:(?:test|live)_)?|sk-ant-(?:api\d\d-)?|sk-proj-|sk-|phx_|sb_secret_)/;

function looksLikePlaceholder(match) {
  const body = match.replace(SECRET_PREFIX_RE, "").replace(/[^A-Za-z0-9]/g, "");
  if (body.length < 8) return false;
  return new Set(body).size <= 2;
}

// One global copy per rule, compiled once. No rule's body can contain a
// newline, so scanning a file's whole text finds exactly the matches a
// line-by-line scan would; offsets map back to their 1-based line numbers.
const GLOBAL_RULES = RULES.map((rule, index) => ({
  ...rule,
  index,
  global: new RegExp(rule.re.source, "g"),
}));
const JWT_RULE_INDEX = RULES.length;

function lineIndex(text) {
  const starts = [0];
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1))
    starts.push(at + 1);
  return (offset) => {
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const middle = (low + high + 1) >> 1;
      if (starts[middle] <= offset) low = middle;
      else high = middle - 1;
    }
    return { line: low + 1, start: starts[low], end: starts[low + 1] ?? text.length + 1 };
  };
}

/** Every credential-shaped match in `text`, ordered by line, rule and offset. */
export function findSecrets(text) {
  let locate = null;
  const at = (offset) => (locate ??= lineIndex(text))(offset);
  const findings = [];
  for (const rule of GLOBAL_RULES) {
    // Inspect every occurrence: an example earlier on a line must never
    // hide a real credential later on that line.
    rule.global.lastIndex = 0;
    for (let m; (m = rule.global.exec(text)) !== null; ) {
      if (!looksLikePlaceholder(m[0]) && !rule.isFixture?.(m[0]))
        findings.push({ line: at(m.index).line, rule: rule.name, order: rule.index, offset: m.index });
    }
  }
  // A line reports the first Supabase-shaped JWT it contains, as before.
  if (text.includes("eyJ")) {
    const checkedLines = new Set();
    JWT_RE.lastIndex = 0;
    for (let m; (m = JWT_RE.exec(text)) !== null; ) {
      const location = at(m.index);
      if (checkedLines.has(location.line)) continue;
      checkedLines.add(location.line);
      const role = supabaseJwtRole(text.slice(location.start, location.end - 1));
      JWT_RE.lastIndex = location.end;
      if (role)
        findings.push({
          line: location.line,
          rule: `Supabase JWT (role=${role})`,
          order: JWT_RULE_INDEX,
          offset: m.index,
        });
    }
  }
  findings.sort((a, b) => a.line - b.line || a.order - b.order || a.offset - b.offset);
  return findings.map(({ line, rule }) => ({ line, rule }));
}
