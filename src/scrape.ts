import { parse as parseHtml } from "node-html-parser";
import { findCoach, loadCoaches, parseTeam } from "./coaches.ts";

export type Fixture = {
  id: string;
  source: "gotsport" | "ecnl" | "mlsnext" | "futsal";
  league: "NAL" | "NECSL" | "NEAL" | "N1" | "ECNL" | "PRE" | "MLS" | "CUP" | "FUTSAL";  // CUP = tournaments/showcases
  leagueLabel: string;
  event: string;
  division: string;
  date: string;          // YYYY-MM-DD (US/Eastern)
  time: string;          // "3:00 PM" or "" when TBD
  sortKey: string;       // date + time for sorting
  home: string;
  away: string;
  homeScore: number | null;
  awayScore: number | null;
  status: string;        // Scheduled | Played | Postponed | Cancelled | TBD
  venue: string;
  surfTeam: string;
  opponent: string;
  isHome: boolean;
  result: "W" | "D" | "L" | "";
  gender: string;
  age: number | null;
  tier: string;
  region: string;
  coach: string;
  url: string;
  src?: string;          // scrape task name (used to keep stale data when a source fails)
};

export type Snapshot = {
  updatedAt: string;
  fixtures: Fixture[];
  sources: { name: string; ok: boolean; count: number; error?: string; note?: string; ms: number }[];
  gotsportCapturedAt?: string;
  futsalCapturedAt?: string;
  coaches: { source: string; asOf: string; count: number };
};

const CLUB_RE = /New England Surf|NE Surf/i;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36";

// ---------- configuration (override with env vars without redeploying code) ----------
type GsEvent = { id: number; league: Fixture["league"]; label: string };
const DEFAULT_GOTSPORT: GsEvent[] = [
  { id: 55967, league: "NAL", label: "National Academy League 2026-27" },
  { id: 55964, league: "NECSL", label: "NECSL Fall 2026" },
  { id: 56083, league: "NEAL", label: "Northeast Academy League 2026-27" },
  { id: 54245, league: "N1", label: "N1 Northeast District 1" },
  // Tournaments / showcases (league "CUP"); add new ones here as the club enters them
  // Pre-season / early-season 2026 (finished; kept so season results include them)
  { id: 56005, league: "CUP", label: "Bayside FC Pre-Season Summer Classic 2026" },
  { id: 48855, league: "CUP", label: "Surf Labor Day Classic 2026" },
  { id: 55668, league: "CUP", label: "Seacoast United Labor Day Tournament 2026" },
  // Columbus Day weekend 2026 (finished)
  { id: 49757, league: "CUP", label: "CT Rush Fall Classic 2026" },
  { id: 55670, league: "CUP", label: "Seacoast United Ocean Cup – Cape Cod 2026" },
  { id: 54446, league: "CUP", label: "NE Force Columbus Day Trident Cup 2026" },
  { id: 52029, league: "CUP", label: "NCFC visitRaleigh Girls Junior Showcase 2026" },
  { id: 55446, league: "CUP", label: "IFA Pre-Thanksgiving Invitational 2026" },
  { id: 57421, league: "CUP", label: "NEFC Thanksgiving Showcase 2026" },
  // December 2026
  { id: 56065, league: "CUP", label: "FC Stars College Showcase 2026" },
];
const GOTSPORT_CLUB_ID = 7671;
// TGS / AthleteOne schedule feeds (theecnl.com). Each entry = one flight.
// URL shape: /api/Script/get-conference-schedules/<orgId>/<seasonId>/<eventId>/<flightId>/0
type TgsFeed = { name: string; org: number; season: number; event: number; flight: number; age: string; league: "ECNL" | "PRE"; leagueLabel: string; eventName: string; divisionDefault: string; url: string };
const ECNL_RL = { org: 13, season: 82, event: 4310, league: "ECNL" as const, leagueLabel: "ECNL RL Girls Northeast – Teal", eventName: "ECNL RL Girls Northeast 2026-27", url: "https://theecnl.com/sports/2023/8/8/ECNLRLG_0808235356.aspx" };
const PRE_ECNL = { org: 21, season: 86, event: 4379, league: "PRE" as const, leagueLabel: "Pre-ECNL Girls Northeast – North", eventName: "Pre-ECNL Girls Northeast 2026-27", url: "https://theecnl.com/sports/2023/8/8/Pre-ECNLG_0808230711.aspx" };
const TGS_FEEDS: TgsFeed[] = [
  ...Object.entries({ GU13: 41761, GU14: 41762, GU15: 41763, GU16: 41764, GU17: 41765, "GU18/19": 41766 })
    .map(([age, flight]) => ({ ...ECNL_RL, name: `ECNL RL ${age} Teal`, age, flight, divisionDefault: `${age} - Teal` })),
  ...Object.entries({ GU11: 42032, GU12: 42033 })
    .map(([age, flight]) => ({ ...PRE_ECNL, name: `Pre-ECNL ${age} North`, age, flight, divisionDefault: `${age} - North` })),
];
const MLS_TEAMS = ["u13", "u14", "u15", "u16", "u17", "u19"].map(a => `new-england-surf-sc-${a}`);

