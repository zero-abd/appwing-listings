/**
 * Read each posting and record whether it states a sponsorship barrier.
 *
 * WHY THIS RUNS HERE AND NOT IN THE WORKER.
 *
 * The same reason the mirror does, stated in mirror-listings.mjs: upstream's
 * file is over 10 MB and a free-plan cron invocation gets 10 ms of CPU, so
 * the parse moved to a runner that has minutes. Fetching job descriptions has
 * the identical shape and is worse — this reads HUNDREDS of third-party pages,
 * each one a network round trip to a host we do not control, some of which time
 * out and some of which answer 403. None of that belongs on a 10 ms budget, and
 * a Worker that spent its cron subrequests on Workday would have none left for
 * the mirror it exists to ingest. So it runs beside the mirror, on the runner,
 * and the ANSWER travels in the mirror file instead of the work.
 *
 * WHY THE FACT HAS TO COME FROM THE POSTING.
 *
 * `listings.sponsorship` carries upstream's note and the Apply tab has a "hide
 * sponsorship barriers" filter that reads it. Measured on the board in August
 * 2026, that note held ONE distinct value, the literal string "Other", which says
 * nothing. The filter was never broken. It has never had an input.
 *
 * The posting itself is the input. Measured on a sample of 90 live postings from
 * this board: 76 returned readable text and 13 of those carried a real barrier.
 * That is the filter's first non-empty day.
 *
 * WHAT THIS FILE IS CAREFUL ABOUT.
 *
 * WHAT ONE CACHE ENTRY HOLDS, since three questions are now asked of one fetch:
 *
 *   status, evidence              the sponsorship verdict and its sentence
 *                                 (./sponsorship-text.mjs).
 *   injection, injectionSnippets  text addressed to the READER rather than the
 *                                 applicant, and the passages behind it
 *                                 (./injection-text.mjs).
 *   pay                           what the posting says it pays — `{min, max,
 *                                 period, currency, evidence}` or null
 *                                 (./pay-text.mjs). Null is written on every
 *                                 read, including the ones that found nothing,
 *                                 for the reason `injection: false` is: a
 *                                 posting read today and found to state no rate
 *                                 is a different fact from one nobody has read.
 *   eligibility                   who the posting says may apply: `{gradWindow,
 *                                 degreeLevels, classYears, standing,
 *                                 schoolRule}`, each null unless stated
 *                                 (./eligibility-text.mjs). Absent on an entry
 *                                 written before revision 8. A new-grad entry
 *                                 also has `experience`, the years it requires.
 *   roleType                      "new_grad" when it was read as one: pay and
 *                                 eligibility follow other rules there. Absent
 *                                 means it was read as an internship.
 *   scannedAt, checkedAt          when it was last READ, and when it was last
 *                                 TRIED. The pair that tells a clean posting
 *                                 from an unreachable one.
 *
 * All three come out of ONE round trip, which is the whole reason they share a
 * scanner: the fetch is the expensive half, and a second job asking a second
 * question of the same hosts would double the cost of somebody else's bandwidth
 * to learn something we are already holding the bytes for.
 *
 *   The verdict is not ours.   `classifyPostingText` in sponsorship-text.mjs
 *                              owns every rule, and it is deliberately written
 *                              to MISS rather than guess, because a false
 *                              `no_sponsorship` hides a posting from precisely
 *                              the student who needed it. Nothing here loosens
 *                              that; this file only decides WHAT TEXT the rule
 *                              is asked about.
 *
 *   Unread is not open.        A Workday page fetched as HTML is a JavaScript
 *                              shell that strips to about one character, and
 *                              `classifyPostingText("")` is `open` — the same
 *                              answer a posting with no barrier gives. Conflate
 *                              them and the board claims to have checked
 *                              postings it never read. Text under
 *                              MIN_READABLE_CHARS is recorded as `unread`, kept
 *                              out of the mirror entirely, and retried.
 *
 *   The door before the        Which is a reason to knock somewhere else, not
 *   fetch.                     to accept the shell. ./posting-readers.mjs maps a
 *                              posting URL to the PUBLIC endpoint that ATS's own
 *                              front end reads — Ashby, Greenhouse, Lever,
 *                              Workday, SmartRecruiters, iCIMS — and everything
 *                              downstream is untouched: same stripper, same
 *                              three classifiers, same readable floor. Measured
 *                              8 September 2026, that shell was 561 of 1,931
 *                              postings and 54 of 54 Ashby rows. A reader that
 *                              fails falls through to the HTML fetch and then to
 *                              `unread`; it can never produce a verdict of its
 *                              own.
 *
 *   A page is not always a     Some careers pages answer with their own
 *   posting.                   configuration, an unfilled template or bare site
 *                              navigation: thousands of characters, none of them
 *                              the job. `isShellText` rejects those, and the
 *                              posting is read from the page's own schema.org
 *                              JobPosting block when it carries one.
 *
 *   Somebody else's server.    A descriptive User-Agent naming the product and a
 *                              way to reach us, one request at a time to any one
 *                              host with a pause after it, a per-request timeout,
 *                              four requests in flight in all, a whole-run wall
 *                              clock, and a host that answers 429, 403 or a bot
 *                              challenge is dropped for the rest of the run. A
 *                              challenge is an answer, and the answer is no:
 *                              nothing here tries to pass one.
 *
 *   One bad host is not a      Every failure is caught per request. There is no
 *   bad run.                   path from a timeout, a 500, a redirect loop or an
 *                              unparseable body to a non-zero exit — the cache
 *                              is written with whatever was learned and the
 *                              mirror, which is the thing users actually see, is
 *                              never held hostage to a careers page being down.
 *
 * NO DEPENDENCIES, NOT TYPESCRIPT, for the same reason as the mirror: this runs
 * on a bare `actions/setup-node` with no install step. Everything that does not
 * touch the network is exported so tests can drive it over plain values —
 * apps/mcp/test/a-posting-is-read-before-it-is-believed.test.ts makes no network
 * call at all.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { classifyPostingText } from "./sponsorship-text.mjs";
import { scanForInjection } from "./injection-text.mjs";
import { extractPay } from "./pay-text.mjs";
import { extractEligibility } from "./eligibility-text.mjs";
import {
  READER_NAMES,
  isWorkdayHost,
  jobPostingDescription,
  keepsTheJob,
  postingReader,
  workdayCxsUrl,
} from "./posting-readers.mjs";
import { countOpen, feedHosts, isCollapsed, namesFeed, roleOf } from "./mirror-listings.mjs";

/**
 * Re-exported so the shape of this module does not change under its callers.
 *
 * Both used to be DEFINED here, back when Workday was the only ATS with a door
 * other than its HTML. It has company now — see ./posting-readers.mjs — and the
 * mapping moved there with the rest, but a test and a reader of this file both
 * reasonably expect to find them where they have always been.
 */
export { isWorkdayHost, postingReader, workdayCxsUrl };

/**
 * How many postings one scheduled run may take on.
 *
 * SIZED FOR HOW OFTEN THE JOB REALLY RUNS. The cron asks for every fifteen
 * minutes and GitHub starts it about four times a day (measured over the two
 * weeks to 22 December 2026: 2.9 to 4.1 runs a day). The old 60 was chosen for 96
 * runs a day; at four it is 240 postings a day against a board of 2,638 open
 * ones, and 2,039 of those were overdue. 400 a run is about 1,600 a day, which
 * clears that in a day or two and then leaves runs mostly idle: the board needs
 * roughly 190 re-reads a day plus whatever is new.
 */
export const SCAN_LIMIT = 400;

/**
 * The most `--limit` may ask for, however it is dispatched.
 *
 * NOT what holds the run inside its time limit; `SCAN_BUDGET_MS` does that,
 * whatever this says. It is here so a dispatch cannot ask for a number the wall
 * clock would always cut short.
 */
