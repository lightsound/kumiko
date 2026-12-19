// link hygiene for copied links. a copied link leaves the browser for other
// people, so parameters that exist only to track the clicker are stripped on
// the way out; everything else — values, encoding, ordering, the fragment —
// stays byte-exact so the link opens the same page. the tracker-name lists and
// the host-scoped matching design are adapted from melon's LinkCleaner.swift
// (Apache-2.0, Copyright 2026 The Melon Authors — see the repository NOTICE
// file); the implementation is original TypeScript. filtering matches on the
// percent-decoded parameter name but rebuilds from the raw query text, so kept
// parameters keep their original encoding exactly.

// parameters dropped on every site. global names are matched
// case-insensitively: a tracker in another case is the same tracker, so the
// list itself is lowercase
const GLOBAL_NAMES: ReadonlySet<string> = new Set([
  // ad-click ids
  "fbclid", "gclid", "gclsrc", "dclid", "gbraid", "wbraid", "gad_source", "gad_campaignid", "msclkid", "yclid",
  "twclid", "ttclid", "li_fat_id", "epik", "rdt_cid", "scid", "irclickid", "srsltid",
  // email and marketing platforms
  "mc_cid", "mc_eid", "_hsenc", "_hsmi", "__hssc", "__hstc", "__hsfp", "hsctatracking", "mkt_tok",
  "vero_id", "vero_conv", "_kx", "ml_subscriber", "ml_subscriber_hash", "oly_anon_id", "oly_enc_id",
  "rb_clickid", "s_cid", "wickedid", "ck_subscriber_id",
  // social share ids
  "igshid", "igsh", "_ga", "_gl", "ref_src", "ref_url", "trk", "trkcampaign", "sc_campaign",
  "sc_channel", "sc_content", "sc_medium", "sc_outcome", "sc_geo", "sc_country",
]);

// parameter prefixes dropped on every site, matched on the lowercase name:
// utm_source and friends, plus the piwik/matomo, hubspot and shortio families
const PREFIXES = ["utm_", "pk_", "piwik_", "mtm_", "hsa_", "stm_", "itm_"];

// parameters that only mean tracking on particular sites; elsewhere they may
// be real. unlike the global list these match exact-case, because they are
// aggressive single-purpose names ("s", "t") that should only be dropped in
// the exact shapes those sites emit
const PER_HOST: ReadonlyArray<readonly [string, ReadonlySet<string>]> = [
  ["amazon.", new Set(["pd_rd_r", "pd_rd_w", "pd_rd_wg", "pf_rd_p", "pf_rd_r", "pd_rd_i", "content-id", "spLa"])],
  ["youtube.com", new Set(["feature", "pp", "si"])],
  ["youtu.be", new Set(["feature", "pp", "si"])],
  ["twitter.com", new Set(["s", "t"])],
  ["x.com", new Set(["s", "t"])],
  ["instagram.com", new Set(["img_index"])],
  ["linkedin.com", new Set(["trackingId", "refId", "lipi", "midToken", "midSig", "trk", "eid"])],
  ["tiktok.com", new Set(["_r", "_t", "is_from_webapp", "sender_device", "sender_web_id", "is_copy_url"])],
  ["spotify.com", new Set(["context", "nd", "si"])],
];

// "x.com" matches x.com and its subdomains (not box.com); a key ending in a
// dot ("amazon.") matches that storefront family at any depth
function hostMatchesKey(host: string, key: string): boolean {
  if (key.endsWith(".")) return host.startsWith(key) || host.includes(`.${key}`);
  return host === key || host.endsWith(`.${key}`);
}

function siteNamesFor(host: string): Set<string> {
  const names = new Set<string>();
  for (const [key, values] of PER_HOST) {
    if (hostMatchesKey(host, key)) for (const value of values) names.add(value);
  }
  return names;
}

function isTrackingParam(name: string, siteNames: ReadonlySet<string>): boolean {
  const lower = name.toLowerCase();
  if (GLOBAL_NAMES.has(lower) || siteNames.has(name)) return true;
  return PREFIXES.some((prefix) => lower.startsWith(prefix));
}

// matching uses the decoded name so percent-encoding cannot hide a tracker
// ("utm%5Fsource"); malformed escapes match nothing and the part stays
function decodedName(rawName: string): string {
  try {
    return decodeURIComponent(rawName);
  } catch {
    return rawName;
  }
}

// the normalized host of an absolute web url, or null when the input is not
// one — non-web urls pass through with their query untouched
function webHostOf(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url.hostname;
}

// the span of the raw query inside the input. the first "?" before any "#"
// starts it; a later "?" is fragment text. extraction is textual rather than
// through URL serialization so the original encoding of everything kept
// survives untouched
function querySpan(raw: string): { start: number; end: number } | null {
  const hashIndex = raw.indexOf("#");
  const queryStart = raw.indexOf("?");
  if (queryStart < 0 || (hashIndex >= 0 && hashIndex < queryStart)) return null;
  return { start: queryStart, end: hashIndex >= 0 ? hashIndex : raw.length };
}

// the cleaned form of an absolute http/https url, or the input unchanged when
// it is not a web url, carries no tracking parameters, or cannot be parsed.
// never throws: a link copy must never fail over hygiene
export function cleanLinkUrl(raw: string): string {
  const host = webHostOf(raw);
  if (host === null) return raw;
  const span = querySpan(raw);
  if (span === null) return raw;
  const parts = raw.slice(span.start + 1, span.end).split("&").filter((part) => part !== "");
  if (!parts.length) return raw;
  const siteNames = siteNamesFor(host);
  const kept = parts.filter((part) => !isTrackingParam(decodedName(part.split("=", 1)[0]), siteNames));
  if (kept.length === parts.length) return raw;
  const head = raw.slice(0, span.start);
  const tail = raw.slice(span.end);
  return kept.length ? `${head}?${kept.join("&")}${tail}` : `${head}${tail}`;
}