function gotsportEvents(): GsEvent[] {
  const extra = Netlify.env.get("GOTSPORT_EVENTS"); // e.g. "57001:NECSL:NECSL Spring 2027,57002:NAL:..."
  const list = [...DEFAULT_GOTSPORT];
  if (extra) for (const part of extra.split(",")) {
    const [id, league, ...label] = part.split(":");
    if (+id) list.push({ id: +id, league: (league as Fixture["league"]) || "NECSL", label: label.join(":") || `GotSport ${id}` });
  }
  return list;
}

// ---------- helpers ----------
const MONTHS: Record<string, string> = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
function toIsoDate(s: string): string {
  const m = s.match(/([A-Za-z]{3})[a-z]*\.?\s+(\d{1,2}),?\s+(\d{4})/);
  if (!m) return "";
  return `${m[3]}-${MONTHS[m[1].toLowerCase()] || "01"}-${m[2].padStart(2, "0")}`;
}
function normTime(s: string): string {
  const m = s.match(/(\d{1,2}):(\d{2})\s*([AP]M)/i);
  return m ? `${+m[1]}:${m[2]} ${m[3].toUpperCase()}` : "";
}
function time24(t: string): string {
  const m = t.match(/(\d{1,2}):(\d{2}) ([AP]M)/);
  if (!m) return "99:99";
  let h = +m[1] % 12; if (m[3] === "PM") h += 12;
  return `${String(h).padStart(2, "0")}:${m[2]}`;
}
function clean(s: string) { return s.replace(/\s+/g, " ").trim(); }
// Tournament schedules suffix team names with the state ("Team (MA)", sometimes "(MA) (MA)"); drop it so teams group with their league entries
const stripState = (s: string) => s.replace(/(\s*\((?:MA|NH|CT|RI|ME|VT|NY|NJ|PA)\))+$/i, "").trim();

function finish(f: Omit<Fixture, "sortKey" | "surfTeam" | "opponent" | "isHome" | "result" | "gender" | "age" | "tier" | "region" | "coach">, coachRows: Awaited<ReturnType<typeof loadCoaches>>["rows"]): Fixture | null {
  const homeIsSurf = CLUB_RE.test(f.home), awayIsSurf = CLUB_RE.test(f.away);
  if (!homeIsSurf && !awayIsSurf) return null;
  const isHome = homeIsSurf; // Surf vs Surf: treat home side as "our" team
  const surfTeam = isHome ? f.home : f.away;
  const opponent = isHome ? f.away : f.home;
  let result: Fixture["result"] = "";
  if (f.homeScore != null && f.awayScore != null) {
    const us = isHome ? f.homeScore : f.awayScore, them = isHome ? f.awayScore : f.homeScore;
    result = us > them ? "W" : us < them ? "L" : "D";
  }
  const key = parseTeam(surfTeam, f.league, f.division);
  const coach = findCoach(key, coachRows);
  return { ...f, sortKey: `${f.date} ${time24(f.time)}`, surfTeam, opponent, isHome, result, gender: key.gender, age: key.age, tier: key.tier, region: key.region, coach };
}