export const MAX_SCAN_LIMIT = 800;

/**
 * `--limit N`, clamped, or the scheduled default.
 *
 * Anything unreadable falls back to `SCAN_LIMIT` rather than erroring: this is
 * driven from a `workflow_dispatch` input, where an empty box arrives as an
 * empty string, and a run that refused to scan because somebody left a field
 * blank would be a worse outcome than one that scanned the usual number.
 */
export function readLimit(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return SCAN_LIMIT;
  return Math.min(Math.floor(n), MAX_SCAN_LIMIT);
}

/**
 * How long a verdict is trusted before the posting is read again.
 *
 * A job description is edited rarely and a closed posting stops mattering, so
 * re-reading everything on a loop would be hundreds of requests a day to learn
 * nothing. Fourteen days means a posting whose text changed is wrong for at most
 * a fortnight, against a board where the median listing is answered in days.
 */
export const RESCAN_AFTER_SECONDS = 14 * 24 * 60 * 60;

/**
 * How long before a posting we COULD NOT READ is tried again.
 *
 * Shorter than a real verdict's life, because "unread" is not an answer about
 * the posting — it is an answer about the fetch, and fetches recover. A 403 from
 * one tenant, a slow host, a page mid-deploy: three days later is a different
 * roll of the dice. Not shorter still, because a JavaScript shell with no CXS
 * endpoint will never become readable and would otherwise hold a slot forever.
 */
export const RETRY_UNREAD_AFTER_SECONDS = 3 * 24 * 60 * 60;

/**
 * How long before a posting behind a BOT CHALLENGE is asked for again.
 *
 * A challenge is a site saying it does not want automated readers, not a fault
 * that clears up, so it waits as long as a real verdict does. It is asked again
 * at all because tenants differ and change: on 22 December 2026 Workday
 * challenged four of the six tenants tried and answered the other two normally.
 */
export const RETRY_CHALLENGE_AFTER_SECONDS = 14 * 24 * 60 * 60;

/**
 * Below this many characters, a fetch did not read the posting.
 *
 * Measured: a Workday page fetched as HTML strips to ~1 character, and the
 * shortest REAL description in the 76-posting sample was several thousand.
 * 400 sits in an empty gulf between the two — nothing plausible is near it — and
 * the failure it prevents is the one that matters, since text this rule cannot
 * read classifies as `open`, which is indistinguishable from a posting that
 * genuinely has no barrier.
 */
export const MIN_READABLE_CHARS = 400;

/**
 * Bumped when the classifier or the extraction changes.
 *
 * A cached verdict records the revision that produced it; a run under a newer
 * revision treats every older entry as never-scanned and reads the board again.
 * Without this, a fixed rule would only ever apply to postings added after the
 * fix, and the board would hold two generations of answer with no way to tell
 * them apart.
 */
// 2: entities decode to a fixed point and invisible characters are stripped.
// The first live run's only citizenship bar carried a literal `&#xa;&#xa;` into
// its evidence; the verdict was right and the sentence was not, and the
// sentence is the half a student reads.
// 3: the same fetched text is now also read for text addressed to an AGENT
// rather than to a person (./injection-text.mjs). A bump rather than a new
// field left to fill in on its own: without it, every posting already scanned
// keeps its entry for up to fourteen days and carries no injection answer at
// all, so the board would ship the warning and show it on nothing. Under the
// bump the whole board is re-read at 60 postings a run — about nine runs, or
// two and a quarter hours — and the flag arrives everywhere at once.
// 4 (8 September 2026): the same fetched text is now also read for what the
// posting SAYS IT PAYS (./pay-text.mjs). A bump for the reason 3 was one, and
// the cost is higher this time because the board has grown: every entry already
// scanned would otherwise keep its verdict for up to fourteen days and carry no
// pay answer at all, so the pay floor would ship and filter on almost nothing —
// and a filter that hides a couple of rows out of 1,300 reads as a broken filter
// rather than an empty one. Under the bump the whole board is re-read: about
// 1,300 postings, which is 22 scheduled runs (~5h30m at 60 a run) or 4 manual
// dispatches at the `scan_limit` this revision also adds. The three fields
// arrive together, because they come out of one fetch.
// 5 (8 September 2026): ./pay-text.mjs read two of the 292 postings in that
// first live pass wrongly, and both errors are the kind this pipe exists to
// avoid — a stated maximum lost. "ranges from $1,000 weekly to 2,000 weekly"
// was cached as a flat $1,000 because the second end carries no currency mark,
// and "begin at $20/hour and increase for each undergraduate year completed"
// was cached as a MAXIMUM of $20, which is the one number that sentence rules
// out. Both are now read, and a floor with no ceiling gets no verdict at all.
// A bump rather than a re-read of the two rows: the cache keys a verdict to the
// revision that produced it, so every other posting whose text takes either
// shape holds the same wrong figure with no way to tell which, and a wrong LOW
// figure hides the row from the student who wanted it. Cost is the same 1,300
// postings as revision 4, at the same 60 a run.
// 6 (8 September 2026): the fetch itself changed. Until now every posting was
// asked for as HTML, which reads a server-rendered careers page and reads
// NOTHING from an ATS whose page is a JavaScript shell. Measured on the board
// that morning — 1,931 listings, 1,368 read, 561 unread — the unread set was
// systematically those ATSs: 54 of 54 Ashby postings, 19 Workday postings under
// the `myworkdaysite.com` domain the Workday mapping did not recognise at all,
// plus thin reads across Greenhouse, Lever, SmartRecruiters and iCIMS. The
// consequence is not a missing field, it is three blind ones: the sponsorship
// bar, the agent-directed-text flag and the stated rate are all read from text
// nobody had. `listings.injection_flagged` was 0 on every row on the board.
// ./posting-readers.mjs now maps a posting URL to the public endpoint that
// ATS's own front end reads — Ashby, Greenhouse, Lever, Workday (both domains),
// SmartRecruiters, and iCIMS through its own iframe URL — and falls back to
// today's HTML fetch for everything else and whenever a reader fails.
// A bump rather than letting the three-day unread retry find them, because the
// readers also change what a posting READ under revision 5 returned: an iCIMS
// row that scraped 500 characters of navigation chrome passed the readable
// floor and was classified on it. Those verdicts were read off the wrong text
// and there is no way to tell which from the cache. Cost is the same full
// re-read as revisions 4 and 5 — ~1,900 postings, 32 scheduled runs at 60 or 5
// dispatches at `scan_limit` 400.
// 7 (27 September 2026): ./sponsorship-text.mjs now reads the gates only a US
// citizen clears — a required security clearance, and an export-control
// requirement to be a "U.S. person", which revision 6 skipped whenever the line
// also named ITAR — and a refusal worded without a verb ("Immigration
// sponsorship not available for this role"). The stricter bar also wins across
// the whole posting now, not only within one line. Measured on that day's
// board: of 217 postings read with no bar, 10 carried one of these (seven Booz
// Allen internships reading "Ability to obtain a Secret clearance"). A bump
// because every one of those verdicts is cached as `open` with no way to tell
// which: ~2,200 open postings, 6 dispatches at `scan_limit` 400.
// 8 (28 September 2026): every read now also extracts WHO MAY APPLY
// (./eligibility-text.mjs: graduation window, degree programmes, class years,
// year in school, school rules), which no cached entry holds; the sponsorship
// rule reads ITAR/EAR access requirements and a clearance written as a field
// value; and four readers (Oracle Recruiting's REST resource, Greenhouse's
// embed behind an employer's own domain, Workable, BambooHR) reach postings
// that were `unread`. Measured that day over all 2,158 open postings: 299
// unread became 49, and 40 read-as-open postings carry a gate. A bump because
// no entry can say "eligibility read" without a re-read. The first full pass
// was run by hand the same day; see the PR that set this.
export const SCAN_REVISION = 8;

/** Named so a host can see who we are and tell us to stop. */
export const USER_AGENT =
  "AppwingSponsorshipScanner/1.0 (+https://appwing.us; reads public job postings for a visa-sponsorship filter)";

/** Per-request ceiling. A careers page that has not answered in 15s will not. */
export const REQUEST_TIMEOUT_MS = 15_000;

/** In flight at once. Low on purpose — this is not our infrastructure. */
export const CONCURRENCY = 4;

/**
 * Between two requests to the SAME host, which are also never in flight together.
 *
 * Per host rather than per worker, because the run got longer: some employers
 * have over a hundred postings here, and four workers pausing 250 ms each could
 * all land on one of them at once.
 */
export const REQUEST_DELAY_MS = 1_000;

/**
 * The whole run's wall clock.
 *
 * Checked before every fetch, so the most a run can overshoot is the request
 * already in flight and its fallback. The workflow gives the step eleven
 * minutes and the job fourteen. A step killed by its timeout loses everything it
 * learned, so the scan stops itself first and writes what it has.
 */
export const SCAN_BUDGET_MS = 9 * 60_000;

/** HTTP statuses that mean "stop asking this host". */
const BACKOFF_STATUSES = new Set([403, 429, 503]);

/** The `reason` recorded when a host answered with a bot challenge. */
const CHALLENGE = "challenge";

/** Did this answer mean "stop asking"? */
function isRefusal(res) {
  return res.reason === CHALLENGE || BACKOFF_STATUSES.has(res.status);
}

/* ────────────────────────────── HTML to lines ────────────────────────────── */

/** Tags whose start or end is a line break in the rendered page. */
const BLOCK_TAG =
  /<\s*\/?\s*(?:p|div|li|ul|ol|dl|dt|dd|tr|td|th|table|thead|tbody|section|article|aside|header|footer|main|nav|figure|figcaption|blockquote|pre|form|fieldset|h[1-6]|br|hr)\b[^>]*>/gi;

/** Tags whose CONTENT is not prose and must go with them. */
const NON_PROSE = /<(script|style|noscript|template|svg|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;

const ENTITIES = new Map([
  ["amp", "&"],
  ["lt", "<"],
  ["gt", ">"],
  ["quot", '"'],
  ["apos", "'"],
  ["nbsp", " "],
  ["ndash", "–"],
  ["mdash", "—"],
  ["hellip", "…"],
  ["rsquo", "’"],
  ["lsquo", "‘"],
  ["rdquo", "”"],
  ["ldquo", "“"],
  ["bull", "•"],
]);

/**
 * Zero-width and soft-hyphen characters. Invisible, and they arrive inside real
 * sentences: a live posting produced "security clearance\u200b U.S. citizenship
 * is required". They break nothing in the matching but they travel into the
 * EVIDENCE, which is a sentence a student reads and may paste elsewhere.
 */
const INVISIBLE = /[\u200b-\u200d\u2060\ufeff\u00ad]/g;

/**
 * Entities, decoded to a FIXED POINT rather than once.
 *
 * A single pass is wrong on doubly-encoded markup, which careers pages produce
 * whenever a description was escaped, stored, and escaped again. `&amp;#xa;`
 * matches on `&amp;` first, becomes `&#xa;`, and the global regex has already
 * moved past the character it just wrote — so the literal text `&#xa;` reached
 * the evidence of the first citizenship bar this scanner ever found:
 *
 *   "...only U.S. citizens are eligible for a security clearance&#xa;&#xa;"
 *
 * Bounded at three passes: this runs over text fetched from strangers, and
 * "repeat until it stops changing" over hostile input is how a decoder becomes
 * a denial of service. Three clears the doubly-encoded case that occurs in
 * practice and stops.
 *
 * Safe to iterate here because nothing downstream treats this as markup — the
 * text is matched by regex and rendered by React as a text node, never as HTML.
 */
function decodeEntities(text) {
  let out = text;
  for (let pass = 0; pass < 3; pass++) {
    const next = decodeEntitiesOnce(out);
    if (next === out) break;
    out = next;
  }
  return out;
}

function decodeEntitiesOnce(text) {
  return text.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, body) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X"
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : whole;
    }
    return ENTITIES.get(body.toLowerCase()) ?? whole;
  });
}

/**
 * HTML as text WITH ITS BLOCK BOUNDARIES INTACT.
 *
 * The line breaks are the point, not a nicety. `classifyPostingText` reads one
 * line at a time precisely so it cannot invent a sentence — and a bullet list
 * flattened to one string is exactly that invention: a rule that takes "not"
 * from one requirement and "sponsor" from the next produces a refusal the
 * posting never made, against a user who is then never shown the job. That was a
 * real false positive before this function kept the breaks.
 *
 * So closing and opening block tags become newlines BEFORE the remaining tags
 * are dropped. Doing it the other way round — strip tags, then try to guess
 * sentence boundaries — is the version that fails, because by then the evidence
 * of where the bullets were is gone.
 *
 * Entities are decoded LAST, after the tags are gone, so an `&lt;p&gt;` that a
 * posting quoted as text is never mistaken for a tag.
 */