async function get(url: string, headers: Record<string, string> = {}) {
  const res = await fetch(url, { headers: { "user-agent": UA, accept: "text/html,application/json;q=0.9,*/*;q=0.8", "accept-language": "en-US,en;q=0.9", ...headers }, signal: AbortSignal.timeout(20000), redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  if (res.url && res.url !== url) console.warn(`[get] redirected ${url} -> ${res.url}`);
  return res.text();
}

// ---------- GotSport ----------
// GotSport serves a CAPTCHA page to datacenter IPs, so the live fetch usually fails from CI.
// Fallback: rows captured from a real browser session and committed to data/gotsport-raw.json
// (shape: { fetchedAt, events: { [eventId]: string[][] } }, each row = the 7 schedule columns).
import gotsportRaw from "../data/gotsport-raw.json" with { type: "json" };
export const GOTSPORT_CAPTURED_AT: string = (gotsportRaw as any).fetchedAt || "";
// Futsal (HTG Sports) is also browser-captured: data/futsal-raw.json
// (shape: { fetchedAt, eventId, eventName, divisions: { [divisionId]: { name, head, rows: string[][] } } },
// each row = Game # | Date | Time | Home Team | Visiting Team | Field, as rendered on events.htgsports.net).
import futsalRaw from "../data/futsal-raw.json" with { type: "json" };
export const FUTSAL_CAPTURED_AT: string = (futsalRaw as any).fetchedAt || "";

function gotsportRowsToFixtures(ev: GsEvent, rows: string[][], coachRows: any, baseUrl: string): Fixture[] {
  const out: Fixture[] = [];
  for (const r of rows) {
    if (r.length < 7) continue;
    // Surf-hosted events add a "Host" column before Division (8 cells); the division is then the last cell
    const [matchNo, timeCell, homeRaw, resTxt, awayRaw, venue] = r.map(clean);
    const division = clean(r[r.length >= 8 ? 7 : 6] || "");
    const home = stripState(homeRaw), away = stripState(awayRaw);
    const date = toIsoDate(timeCell);
    const time = normTime(timeCell);
    let status = "Scheduled";
    if (/postponed/i.test(timeCell)) status = "Postponed";
    else if (/cancel/i.test(timeCell)) status = "Cancelled";
    else if (!time) status = "TBD";
    let hs: number | null = null, as: number | null = null;
    const sm = resTxt.match(/(\d+)\s*-\s*(\d+)/);
    if (sm) { hs = +sm[1]; as = +sm[2]; if (status === "Scheduled") status = "Played"; }
    const f = finish({
      id: `gs-${ev.id}-${matchNo}`, source: "gotsport", league: ev.league, leagueLabel: ev.label, event: ev.label, division,
      date, time, home, away, homeScore: hs, awayScore: as, status, venue, url: baseUrl,
    }, coachRows);
    if (f) out.push(f);
  }
  return out;
}

async function scrapeGotsport(ev: GsEvent, coachRows: any) {
  const url = `https://system.gotsport.com/org_event/events/${ev.id}/schedules?club=${GOTSPORT_CLUB_ID}`;
  let live: string[][] = [];
  let liveErr = "";
  try {
    const html = await get(url);
    const root = parseHtml(html);
    // raw HTML has no <tbody>; match any table row with the 7 schedule columns
    live = root.querySelectorAll("table tr").filter(tr => tr.querySelectorAll("td").length >= 7)
      .map(tr => tr.querySelectorAll("td").map(td => clean(td.text)));
    if (!live.length) liveErr = /verify_captchas|Please verify/i.test(html) ? "GotSport CAPTCHA" : "no schedule rows";
  } catch (e) { liveErr = (e as Error).message; }
  if (live.length) return gotsportRowsToFixtures(ev, live, coachRows, url);

  const captured: string[][] = ((gotsportRaw as any).events || {})[String(ev.id)] || [];
  if (!captured.length) throw new Error(`${liveErr}; no captured rows for event ${ev.id}`);
  console.warn(`[gotsport ${ev.id}] live fetch failed (${liveErr}); using ${captured.length} rows captured ${GOTSPORT_CAPTURED_AT}`);
  const fx = gotsportRowsToFixtures(ev, captured, coachRows, url);
  (fx as any).__note = `captured ${GOTSPORT_CAPTURED_AT.slice(0, 10)}`;
  return fx;
}

// ---------- ECNL RL (TGS / AthleteOne) ----------
async function scrapeTgs(feed: TgsFeed, coachRows: any) {
  const url = `https://api.athleteone.com/api/Script/get-conference-schedules/${feed.org}/${feed.season}/${feed.event}/${feed.flight}/0`;
  const html = await get(url, { referer: "https://theecnl.com/", origin: "https://theecnl.com" });
  const root = parseHtml(html);
  const out: Fixture[] = [];
  for (const tr of root.querySelectorAll("tr")) {
    const tds = tr.querySelectorAll("td");
    if (tds.length < 4) continue;
    const matchNo = clean(tds[0].text);
    const info = tds[1].querySelectorAll("div").map(d => clean(d.text));
    const date = toIsoDate(info[0] || ""), time = normTime(info[1] || ""), division = info[2] || feed.divisionDefault;
    const teams = tds[2].querySelectorAll(".individual-team-item").map(s => clean(s.text));
    const venue = clean(tds[2].querySelector(".game-complex-item")?.text || "");
    const scores = tds[3].querySelectorAll("div").map(d => clean(d.text)).filter(t => /^\d+$/.test(t));
    const hs = scores.length >= 2 ? +scores[0] : null, as = scores.length >= 2 ? +scores[1] : null;
    const status = hs != null ? "Played" : time ? "Scheduled" : "TBD";
    const f = finish({
      id: `${feed.league === "PRE" ? "pre" : "ecnl"}-${matchNo}`, source: "ecnl", league: feed.league, leagueLabel: feed.leagueLabel, event: feed.eventName, division,
      date, time, home: teams[0] || "", away: teams[1] || "", homeScore: hs, awayScore: as, status, venue,
      url: feed.url,
    }, coachRows);
    if (f) out.push(f);
  }
  return out;
}

// ---------- MLS NEXT (mlsnexttracker.com) ----------
async function scrapeMls(slug: string, coachRows: any) {
  const url = `https://mlsnexttracker.com/api/standings?team=${slug}&division=academy`;
  const j = JSON.parse(await get(url, { referer: `https://mlsnexttracker.com/academy/${slug}` }));
  const tz = "America/New_York";
  const out: Fixture[] = [];
  const age = (j.team?.ageGroup || slug.split("-").pop() || "").toUpperCase();
  for (const g of j.schedule || []) {
    const d = new Date(g.startTime);
    const dateStr = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
    const timeStr = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(d);
    const hs = g.homeScore ?? null, as = g.awayScore ?? null;
    const f = finish({
      id: `mls-${g.id}`, source: "mlsnext", league: "MLS", leagueLabel: "MLS NEXT Academy", event: "MLS NEXT Academy Division 2026-27", division: `${age} ${j.team?.conference || ""}`.trim(),
      date: dateStr, time: timeStr, home: `${g.home} ${age}`, away: `${g.away} ${age}`, homeScore: hs, awayScore: as,
      status: g.completed ? "Played" : "Scheduled", venue: g.location || "",
      url: `https://mlsnexttracker.com/academy/${slug}`,
    }, coachRows);
    if (f) { f.home = g.home; f.away = g.away; f.surfTeam = `New England Surf SC ${age} (MLS NEXT)`; f.opponent = f.isHome ? g.away : g.home; out.push(f); }
  }
  return out;
}

// ---------- MLS NEXT Fest (mlsnexttracker.com/fest) ----------
// Separate feed from the league schedule: /api/fest?age=U15 returns every bracket for that age
// (group-play brackets carry matches under groups[].matches, knockout brackets under matches).
// Times are shown venue-local (Arizona, MST) with the zone named in the venue so nobody reads them as Eastern.
const FEST_AGES = ["U13", "U14", "U15", "U16", "U17", "U19"];
const FEST_TEAM_SLUG = "new-england-surf-sc";
export function festToFixtures(j: any, age: string, coachRows: any): Fixture[] {
  const tz = "America/Phoenix";
  const title = j.event?.title || "MLS NEXT Fest";
  const out: Fixture[] = [];
  for (const b of j.brackets || []) {
    const matches = [...(b.matches || []), ...((b.groups || []).flatMap((g: any) => g.matches || []))];
    for (const m of matches) {
      if (!CLUB_RE.test(`${m.home} ${m.away}`)) continue;
      const d = new Date(m.startTime);
      const dateStr = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
      const timeStr = new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit" }).format(d);
      const hs = m.homeScore ?? null, as = m.awayScore ?? null;
      const stage = m.bracket || m.roundName || m.stage || b.name;
      const f = finish({
        id: `fest-${m.id}`, source: "mlsnext", league: "MLS", leagueLabel: title, event: title,
        division: `${age} ${b.name} ${stage}`,
        date: dateStr, time: timeStr, home: `${m.home} ${age}`, away: `${m.away} ${age}`, homeScore: hs, awayScore: as,
        status: hs != null && as != null ? "Played" : "Scheduled", venue: m.field ? `${m.field} (${timeStr} MST)` : "",
        url: `https://mlsnexttracker.com/fest/${age.toLowerCase()}/${b.nick}/${FEST_TEAM_SLUG}`,
      }, coachRows);
      if (f) { f.home = m.home; f.away = m.away; f.surfTeam = `New England Surf SC ${age} (MLS NEXT)`; f.opponent = f.isHome ? m.away : m.home; out.push(f); }
    }
  }
  return out;
}
async function scrapeFest(age: string, coachRows: any) {
  const url = `https://mlsnexttracker.com/api/fest?age=${age}`;
  const j = JSON.parse(await get(url, { referer: "https://mlsnexttracker.com/fest" }));
  return festToFixtures(j, age, coachRows);
}

// ---------- Futsal (HTG Sports, Massachusetts Youth Futsal) ----------
// The schedule API behind events.htgsports.net needs the site's own frontend token, so instead the rendered
// division tables are captured from a real browser (one table per division) and committed to data/futsal-raw.json.
const FUTSAL_EVENT_ID = 14639;
const FUTSAL_LABEL = "MA Youth Futsal 2026-27";
function usDate(s: string): string {
  const m = s.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  return m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : "";
}
// "NE Surf GU14 Sky [Bradley]" -> coach surname "Bradley" (full name from the directory when unique). The bracketed
// name stays in the team name because it is what tells the two "NE Surf GU13" squads apart.
function splitFutsalTeam(name: string, coachRows: any[]): { team: string; coach: string } {
  const m = name.match(/^(.*?)\s*\[([^\]]+)\]\s*$/);
  if (!m) return { team: clean(name), coach: "" };
  const last = m[2].trim().toLowerCase();
  const full = [...new Set(coachRows.map((r: any) => String(r.coach || "")).filter(c => c.trim().split(/\s+/).pop()!.toLowerCase() === last))];
  return { team: clean(m[1]), coach: full.length === 1 ? full[0] : m[2].trim() };
}
export function futsalRowsToFixtures(raw: any, coachRows: any): Fixture[] {
  const out: Fixture[] = [];
  const divisions: Record<string, { name: string; head?: string[]; rows: string[][] }> = raw?.divisions || {};
  const label = raw?.eventName || FUTSAL_LABEL;
  for (const [divId, div] of Object.entries(divisions)) {
    const head = (div.head || []).map(h => h.toLowerCase());
    const scoreCol = head.findIndex(h => /score|result/.test(h));
    const url = `https://events.htgsports.net/?eventid=${raw?.eventId || FUTSAL_EVENT_ID}#/scheduleleague/${divId}`;
    for (const r of div.rows || []) {
      if (r.length < 6) continue;
      const [gameNo, dateCell, timeCell, homeCell, awayCell, field] = r;
      if (!CLUB_RE.test(`${homeCell} ${awayCell}`)) continue;
      const home = splitFutsalTeam(homeCell, coachRows), away = splitFutsalTeam(awayCell, coachRows);
      // Scores: a dedicated column when the site adds one, otherwise any trailing cell shaped like "3 - 1"
      let hs: number | null = null, as: number | null = null;
      const scoreText = scoreCol >= 0 ? r[scoreCol] : r.slice(6).find(c => /^\d+\s*-\s*\d+$/.test(c)) || "";
      const sm = scoreText.match(/(\d+)\s*-\s*(\d+)/);
      if (sm) { hs = +sm[1]; as = +sm[2]; }
      const date = usDate(dateCell), time = normTime(timeCell);
      let status = hs != null ? "Played" : time ? "Scheduled" : "TBD";
      if (/postponed/i.test(timeCell + dateCell)) status = "Postponed";
      else if (/cancel/i.test(timeCell + dateCell)) status = "Cancelled";
      const f = finish({
        id: `futsal-${gameNo}`, source: "futsal", league: "FUTSAL", leagueLabel: label, event: label, division: div.name,
        date, time, home: clean(homeCell), away: clean(awayCell), homeScore: hs, awayScore: as, status, venue: field || "", url,
      }, coachRows);
      if (!f) continue;
      const mine = f.isHome ? home : away;
      if (mine.coach) f.coach = mine.coach;
      f.region = ""; // futsal rosters are not organised by the outdoor State/Metro regions
      out.push(f);
    }
  }
  return out;
}
async function scrapeFutsal(coachRows: any) {
  const fx = futsalRowsToFixtures(futsalRaw, coachRows);
  if (!fx.length) throw new Error("no captured futsal rows");
  (fx as any).__note = `captured ${FUTSAL_CAPTURED_AT.slice(0, 10)}`;
  return fx;
}

// ---------- orchestrator ----------
export async function buildSnapshot(previous?: Snapshot | null): Promise<Snapshot> {
  const coaches = await loadCoaches();
  const tasks: { name: string; run: () => Promise<Fixture[]> }[] = [
    ...gotsportEvents().map(ev => ({ name: `GotSport ${ev.label}`, run: () => scrapeGotsport(ev, coaches.rows) })),
    ...TGS_FEEDS.map(feed => ({ name: feed.name, run: () => scrapeTgs(feed, coaches.rows) })),
    ...MLS_TEAMS.map(slug => ({ name: `MLS NEXT ${slug.split("-").pop()!.toUpperCase()}`, run: () => scrapeMls(slug, coaches.rows) })),
    ...FEST_AGES.map(age => ({ name: `MLS NEXT Fest ${age}`, run: () => scrapeFest(age, coaches.rows) })),
    { name: `Futsal ${FUTSAL_LABEL}`, run: () => scrapeFutsal(coaches.rows) },
  ];
  const results = await Promise.all(tasks.map(async t => {
    const t0 = Date.now();
    try { const fx = await t.run(); fx.forEach(f => (f.src = t.name)); return { name: t.name, ok: true, count: fx.length, ms: Date.now() - t0, fixtures: fx, note: (fx as any).__note as string | undefined }; }
    catch (e) {
      // keep the last good data for this source so one bad fetch never blanks the page
      const stale = (previous?.fixtures || []).filter(f => f.src === t.name);
      return { name: t.name, ok: false, count: stale.length, error: `${(e as Error).message}${stale.length ? " (showing last good data)" : ""}`, ms: Date.now() - t0, fixtures: stale };
    }
  }));
  const seen = new Set<string>();
  const fixtures = results.flatMap(r => r.fixtures).filter(f => (seen.has(f.id) ? false : (seen.add(f.id), true)))
    .sort((a, b) => a.sortKey.localeCompare(b.sortKey));
  return {
    updatedAt: new Date().toISOString(),
    fixtures,
    sources: results.map(({ fixtures: _f, ...r }) => r),
    gotsportCapturedAt: GOTSPORT_CAPTURED_AT,
    futsalCapturedAt: FUTSAL_CAPTURED_AT,
    coaches: { source: coaches.source, asOf: coaches.asOf, count: coaches.rows.length },
  };
}