export function htmlToText(html) {
  const source = String(html ?? "");
  if (!source) return "";
  const text = source
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(NON_PROSE, "\n")
    .replace(BLOCK_TAG, "\n")
    .replace(/<[^>]*>/g, "");
  return decodeEntities(text)
    .replace(INVISIBLE, "")
    .split("\n")
    // Horizontal whitespace only, per line — collapsing across the newline is
    // the same mistake as never having made it.
    .map((line) => line.replace(/[^\S\n]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
}

/* ─────────────────────── Text that is not a posting ─────────────────────── */

/**
 * Bumped when `isShellText` learns a new shape. Recorded on every read as
 * `pageCheck`, so `withdrawUncheckedPages` can find the reads that predate it.
 */
export const PAGE_CHECK = 1;

/** `"some key":`, the shape a page's embedded configuration is made of. */
const JSON_KEY = /"[^"\n]{1,80}"\s*:/g;

/** Unfilled page templates: UKG's knockout bindings and Taleo's `{0}` slots. */
const UNFILLED_TEMPLATE = /showAllLocations\(\)|\{\d\} minutes of inactivity/;

/** A filled-in template of either kind runs well past this. */
const TEMPLATE_MAX_CHARS = 2_000;

/** Words nearly every description uses somewhere. */
const DESCRIPTION_WORDS = /responsibilit|qualificat|requirement|you will|you['’]ll/i;

/** Title words that say nothing about WHICH job this is. */
const COMMON_TITLE_WORDS = new Set([
  "intern", "interns", "internship", "summer", "fall", "winter", "spring", "start",
  "with", "and", "the", "for", "masters", "phd",
]);

/** The share of a title's own words that the text uses, 1 when it has none. */
function titleShare(text, title) {
  const words = new Set(
    (String(title ?? "").toLowerCase().match(/[a-z]{3,}/g) ?? []).filter((w) => !COMMON_TITLE_WORDS.has(w)),
  );
  if (words.size === 0) return 1;
  // From the start of a word, so "engineer" is found in "engineering".
  const body = text.toLowerCase();
  const found = [...words].filter((w) => new RegExp(`(?<![a-z])${w}`).test(body));
  return found.length / words.size;
}

/**
 * Did this page answer with something other than the posting?
 *
 * WHY THE LENGTH FLOOR IS NOT ENOUGH. Eightfold's careers page strips to 126,000
 * to 486,000 characters of its own configuration. That clears any floor,
 * mentions no barrier, and was recorded as a posting that has none, on every
 * Eightfold row. One page was then fetched from every host the scan reads as
 * HTML (22 December 2026, 126 hosts) and three shapes turned up:
 *
 *   configuration      a JSON key every 32 to 54 characters. The other pages had
 *                      no JSON keys at all, so the line at one per 200 is wide.
 *   unfilled template  UKG and Taleo, 600 to 1,400 characters of bindings.
 *   some other page    a menu, a job list, an error page, or a block holding only
 *                      the equal-opportunity statement. At most half of the
 *                      title's words, and none a description uses. Every real
 *                      posting had more than half of its title, or some of it
 *                      together with a description's words.
 *
 * Saying "shell" about a real posting costs a retry. Missing one tells a student
 * that a posting nobody read has no barrier.
 */
export function isShellText(text, title) {
  const body = String(text ?? "");
  const keys = body.match(JSON_KEY)?.length ?? 0;
  if (keys >= 30 && keys * 200 > body.length) return true;
  if (body.length < TEMPLATE_MAX_CHARS && UNFILLED_TEMPLATE.test(body)) return true;
  const share = titleShare(body, title);
  return share <= 0.5 && !(share > 0 && DESCRIPTION_WORDS.test(body));
}

/**
 * Believable enough to record, not enough to overturn anything.
 *
 * A page that passes `isShellText` on one half of its evidence only. `mergeScan`
 * will not let one of these replace what an earlier read found with nothing.
 */
export function isWeakText(text, title) {
  const body = String(text ?? "");
  return titleShare(body, title) <= 0.5 || !DESCRIPTION_WORDS.test(body);
}

/* ─────────────────────────────── The cache ──────────────────────────────── */

/** The shape version of the cache file itself. */
export const CACHE_VERSION = 1;

/** An empty cache — what a first run, or an unreadable file, starts from. */
export function emptyCache() {
  return { version: CACHE_VERSION, entries: {} };
}

/**
 * A cache file's parsed contents, or an empty cache.
 *
 * A cache that cannot be read is not an error. It is one branch file among 96
 * commits a day, the worst case of losing it is that the board re-reads postings
 * it had already read, and failing the run instead would take the LISTINGS
 * mirror down with it — which is the one thing users would notice.
 */
export function parseCache(body) {
  try {
    const parsed = JSON.parse(String(body ?? ""));
    if (!parsed || typeof parsed !== "object") return emptyCache();
    if (parsed.version !== CACHE_VERSION) return emptyCache();
    if (!parsed.entries || typeof parsed.entries !== "object") return emptyCache();
    const count = (key) => (Number.isInteger(parsed[key]) && parsed[key] > 0 ? { [key]: parsed[key] } : {});
    return { version: CACHE_VERSION, ...count("open"), ...count("openNewGrad"), entries: { ...parsed.entries } };
  } catch {
    return emptyCache();
  }
}

/**
 * Which cached ids survive this run, and the open counts to compare the next with.
 *
 * Normally the ones still on the board. But a board that has lost most of its
 * open postings since the last scan is far likelier to be a broken file than a
 * broken summer, and dropping the cache against it cannot be undone: a closed
 * posting is never read again. So then everything is kept, and so is the old
 * count, until the board is back.
 *
 * OPEN postings, not all of them. Closed rows leave the board in bulk whenever it
 * is tidied, and that says nothing about its health.
 *
 * EACH ROLE TYPE IS COUNTED ALONE. Counted together, switching the new-grad feed
 * off would look like losing half the board. No new-grad rows at all is that
 * switch and not a collapse, because `buildMirror` never publishes an empty
 * new-grad half: what was read about them is dropped with them.
 */
export function idsToKeep(listings, cache) {
  const live = new Set(listings.map((l) => l?.id));
  const newGrad = listings.filter((l) => roleOf(l) === "new_grad");
  const open = countOpen(listings) - countOpen(newGrad);
  const openNewGrad = countOpen(newGrad);
  const lost = isCollapsed(cache?.open, open);
  const lostNewGrad = newGrad.length > 0 && isCollapsed(cache?.openNewGrad, openNewGrad);
  return {
    ids: lost || lostNewGrad ? new Set([...live, ...Object.keys(cache?.entries ?? {})]) : live,
    open: lost ? cache?.open : open,
    openNewGrad: lostNewGrad ? cache?.openNewGrad : openNewGrad,
    collapsed: lost || lostNewGrad,
  };
}

/** Did this read learn anything at all from the posting? */
function foundSomething(entry) {
  return (
    entry.status !== "open" ||
    Boolean(entry.pay) ||
    entry.injection === true ||
    Object.values(entry.eligibility ?? {}).some(Boolean)
  );
}

/**
 * The cache with the reads nobody can vouch for put back to unread.
 *
 * WHICH ONES: read off the HTML page, before `isShellText` existed, and finding
 * nothing. That is exactly what a shell leaves behind, and the cache keeps no
 * text to tell it from a real posting with nothing to report. An entry that did
 * find something was reading a posting, and one from an ATS endpoint was never at
 * risk; both stand.
 *
 * WHY NOT A `SCAN_REVISION` BUMP. A bump re-reads all 2,638 open postings and,
 * until each one's turn comes, goes on publishing the wrong answer. This withdraws
 * the claim at once and puts 251 open postings back in the queue, less than one
 * run. `checkedAt: 0` is what puts them there.
 */
export function withdrawUncheckedPages(cache) {
  const entries = {};
  for (const [id, entry] of Object.entries(cache?.entries ?? {})) {
    const suspect =
      entry &&
      entry.status !== "unread" &&
      typeof entry.readBy === "string" &&
      entry.readBy.startsWith("html") &&
      !(entry.pageCheck >= PAGE_CHECK) &&
      !foundSomething(entry);
    entries[id] = suspect
      ? {
          status: "unread",
          evidence: null,
          checkedAt: 0,
          revision: entry.revision,
          url: entry.url,
          reason: "unchecked-page",
        }
      : entry;
  }
  return { ...cache, version: CACHE_VERSION, entries };
}

/** Only a posting URL we could actually fetch. */
function fetchableUrl(value) {
  try {
    const url = new URL(String(value ?? ""));
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

/** How long a try that ended this way is left before the next. */
function retryDelay(reason) {
  return reason === CHALLENGE ? RETRY_CHALLENGE_AFTER_SECONDS : RETRY_UNREAD_AFTER_SECONDS;
}

/**
 * Is this cached entry still worth believing, for this listing, right now?
 *
 * Four ways it is not: the rule changed under it (`revision`), the posting moved
 * (`url`), a real verdict aged out, or an unread posting is due another try. The
 * URL check is the easy one to leave out and the one that would silently keep a
 * verdict read from a page that no longer exists.
 */
export function isFresh(entry, url, now) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.url !== url) return false;
  // Passed over behind a host that refused somebody else. Not a check, so
  // `checkedAt` never moved, but it waits the same time before taking a slot.
  const skippedAt = typeof entry.skippedAt === "number" ? entry.skippedAt : 0;
  if (skippedAt > 0 && now - skippedAt < retryDelay(entry.skipReason)) return true;
  const checkedAt = typeof entry.checkedAt === "number" ? entry.checkedAt : 0;
  if (checkedAt <= 0) return false;
  const age = now - checkedAt;
  // Whichever kind of entry the failed try was recorded on.
  const retryAfter = retryDelay(entry.attemptReason ?? entry.reason);
  if (entry.revision !== SCAN_REVISION) {
    // A verdict carried from an older revision is due — unless THIS revision
    // already tried it and failed, in which case it waits out the same retry
    // delay an unread posting does. Without this, a host that 403s would be
    // asked again on every run once the queue was short. See `mergeScan`.
    return entry.attemptedRevision === SCAN_REVISION && age < retryAfter;
  }
  return entry.status === "unread" ? age < retryAfter : age < RESCAN_AFTER_SECONDS;
}

/**
 * Which postings this run should read, in the order it should read them.
 *
 * OPEN POSTINGS ONLY. A closed one keeps whatever was read while it was open, but
 * nobody can apply to it, and 4,018 of the 6,057 postings due on 22 December 2026
 * were closed.
 *
 * NEVER-READ FIRST, THEN NEWEST FIRST. A posting nobody has read is worth more
 * than one whose answer is merely old, and within each group the one posted
 * today is the one students are opening today. The re-reads behind them do not
 * starve, because a run now holds several days of them.
 *
 * ROLE TYPES TAKE TURNS, one posting each, so neither can starve the other: with
 * a backlog on both sides each gets half the run, and what one does not need the
 * other uses. Turns rather than two halves back to back, because the wall clock
 * can stop a run before its end.
 *
 * Ties break on the longest wait and then on id, so two runs over the same inputs
 * choose the same postings, which is what makes this testable at all.
 */
export function selectToScan(listings, cache, now, limit = SCAN_LIMIT) {
  const entries = (cache && cache.entries) || {};
  const due = { internship: [], new_grad: [] };
  for (const listing of Array.isArray(listings) ? listings : []) {
    if (!listing || typeof listing.id !== "string" || !listing.id) continue;
    if (listing.active === false) continue;
    const url = fetchableUrl(listing.url);
    // A listing with no posting link has nothing to read. It is not unread; it
    // is unreadable, and recording an attempt against it would waste a slot
    // every run forever.
    if (!url) continue;
    const entry = entries[listing.id];
    const role = roleOf(listing);
    if (isFresh(entry, url, now) && !readAsAnotherRole(entry, role, now)) continue;
    // "Ever read" is anything with a verdict for this url — under any revision
    // — or an attempt under this one. A verdict carried over from an older
    // revision (see `mergeScan`) is due, but it is not worth more than a posting
    // nobody has read at all, and once it has been tried and failed its
    // `checkedAt` sends it to the back of the queue instead of the front of
    // every run: a host that 403s would otherwise spend each run's budget.
    const everRead =
      entry && entry.url === url && (entry.revision === SCAN_REVISION || entry.status !== "unread")
        ? Number(entry.checkedAt) || 0
        : 0;
    due[role].push({
      id: listing.id,
      url,
      title: typeof listing.title === "string" ? listing.title : "",
      priority: everRead === 0 ? 0 : 1,
      postedAt: Number(listing.postedAt) || 0,
      checkedAt: everRead,
    });
  }
  const order = (a, b) =>
    a.priority - b.priority ||
    b.postedAt - a.postedAt ||
    a.checkedAt - b.checkedAt ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const internships = due.internship.sort(order).map(({ id, url, title }) => ({ id, url, title }));
  const newGrad = due.new_grad.sort(order).map(({ id, url, title }) => ({ id, url, title, roleType: "new_grad" }));
  const turns = [];
  for (let i = 0; i < Math.max(internships.length, newGrad.length); i += 1) {
    turns.push(...internships.slice(i, i + 1), ...newGrad.slice(i, i + 1));
  }
  return turns.slice(0, Math.max(0, limit));
}

/**
 * Was this verdict read by the other role type's rules, and is it time to read it
 * again by the right ones? An id can move between the feeds. It waits as long as
 * a failed try does, so a host that refuses us is not asked on every run.
 */
function readAsAnotherRole(entry, role, now) {
  if (entry.status === "unread" || roleOf(entry) === role) return false;
  return now - (Number(entry.checkedAt) || 0) >= retryDelay(entry.attemptReason ?? entry.reason);
}

/**
 * The cache after a run, given what the run learned.
 *
 * TWO KINDS OF RESULT, and the difference is the reason this is a function
 * rather than an `Object.assign`:
 *
 *   read      The posting was fetched and classified. It replaces whatever was
 *             there.
 *   not read  The fetch failed, or the page was a shell. The previous VERDICT
 *             survives — only `checkedAt` moves. A host that 403s today must not
 *             erase a barrier we read from that posting last week; the barrier is
 *             still in the posting. What the failure updates is our record of
 *             when we last tried, which is what stops the same dead URL being
 *             picked first every run until the end of time.
 *
 * Ids no longer on the board are DROPPED. The cache is keyed by listing id, the
 * board turns over every season, and a cache that only grew would carry dead
 * seasons forever in a file the runner reads on every one of 96 daily runs.
 */
export function mergeScan(cache, results, liveIds) {
  const previous = (cache && cache.entries) || {};
  const keep = liveIds instanceof Set ? liveIds : new Set(liveIds ?? Object.keys(previous));
  const entries = {};
  for (const [id, entry] of Object.entries(previous)) {
    if (keep.has(id)) entries[id] = entry;
  }

  for (const result of Array.isArray(results) ? results : []) {
    if (!result || typeof result.id !== "string") continue;
    if (!keep.has(result.id)) continue;
    const previousEntry = entries[result.id];
    const verdict =
      previousEntry && previousEntry.url === result.url && previousEntry.status !== "unread"
        ? previousEntry
        : null;

    // NEVER ASKED, because its host had refused another posting. Nothing was
    // learned, so nothing about the last check moves; only the queue is told.
    if (result.skipped) {
      const base =
        previousEntry && previousEntry.url === result.url
          ? previousEntry
          : { status: "unread", evidence: null, checkedAt: 0, revision: SCAN_REVISION, url: result.url, reason: result.reason };
      entries[result.id] = { ...base, skippedAt: result.at, skipReason: result.reason };
      continue;
    }

    // A WEAK READ THAT FOUND LESS IS A FAILED RE-READ. A closed job's address
    // often answers with some other page of the employer's, and "no barrier" off
    // that page would erase the sentence a student needed.
    const overturns =
      result.read &&
      result.weak === true &&
      verdict !== null &&
      ((verdict.status !== "open" && result.status === "open") ||
        (foundSomething(verdict) && !foundSomething(result)));

    if (result.read && !overturns) {
      entries[result.id] = {
        status: result.status,
        evidence: result.evidence ?? null,
        // The flag and the text behind it, together or not at all — the same
        // pairing `status`/`evidence` keeps above and for the same reason. A
        // warning nobody can read the words behind is a claim nobody can check,
        // and this one asks a user to look at a posting with suspicion.
        //
        // WRITTEN ON EVERY READ, including the clean ones, and written as
        // `false` rather than omitted: a posting read today and found clean is
        // a different fact from one nobody has read, and `false` is what says
        // so on the entry the mirror is built from.
        injection: result.injection === true,
        injectionSnippets:
          result.injection === true && Array.isArray(result.injectionSnippets)
            ? result.injectionSnippets
            : [],
        // WRITTEN ON EVERY READ, `null` included, on the argument the flag above
        // makes: a posting read today that states no rate is a different fact
        // from one nobody has read, and `null` on the entry is what says so. The
        // MIRROR is where the absence discipline applies — `payFields` writes no
        // key at all for a null — but the cache is a record of what was read.
        pay: result.pay ?? null,
        // Written on every read, five nulls included: an object here is how the
        // mirror tells "read, and the posting states no rule" from an entry an
        // older revision wrote, which has no key at all.
        eligibility: result.eligibility ?? null,
        // WHICH READER PRODUCED THE TEXT. `null` on an entry written before this
        // field existed, and on the plain HTML path it is simply "html" — see
        // ./posting-readers.mjs. Kept on the CACHE and deliberately not carried
        // into the mirror: how we read a posting is our bookkeeping, not a fact
        // about the job, and `sponsorshipFields` in mirror-listings.mjs reads
        // named fields only, so adding it here changes no mirror byte.
        readBy: result.readBy ?? null,
        // Which rules read the pay and the eligibility. Absent for internships.
        ...(result.roleType === "new_grad" ? { roleType: "new_grad" } : {}),
        // This text passed `isShellText`. See `withdrawUncheckedPages`.
        pageCheck: PAGE_CHECK,
        scannedAt: result.at,
        checkedAt: result.at,
        revision: SCAN_REVISION,
        url: result.url,
      };
      continue;
    }

    // Not read. Keep a prior verdict for THIS url, whichever revision read it;
    // otherwise the posting is on record as unread and will be tried again.
    //
    // WHICHEVER REVISION, since revision 7. The rule used to carry a verdict
    // only when it came from the current revision, so the first failed re-read
    // after a bump ERASED it: the revision 7 re-read hit a wall of 403s from
    // Workday and Oracle hosts and 47 barriers read under revision 6 became
    // `unread` — the board stopped telling a student about bars that are still
    // in those postings. A verdict from an older rule is a worse answer than a
    // fresh one and a far better one than none. It keeps its OWN revision, so
    // it is still due for the new rule, and records `attemptedRevision` so
    // `isFresh` holds it back for the unread retry delay first.
    entries[result.id] = verdict
      ? {
          ...verdict,
          checkedAt: result.at,
          attemptedRevision: SCAN_REVISION,
          attemptReason: overturns ? "weak" : result.reason,
        }
      : {
          status: "unread",
          evidence: null,
          checkedAt: result.at,
          revision: SCAN_REVISION,
          url: result.url,
          reason: result.reason,
        };
  }

  // Sorted by id so an unchanged cache serialises to identical bytes and the
  // workflow's "did anything change?" stays a byte comparison — the same
  // determinism the listings mirror depends on, for the same reason.
  const sorted = {};
  for (const id of Object.keys(entries).sort()) sorted[id] = entries[id];
  return { version: CACHE_VERSION, entries: sorted };
}

/** The address leads to the feed's own page: not a posting to read. */
const NOT_AN_EMPLOYER = { ok: false, status: 0, reason: "not_an_employer" };

/**
 * The postings and the cache without anything that names the feed. An entry holds
 * its posting's address, so one that is the feed's is never asked for and nothing
 * about it is kept.
 */
export function withoutFeed(listings, cache, feed) {
  const entries = Object.entries(cache.entries).filter(([, entry]) => !namesFeed(entry, feed));
  return {
    listings: listings.filter((l) => !namesFeed(l, feed)),
    cache: { ...cache, entries: Object.fromEntries(entries) },
  };
}

/** The cache file's bytes. One line, sorted keys, no timestamp — see `mergeScan`. */
export function serializeCache(cache) {
  return `${JSON.stringify(cache)}\n`;
}

/* ─────────────────────────────── The network ─────────────────────────────── */

/** A fetch with a timeout and our name on it, or a reason it did not happen. */
async function get(url, accept) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "user-agent": USER_AGENT,
        accept,
        "accept-language": "en-US,en;q=0.9",
      },
    });
    // Cloudflare's own label for "prove you are a browser". We are not one, so
    // the request ends here. See `RETRY_CHALLENGE_AFTER_SECONDS`.
    if (res.headers.get("cf-mitigated") === "challenge") {
      return { ok: false, status: res.status, reason: CHALLENGE };
    }
    if (!res.ok) return { ok: false, status: res.status, reason: `http_${res.status}` };
    // `url` is where the redirects ended. See `keepsTheJob`.
    return { ok: true, status: res.status, body: await res.text(), url: res.url };
  } catch (error) {
    // AbortError, DNS failure, TLS failure, redirect loop — every one of them is
    // "we did not read it", and none of them is worth a stack trace in a log
    // that already has 96 runs a day in it.
    return { ok: false, status: 0, reason: error?.name === "AbortError" ? "timeout" : "network" };
  }
  finally {
    clearTimeout(timer);
  }
}

/**
 * How many shared reader bodies one run keeps in memory.
 *
 * Only Ashby's endpoint is shared — one request returns a whole company's board
 * — and the board carries 53 Ashby postings across 34 orgs, so 32 covers a run
 * at the scheduled limit and the cap is what stops a 400-posting dispatch from
 * holding four hundred job boards at once. Past the cap the reader simply
 * fetches again, which is the behaviour it had before the cache existed.
 */
export const MAX_SHARED_BODIES = 32;

/**
 * A reader endpoint that answers for many postings, fetched ONCE per run.
 *
 * The PROMISE is cached, not the body, and that is the point: four workers run
 * concurrently and Etched has eight postings on this board, so caching the
 * result would still let all eight requests leave before the first one landed.
 * Caching the in-flight promise makes the other seven wait on it.
 *
 * A failed fetch is cached too, deliberately. A board that answered 404 will
 * answer 404 for every other posting that names it, and asking seven more times
 * is somebody else's bandwidth spent on an answer we already have.
 */
function sharedGet(cache, reader, request) {
  const hit = cache.get(reader.url);
  if (hit) return hit;
  const pending = request(reader.url, reader.accept);
  if (cache.size < MAX_SHARED_BODIES) cache.set(reader.url, pending);
  return pending;
}

/** The host part of a URL, lowercased, or "" when it does not parse. */
function hostOf(value) {
  try {
    return new URL(String(value ?? "")).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * One posting's text, by whichever door that host actually opens.
 *
 * THE READER FIRST, WHEN THERE IS ONE. An ATS page is a JavaScript shell — the
 * description is not in the HTML at all — so for those hosts the HTML fetch is a
 * request spent on a page that cannot answer. ./posting-readers.mjs maps the
 * posting URL to the public endpoint that ATS's own front end reads, and the
 * text that comes back goes through the SAME stripper and the same three
 * classifiers as any other page. Nothing about the verdict changes; only which
 * bytes it is asked about.
 *
 * AND THE HTML PATH BEHIND IT, ALWAYS. A reader that answers non-200, returns
 * malformed JSON, or cannot find this posting in what it got falls THROUGH to
 * the ordinary fetch, and from there to `unread` if that is thin too. Measured
 * cases of each: Workday's fmr tenant answers 403 to CXS, Greenhouse answers 404
 * for a job that has closed, and Ashby answers 200 with the posting simply
 * absent from a board it has left. None of those is a reason to stop trying, and
 * none of them is a reason to record a verdict — the worst a broken reader can
 * cost is one extra request.
 *
 * WHOSE HOST GETS BACKED OFF, which is the one thing that is not symmetric. A
 * refusal from `api.ashbyhq.com` says nothing about `jobs.ashbyhq.com` and the
 * HTML fetch should still happen — but it does say to stop asking the API, and
 * the API is shared by every Ashby posting in the run, so the host is recorded
 * and skipped for the rest of it. A refusal from a Workday tenant's own CXS path
 * is that TENANT refusing us; the shell on the same host would have been refused
 * too, so it is reported up and the posting host is dropped. `sameHost` on the
 * reader is which of the two this is.
 */
export async function fetchPostingText(url, deps = {}) {
  const request = deps.get ?? get;
  const backedOff = deps.backedOff instanceof Set ? deps.backedOff : null;
  const shared = deps.readerCache instanceof Map ? deps.readerCache : null;

  const reader = postingReader(url);
  /** What the reader said, for the case where the page may not be asked. */
  let failed = null;
  if (reader && !backedOff?.has(hostOf(reader.url))) {
    const res =
      shared && reader.shared
        ? await sharedGet(shared, reader, request)
        : await request(reader.url, reader.accept);
    if (!res.ok) failed = res;
    if (res.ok && keepsTheJob(reader.url, res.url)) {
      try {
        const description = reader.extract(res.body);
        if (typeof description === "string" && description) {
          return { ok: true, text: htmlToText(description), via: reader.name };
        }
      } catch {
        // An endpoint that answered something other than what we expect. Fall
        // through; the HTML path is no worse than it was.
      }
    } else if (!res.ok && isRefusal(res)) {
      backedOff?.add(hostOf(reader.url));
      // The posting's OWN host refused us. The shell it serves would have been
      // refused as well, so report the status up and let the host be dropped.
      if (reader.sameHost) return { ok: false, reason: res.reason, status: res.status };
    }
  }

  if (backedOff?.has(hostOf(url))) {
    // The reader was asked and the page's host has already said no.
    return { ok: false, reason: failed?.reason ?? "host_refused", status: failed?.status ?? 0 };
  }
  const res = await request(url, "text/html,application/xhtml+xml");
  if (!res.ok) return { ok: false, reason: res.reason, status: res.status };
  // Sent somewhere that is not this job: the job list, the careers home, an error
  // page that answers 200. Whatever it says, it is not saying it about this one.
  if (!keepsTheJob(url, res.url)) return { ok: false, reason: "redirected", status: res.status };
  const text = htmlToText(res.body);
  const shell = isShellText(text, deps.title);
  if (shell || text.length < MIN_READABLE_CHARS) {
    // The page did not show the posting, but it may still carry it: the
    // schema.org block an employer publishes for search engines, in the document
    // already in hand. Every Eightfold page fetched had one.
    const description = htmlToText(jobPostingDescription(res.body));
    // Held to the same test as a page: some of these blocks hold nothing but the
    // equal-opportunity statement.
    if (description.length >= MIN_READABLE_CHARS && !isShellText(description, deps.title)) {
      return { ok: true, text: description, via: "json-ld", weak: isWeakText(description, deps.title) };
    }
  }
  if (shell) return { ok: false, reason: "shell", status: res.status };
  return {
    ok: true,
    text,
    via: reader ? `html-after-${reader.name}` : "html",
    weak: isWeakText(text, deps.title),
  };
}

/**
 * The host the FIRST request for this posting goes to, or null when every door it
 * has is refused.
 *
 * An endpoint and a page are often different hosts, and only the one about to be
 * used matters: `job-boards.greenhouse.io` refusing a page says nothing about the
 * API that would have answered for the posting.
 */
function firstDoor(url, backedOff) {
  const reader = postingReader(url);
  return [reader ? hostOf(reader.url) : "", hostOf(url)].find((h) => h && !backedOff.has(h)) ?? null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Read as many of the chosen postings as the budget allows.
 *
 * Returns results, never throws, and stops early rather than being killed. The
 * caller merges whatever came back — a run that read 11 of 60 postings is 11
 * postings better than the last one.
 */
export async function scanPostings(targets, deps = {}) {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const startedAt = deps.monotonic ? deps.monotonic() : Date.now();
  const elapsed = () => (deps.monotonic ? deps.monotonic() : Date.now()) - startedAt;
  const budget = deps.budgetMs ?? SCAN_BUDGET_MS;
  const feed = deps.feed ?? { aggregatorHosts: [] };
  const delayMs = deps.delayMs ?? REQUEST_DELAY_MS;
  const pause = deps.sleep ?? sleep;
  /**
   * Hosts that told us to go away. Dropped for the rest of THIS run only.
   *
   * SHARED WITH THE READERS, which is why it is declared before `fetchText`
   * rather than after. A reader's endpoint is often a DIFFERENT host from the
   * posting — `api.ashbyhq.com` serves every Ashby row in the run — and four
   * workers that each learn independently that it is refusing them will each ask
   * it another sixty times. One set, one lesson.
   */
  const backedOff = new Set();

  /**
   * Reader bodies that answer for more than one posting, this run only.
   *
   * Ashby's board endpoint returns a whole company's postings, and the board
   * carries eight from Etched and five from Northwood. Without this they are
   * thirteen requests for two documents. See `sharedGet`.
   */
  const readerCache = new Map();

  const fetchText =
    deps.fetchPostingText ??
    ((url, title) => fetchPostingText(url, { ...deps, get: spaced, backedOff, readerCache, title }));

  /** Why each refused host is in `backedOff`, for the rows skipped because of it. */
  const refusals = new Map();

  const results = [];
  const queue = [...targets];

  /** Hosts a worker has taken a posting for, with a promise for when it is done. */
  const claimed = new Map();
  /** Hosts with a request in flight right now, the same way. */
  const inFlight = new Map();
  /** When each host may be asked again. */
  const readyAt = new Map();

  /**
   * One request, once its host is free and rested.
   *
   * EVERY request goes through here, including the page asked for after an
   * endpoint on the same host failed, which is why the spacing is held at the
   * request and not at the posting.
   */
  async function spaced(url, accept) {
    const host = hostOf(url);
    for (;;) {
      const left = (readyAt.get(host) ?? 0) - elapsed();
      if (inFlight.has(host)) await inFlight.get(host);
      else if (left > 0) await pause(left);
      else break;
    }
    // Refused while this one waited its turn.
    if (backedOff.has(host)) return { ok: false, status: 0, reason: refusals.get(host) ?? "host_refused" };
    if (namesFeed(url, feed)) return NOT_AN_EMPLOYER;
    let release;
    inFlight.set(host, new Promise((resolve) => (release = resolve)));
    try {
      const answer = await (deps.get ?? get)(url, accept);
      return answer.url && namesFeed(answer.url, feed) ? NOT_AN_EMPLOYER : answer;
    } finally {
      readyAt.set(host, elapsed() + delayMs);
      inFlight.delete(host);
      release();
    }
  }

  /**
   * The next posting whose host is free, waiting for one if need be.
   *
   * The host is claimed HERE, in the same turn as the check. Claimed by the
   * caller after its `await`, four workers all see it free and all ask at once.
   */
  async function take() {
    for (;;) {
      if (queue.length === 0 || elapsed() > budget) return null;
      let wait = Infinity;
      for (let i = 0; i < queue.length; i++) {
        const door = firstDoor(queue[i].url, backedOff);
        // Refused at every door: it needs no turn, because nothing will be sent.
        if (door === null) return { target: queue.splice(i, 1)[0], door };
        if (claimed.has(door)) continue;
        const left = (readyAt.get(door) ?? 0) - elapsed();
        if (left <= 0) {
          let release;
          claimed.set(door, new Promise((resolve) => (release = resolve)));
          return { target: queue.splice(i, 1)[0], door, release };
        }
        wait = Math.min(wait, left);
      }
      if (wait === Infinity) await Promise.race(claimed.values());
      else await pause(wait);
    }
  }

  async function worker() {
    for (;;) {
      const next = await take();
      if (!next) return;
      const { target, door, release } = next;
      const host = hostOf(target.url);

      if (door === null) {
        // Reported, though nothing was sent. It used to be left out so the posting
        // "kept its place", and its place was the head of the queue: a host that
        // refuses everyone then filled every run with postings it had already
        // refused. See `skippedAt` in `mergeScan`.
        const reason = refusals.get(host) ?? "host_refused";
        results.push({ id: target.id, url: target.url, read: false, skipped: true, reason, at: now() });
        continue;
      }

      let outcome;
      try {
        outcome = await fetchText(target.url, target.title);
      } catch {
        outcome = { ok: false, reason: "error", status: 0 };
      }
      const at = now();
      // Evidence is quoted from here into the cache and the log, both public.
      let text = outcome.text ?? "";
      if (namesFeed(text, feed)) text = text.split("\n").filter((line) => !namesFeed(line, feed)).join("\n");

      if (!outcome.ok) {
        if (isRefusal(outcome)) {
          backedOff.add(host);
          if (outcome.reason === CHALLENGE) refusals.set(host, CHALLENGE);
        }
        results.push({ id: target.id, url: target.url, read: false, reason: outcome.reason, at });
      } else if (text.length < MIN_READABLE_CHARS) {
        // The JavaScript-shell case, and the reason `open` is not recorded here.
        results.push({ id: target.id, url: target.url, read: false, reason: "thin", at });
      } else {
        const { status, evidence } = classifyPostingText(text);
        // THE SAME TEXT, READ A SECOND WAY, and that is the whole reason this
        // lives in this loop rather than in a scanner of its own. The expensive
        // part of learning anything about a posting is the round trip to
        // somebody else's careers page — hundreds of them, rate limited, some
        // of which 403. A separate job asking the same question of the same
        // hosts would double that cost to answer a question we are already
        // holding the bytes for.
        const injection = scanForInjection(text);
        // THE SAME TEXT, READ A THIRD WAY, on the argument the comment above
        // makes and for a question upstream cannot answer at all: its feed
        // carries no pay field of any kind, so the posting is the only place a
        // rate exists. See ./pay-text.mjs.
        //
        // By the role type's own rules, for this and for who may apply: "new
        // grad salary" is somebody else's number on an internship and the
        // number on a new-grad role.
        const pay = extractPay(text, target.roleType);
        const eligibility = extractEligibility(text, target.roleType);
        results.push({
          id: target.id,
          url: target.url,
          read: true,
          status,
          evidence,
          // WHICH DOOR ANSWERED. Not a fact about the job — a fact about the
          // pipe, and the only way to tell a reader that stopped working from
          // an ATS that stopped appearing on the board. The Report step counts
          // by it; nothing user-facing reads it.
          readBy: outcome.via ?? null,
          injection: injection.injection,
          injectionSnippets: injection.snippets,
          pay,
          eligibility,
          ...(target.roleType ? { roleType: target.roleType } : {}),
          weak: outcome.weak === true,
          at,
        });
      }

      claimed.delete(door);
      release();
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(deps.concurrency ?? CONCURRENCY, Math.max(1, targets.length)) }, worker),
  );
  return results;
}

/* ─────────────────────────────────── CLI ─────────────────────────────────── */

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function readIfPresent(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/**
 * Listings to scan, read from the mirror the PREVIOUS run committed.
 *
 * Deliberately the previous mirror rather than a fresh upstream fetch: the whole
 * upstream file is already downloaded and parsed once per run by
 * mirror-listings.mjs, and doing it twice to learn the same id-and-url pairs
 * would double the heaviest thing this workflow does. The cost is that a posting
 * added in this run's mirror is first read by the next run, and on the
 * very first run of a fresh branch there is no mirror and nothing is scanned.
 * Both are one cycle, against a board where a posting stays open for weeks.
 */
function listingsFrom(body) {
  try {
    const parsed = JSON.parse(body);
    return Array.isArray(parsed?.listings) ? parsed.listings : [];
  } catch {
    return [];
  }
}

/**
 * How many postings each door answered for, this run.
 *
 * THE ONLY WAY A READER'S DEATH IS VISIBLE. Every reader falls back to the HTML
 * fetch and then to `unread`, which is the right behaviour and also a perfect
 * disguise: a vendor that changes its endpoint, or starts refusing this
 * User-Agent, produces no error, no non-zero exit and no red step — just a
 * `read` count that drifts down while `unread` drifts up, run after run. `readers=ashby-api:12 html:31` in the log is the line where
 * `ashby-api:0` becomes something a person can notice.
 *
 * Every known reader is listed even at zero, for the same reason: a name that
 * vanishes from the output is harder to see than a name showing 0. `html` and
 * the `html-after-*` fallbacks are appended as they occur —
 * `html-after-ashby-api` counts the postings that HAVE that reader and were
 * answered by the page instead, whether the reader failed or was skipped because
 * its API host had already refused us. Against `ashby-api` it is the pair of
 * numbers that says whether a reader is worth the request it spends.
 */
export function countReaders(results) {
  const counts = new Map(READER_NAMES.map((name) => [name, 0]));
  for (const result of Array.isArray(results) ? results : []) {
    const name = typeof result?.readBy === "string" && result.readBy ? result.readBy : "unknown";
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return counts;
}

/**
 * `ashby-api:12 greenhouse-api:3 html:31` — one token, no spaces inside it.
 *
 * Written to GITHUB_OUTPUT as well as the log, and a GITHUB_OUTPUT value must
 * survive being read back as one line, so the separator is a space and every
 * name here is already free of them.
 */
export function formatReaderCounts(counts) {
  return [...counts.entries()].map(([name, n]) => `${name}:${n}`).join(" ");
}

async function main() {
  const cachePath = arg("cache") ?? "sponsorship-scan.json";
  const listingsPath = arg("listings") ?? "listings.json";
  // `--limit N`, capped — see `MAX_SCAN_LIMIT`. The scheduled run passes none
  // and gets `SCAN_LIMIT`; the workflow's `scan_limit` dispatch input fills it.
  const limit = readLimit(arg("limit"));
  const dryRun = process.argv.includes("--dry-run");

  const before = readIfPresent(cachePath);
  const feed = feedHosts(process.env);
  const { listings, cache } = withoutFeed(
    listingsFrom(readIfPresent(listingsPath)),
    withdrawUncheckedPages(parseCache(before)),
    feed,
  );
  const now = Math.floor(Date.now() / 1000);

  const targets = selectToScan(listings, cache, now, limit);
  const newGradDue = targets.filter((t) => t.roleType === "new_grad").length;
  console.log(
    `listings=${listings.length} cached=${Object.keys(cache.entries).length} due=${targets.length} newGradDue=${newGradDue}`,
  );

  const results = targets.length > 0 ? await scanPostings(targets, { feed }) : [];
  const keep = idsToKeep(listings, cache);
  if (keep.collapsed) {
    console.log(`the board has ${countOpen(listings)} open postings and had ${cache.open ?? "none"}: no cached read is dropped`);
  }
  const merged = {
    ...mergeScan(cache, results, keep.ids),
    ...(keep.open ? { open: keep.open } : {}),
    ...(keep.openNewGrad ? { openNewGrad: keep.openNewGrad } : {}),
  };
  const next = serializeCache(merged);

  const read = results.filter((r) => r.read);
  const skipped = results.filter((r) => r.skipped);
  const challenged = new Set(results.filter((r) => r.reason === CHALLENGE).map((r) => hostOf(r.url)));
  const barred = read.filter((r) => r.status !== "open");
  const paid = read.filter((r) => r.pay);
  const changed = next !== before;
  console.log(
    `asked=${results.length - skipped.length} skipped=${skipped.length} read=${read.length} ` +
      `unread=${results.length - read.length} challengedHosts=${challenged.size} ` +
      `barriers=${barred.length} pay=${paid.length} entries=${Object.keys(merged.entries).length} changed=${changed}`,
  );
  console.log(`readers=${formatReaderCounts(countReaders(read))}`);
  for (const hit of barred) console.log(`  ${hit.status}: ${hit.id} — ${hit.evidence}`);

  if (changed && !dryRun) writeFileSync(cachePath, next);
  if (dryRun) console.log(`dry run — ${cachePath} not written`);

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(
      process.env.GITHUB_OUTPUT,
      `scanChanged=${changed ? "true" : "false"}\nscanned=${read.length}\n` +
        `barriers=${barred.length}\npay=${paid.length}\n` +
        `readers=${formatReaderCounts(countReaders(read))}\n`,
    );
  }
}

// Only when run as a program — importing this module for the pure functions
// above must not open a socket. Resolved file URLs rather than a basename match,
// for the reason mirror-listings.mjs gives.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // A scan that throws must not fail the run: the listings mirror is committed
  // in the same job and is the thing users actually see. The cache simply does
  // not move.
  try {
    await main();
  } catch (error) {
    console.error(`sponsorship scan failed, cache unchanged: ${error?.message ?? error}`);
  }
}
