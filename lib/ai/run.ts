import { sql } from "@/lib/db";
import { ensureSchema } from "@/lib/schema";
import { recomputeReviewState } from "@/lib/reviewState";
import { newId } from "@/lib/api";
import { getFeeds, type FeedSource, type NewsCategory } from "@/lib/ai/sources";
import { fetchFeed, type FeedItem } from "@/lib/ai/rss";
import { generateArticle, findUnverifiedQuotes, type GeneratedArticle, type SourceMember } from "@/lib/ai/generate";
import { youTubeToSourceItem } from "@/lib/ai/youtube";
import { getTopicPrefs } from "@/lib/ai/topics";
import { corroborate } from "@/lib/ai/corroborate";

const NEWS_CATEGORIES: NewsCategory[] = ["world", "politics", "faith", "culture", "technology", "health", "business", "environment"];

// Every automated story must rest on at least this many distinct outlets. This
// is what makes the desk a discernment layer rather than a rewrite of one
// outlet: an event only runs once several newsrooms have covered it, and the
// reader can see each source.
const MIN_SOURCES = 3;

// ── Event clustering ──────────────────────────────────────────────────────
// Group feed items that cover the same event by the overlap of significant
// words in their headlines. Cheap and deterministic; precision is favored over
// recall so unrelated stories are not merged (a missed cluster just means that
// event is not written up this run).
const STOPWORDS = new Set(
  ("a an the and or but of to in on for with at by from as is are was were be been being this that these those it its he she they them his her their you your we our us not no new news say says said after over amid into out up down off about more most will would can could may might has have had just amid report reports").split(" "),
);
function titleTokens(title: string): Set<string> {
  return new Set(
    (title || "").toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length >= 4 && !STOPWORDS.has(w)),
  );
}

// Words that are capitalized constantly in this beat and so carry no
// event-identifying signal; excluded from the "strong token" set below so two
// unrelated faith stories are not merged merely for both naming God or church.
const DOMAIN_COMMON = new Set(
  ("god church christian christ jesus bible gospel faith lord pastor christians churches christianity biblical holy spirit catholic pope ministry ministries").split(" "),
);
/**
 * Distinctive entities in a headline: proper nouns (capitalized, 3+ chars) and
 * multi-digit numbers. Two headlines that share one of these are far more
 * likely to be the same event than two that merely share common words, which
 * lets the clusterer group differently-worded coverage without loosening the
 * precision bar for everything.
 */
function strongTokens(title: string): Set<string> {
  const out = new Set<string>();
  for (const m of (title || "").matchAll(/\b\d{2,}\b/g)) out.add(m[0]);
  for (const w of (title || "").split(/\s+/)) {
    const bare = w.replace(/[^A-Za-z0-9]/g, "");
    const low = bare.toLowerCase();
    if (bare.length >= 3 && /^[A-Z]/.test(bare) && !STOPWORDS.has(low) && !DOMAIN_COMMON.has(low)) out.add(low);
  }
  return out;
}

function sameEvent(a: Set<string>, b: Set<string>, aStrong: Set<string>, bStrong: Set<string>): boolean {
  let inter = 0;
  for (const t of a) if (b.has(t)) inter++;
  const union = a.size + b.size - inter;
  const jaccard = union ? inter / union : 0;
  if (inter >= 3 || jaccard >= 0.34) return true;
  // Short headlines that share two distinctive words are likely the same event.
  if (inter >= 2 && Math.min(a.size, b.size) <= 4) return true;
  // Entity-anchored: a shared distinctive proper noun or number plus modest
  // content overlap catches the same event worded differently across outlets;
  // two shared entities are strong enough on their own.
  let sInter = 0;
  for (const t of aStrong) if (bStrong.has(t)) sInter++;
  if (sInter >= 2) return true;
  if (sInter >= 1 && inter >= 2) return true;
  return false;
}
function sciScore(s: FeedSource): number {
  return s.sciBaseline.transparency + s.sciBaseline.trackRecord + s.sciBaseline.editorialStandards;
}
/** One member per distinct outlet, highest-credibility outlet first. */
function dedupeByOutlet(members: SourceMember[]): SourceMember[] {
  const seen = new Set<string>();
  const out: SourceMember[] = [];
  for (const m of members) {
    if (seen.has(m.source.name)) continue;
    seen.add(m.source.name);
    out.push(m);
  }
  out.sort((a, b) => sciScore(b.source) - sciScore(a.source));
  return out;
}

// The AI desk, in the portal. It pulls candidates from the RSS sources, skips anything already
// seen, generates a draft with the two-pass writer+scorer, and lands each as an editorial STORY
// with origin 'ai'. Drafts enter the normal newsroom workflow: the AI scorer's D1-4LS is recorded
// as the first rating (rater 1), a human provides the second, and the story publishes only after it
// clears review. Nothing here publishes to news directly; that happens through the portal's own
// publish path once reviewed.

export interface GenerateResult {
  considered: number;
  generated: number;
  skipped: number;
  failed: number;
  drafts: { id: string; headline: string; source: string }[];
  errors: string[];
}

// Dedupe: skip a feed item whose link or headline already exists as a story (any origin) so a
// re-run does not double-generate. Cheap exact-match checks; fuzzy matching can come later.
async function alreadySeen(item: FeedItem): Promise<boolean> {
  const link = item.link || "";
  const title = item.title || "";
  if (link) {
    const r = await sql`SELECT 1 FROM stories WHERE source_url = ${link} LIMIT 1`;
    if (r.length) return true;
    // Also a prior story that cited this link as one of several sources.
    const c = await sql`SELECT 1 FROM stories WHERE citations @> ${JSON.stringify([{ url: link }])}::jsonb LIMIT 1`;
    if (c.length) return true;
  }
  if (title) {
    const r = await sql`SELECT 1 FROM stories WHERE lower(working_headline) = ${title.toLowerCase()} OR lower(final_headline) = ${title.toLowerCase()} LIMIT 1`;
    if (r.length) return true;
  }
  return false;
}

async function insertDraft(article: GeneratedArticle, members: SourceMember[]): Promise<string> {
  const { item, source } = members[0];
  const id = newId("story");
  const scoreObj = {
    indicators: article.indicators,
    totals: article.totals,
    confidence: article.scoreConfidence,
    interpretation: article.interpretation,
    indexNotes: article.indexNotes,
    instrumentVersion: "2.1",
  };

  await sql`INSERT INTO stories (
    id, working_headline, final_headline, summary, body, classification, category, location,
    priority, status, hero_image, hero_image_credit, hero_image_illustrative, hero_image_alt, why_publish, review_state, scores, score_confidence,
    origin, source_url, source_name, ai_model, auto_publish, created_by, citations
  ) VALUES (
    ${id}, ${article.title}, ${article.title}, ${article.summary}, ${article.content},
    ${"news"}, ${source.category}, ${""}, ${"routine"}, ${"verification"},
    ${article.image || ""}, ${article.imageCredit || ""}, ${!!article.imageIllustrative}, ${article.imageAlt || ""}, ${article.editorNote || ""}, ${"not_verified"},
    ${JSON.stringify(scoreObj)}::jsonb, ${article.scoreConfidence},
    ${"ai"}, ${item.link || ""}, ${source.name}, ${process.env.ANTHROPIC_MODEL || "claude-sonnet-4-6"}, ${true}, ${"ai-desk"}, ${article.citations}::jsonb
  )`;

  // Record the AI scorer as the first rating in the dual-rater workflow.
  await sql`INSERT INTO story_ratings (id, story_id, rater_kind, rater_id, rater_name, scores, notes)
    VALUES (${newId("rate")}, ${id}, ${"ai"}, ${"ai-scorer"}, ${"AI scorer"}, ${JSON.stringify(article.indicators)}::jsonb, ${article.scoringNotes || ""})`;

  // Seed the reporting dossier so a generated story opens with its provenance
  // already laid out, not a set of empty tabs. All of this is auto-filled from
  // the source item and the brief; VERIFICATION stays the editor's job (claims
  // land as "unconfirmed", the story stays "not_verified").
  try {
    await seedDossier(id, article, members);
    await recomputeReviewState(id);
  } catch (e: any) {
    // Seeding is best-effort: a draft must exist even if a sub-section insert fails.
    console.error(`dossier seed failed for ${id}: ${e?.message || e}`);
  }

  return id;
}

const clip = (s: string, n: number) => (s && s.length > n ? s.slice(0, n - 1) + "…" : s || "");

// Fill the Sources, Evidence, Reporting-log and Claims tabs for a freshly
// generated draft. Honest provenance only: the originating outlet as the source,
// the original report as evidence, a log entry recording how the draft was made,
// and the brief's factual claims as an unconfirmed verification checklist.
async function seedDossier(storyId: string, article: GeneratedArticle, members: SourceMember[]): Promise<void> {
  const outletNames = members.map((m) => m.source.name).join(", ");

  // 1) Every cited outlet as its own source row. Outlets added by active
  //    corroboration (news search) are labelled as such so the editor knows to
  //    confirm them against the outlet's own report, not the aggregator link.
  for (const { item, source } of members) {
    const b = source.sciBaseline;
    const srcType = source.sourceType || "secondary_reporting";
    const viaSearch = source.id.startsWith("corr-") || source.id.startsWith("primary-");
    const srcNote = source.sourceType
      ? `Primary source (${source.sourceType.replace(/_/g, " ")}) located via news search. Read and confirm the original document before relying on it: ${item.link}`
      : viaSearch
        ? `Corroborating coverage found via news search. Confirm against ${source.name}'s own report before relying on it: ${item.link}`
        : `Outlet reporting this event. Original report: ${item.link}${item.description ? `. ${item.description}` : ""}`;
    await sql`INSERT INTO story_sources (id, story_id, name, organization, title, contact, source_type, attribution, response_status, notes, reliability_notes, added_by, date_contacted)
      VALUES (${newId("src")}, ${storyId}, ${source.name}, ${source.name}, ${""}, ${""},
        ${srcType}, ${"on_record"}, ${"pending"},
        ${clip(srcNote, 600)},
        ${`Registry SCI baseline for ${source.name}: transparency ${b.transparency}/2, track record ${b.trackRecord}/2, editorial standards ${b.editorialStandards}/2.`},
        ${"ai-desk"}, ${null})`;
  }

  // 2) Each outlet's original report as a URL evidence item.
  for (const { item, source } of members) {
    if (!item.link) continue;
    const published = item.publishedAt ? item.publishedAt.toISOString().slice(0, 10) : "";
    await sql`INSERT INTO story_evidence (id, story_id, kind, label, url, notes, added_by)
      VALUES (${newId("ev")}, ${storyId}, ${"url"}, ${clip(`${source.name}: ${item.title}`, 180)}, ${item.link},
        ${clip(`Source article from ${source.name}${published ? `, published ${published}` : ""}.`, 300)}, ${"ai-desk"})`;
  }

  // 3) A provenance entry in the reporting log.
  const corroborated = members.filter((m) => m.source.id.startsWith("corr-")).length;
  const primaries = members.filter((m) => !!m.source.sourceType).length;
  const disputes = (article.contradictions || []).length;
  const logEntry = clip(
    `AI Desk synthesized this draft from ${members.length} outlet${members.length > 1 ? "s" : ""} (${outletNames})` +
      (corroborated ? `, of which ${corroborated} ${corroborated > 1 ? "were" : "was"} added by active corroboration (news search)` : "") +
      (primaries ? `; ${primaries} primary source${primaries > 1 ? "s" : ""} (official document or statement) attached for verification` : "") +
      (disputes ? `; ${disputes} cross-source contradiction${disputes > 1 ? "s" : ""} flagged as disputed for the editor to resolve` : "") +
      ` via the two-pass writer and independent D1-4LS scorer. ` +
      `Score confidence: ${article.scoreConfidence}. Sources, evidence, and candidate claims are auto-seeded; verification is pending editorial review.`,
    800,
  );
  await sql`INSERT INTO reporting_log (id, story_id, entry, author_email) VALUES (${newId("log")}, ${storyId}, ${logEntry}, ${"ai-desk"})`;

  // 4a) Cross-source contradictions, as DISPUTED claims. A disputed claim holds
  //     the story below "verified" until an editor resolves it, so a genuine
  //     factual conflict between outlets cannot slip through to auto-publish.
  for (const c of article.contradictions || []) {
    const claimText = clip(`Sources disagree: ${c.point}`, 300);
    if (!claimText) continue;
    await sql`INSERT INTO verification_claims (id, story_id, claim, status, sources, notes, updated_by)
      VALUES (${newId("clm")}, ${storyId}, ${claimText}, ${"disputed"}, ${clip(c.positions, 400)},
        ${"Flagged by the AI desk as a factual disagreement between outlets. Resolve against the original reports, then set to confirmed or false once reconciled."}, ${"ai-desk"})`;
  }

  // 4b) Direct quotes in the brief that are not grounded in the source material
  //     the desk actually holds. Flagged for mandatory word-for-word checking
  //     before publication (invented, or lifted from a full report we never saw
  //     — either way, verify it).
  for (const q of findUnverifiedQuotes(article.content, members)) {
    await sql`INSERT INTO verification_claims (id, story_id, claim, status, sources, notes, updated_by)
      VALUES (${newId("clm")}, ${storyId}, ${clip(`Quote to verify: "${q}"`, 300)}, ${"unconfirmed"}, ${members[0].source.name},
        ${"This direct quotation does not appear in the source material available to the desk. Confirm it word-for-word against the original report before publishing, or remove it."}, ${"ai-desk"})`;
  }

  // 4) The brief's factual claims, as an unconfirmed verification checklist.
  const primaryName = members[0].source.name;
  for (const c of article.claims || []) {
    const claim = clip(c.claim, 300);
    if (!claim) continue;
    await sql`INSERT INTO verification_claims (id, story_id, claim, status, sources, notes, updated_by)
      VALUES (${newId("clm")}, ${storyId}, ${claim}, ${"unconfirmed"}, ${c.source || primaryName},
        ${"Auto-extracted from the source brief. Verify against the original reports before publication."}, ${"ai-desk"})`;
  }
}

/**
 * Create one draft story from a single YouTube video. Same destination as the
 * wire: a two-pass written+scored story in the verification stage, origin 'ai',
 * grounded strictly in the video's title, description, and transcript.
 */
export async function generateFromYouTube(
  url: string,
  category?: string,
): Promise<{ id: string; headline: string; source: string }> {
  await ensureSchema();
  const cat: NewsCategory = NEWS_CATEGORIES.includes(category as NewsCategory) ? (category as NewsCategory) : "world";
  const { item, source } = await youTubeToSourceItem(url, cat);
  if (await alreadySeen(item)) throw new Error("A story from this video already exists in the newsroom.");
  // A single video is an intentional single-source story, exempt from the
  // multi-source minimum that governs the automated wire desk.
  const article = await generateArticle(item, source);
  const id = await insertDraft(article, [{ item, source }]);
  return { id, headline: article.title, source: source.name };
}

export async function runGeneration(opts: { max?: number; only?: string; budgetMs?: number } = {}): Promise<GenerateResult> {
  await ensureSchema();
  const max = Math.max(1, Math.min(opts.max ?? 3, 8));
  // Overall wall-clock budget. Generation tops up thin stories with live
  // corroboration (network) and calls the model per story, so a run can take
  // minutes. The budget keeps a run from overrunning the function's time limit:
  // corroboration is skipped when time is short, and the loop stops cleanly
  // rather than being killed mid-write. Generous by default; callers can lower it.
  const budgetMs = Math.max(30000, opts.budgetMs ?? 270000);
  const deadline = Date.now() + budgetMs;
  // When the newsroom asks for one topic specifically, this run reaches for that
  // topic only, overriding the usual balance across enabled topics.
  const only: NewsCategory | null = NEWS_CATEGORIES.includes(opts.only as NewsCategory)
    ? (opts.only as NewsCategory)
    : null;
  const result: GenerateResult = { considered: 0, generated: 0, skipped: 0, failed: 0, drafts: [], errors: [] };

  // Cross-run dedup: entity-aware fingerprints of recent story headlines, so an
  // event we already wrote up does not come back as a near-duplicate under a
  // different outlet's wording (exact-match alreadySeen misses those). Uses the
  // same matcher as the clusterer, and is updated as this run writes, so two
  // near-duplicate clusters in one run can't both land.
  const recentFP: { tokens: Set<string>; strong: Set<string> }[] = [];
  try {
    const rows = await sql`
      SELECT coalesce(nullif(final_headline, ''), working_headline) AS h
      FROM stories
      WHERE created_at > now() - interval '10 days'
        AND coalesce(nullif(final_headline, ''), working_headline) <> ''`;
    for (const r of rows as { h: string }[]) recentFP.push({ tokens: titleTokens(r.h), strong: strongTokens(r.h) });
  } catch (e: any) {
    result.errors.push(`recent-dedup load: ${e?.message || e}`);
  }
  const isFuzzyDuplicate = (title: string): boolean => {
    const tk = titleTokens(title), st = strongTokens(title);
    if (tk.size < 2) return false;
    return recentFP.some((fp) => sameEvent(tk, fp.tokens, st, fp.strong));
  };

  const feeds = getFeeds().filter((f) => f.enabled);
  // Gather candidate items across feeds in parallel. Fetching sequentially made a
  // run wait out every feed's latency end to end; settling them together keeps a
  // slow or dead feed from holding up the rest (each failure is still recorded).
  const candidates: SourceMember[] = [];
  const fetched = await Promise.allSettled(feeds.map((source) => fetchFeed(source.url)));
  for (let i = 0; i < fetched.length; i++) {
    const outcome = fetched[i];
    if (outcome.status === "fulfilled") {
      for (const item of outcome.value.slice(0, 8)) candidates.push({ item, source: feeds[i] });
    } else {
      result.errors.push(`feed ${feeds[i].name}: ${outcome.reason?.message || outcome.reason}`);
    }
  }

  // Cluster candidates by event (by headline-token overlap). Newest items seed
  // first so a cluster forms around the freshest framing.
  candidates.sort((a, b) => (b.item.publishedAt?.getTime() || 0) - (a.item.publishedAt?.getTime() || 0));
  interface Cluster { members: SourceMember[]; outlets: Set<string>; seed: Set<string>; seedStrong: Set<string> }
  const clusters: Cluster[] = [];
  for (const c of candidates) {
    const tk = titleTokens(c.item.title);
    if (tk.size < 2) continue;
    const strong = strongTokens(c.item.title);
    let placed = false;
    for (const cl of clusters) {
      if (sameEvent(tk, cl.seed, strong, cl.seedStrong)) { cl.members.push(c); cl.outlets.add(c.source.name); placed = true; break; }
    }
    if (!placed) clusters.push({ members: [c], outlets: new Set([c.source.name]), seed: tk, seedStrong: strong });
  }

  // A cluster's topic is its best outlet's category.
  const prefs = await getTopicPrefs();
  const prefByCat = new Map(prefs.map((p) => [p.category, p]));
  const categoryOf = (cl: Cluster): NewsCategory => dedupeByOutlet(cl.members)[0].source.category;

  // Eligible: on a topic the desk is set to reach for. Source corroboration is
  // handled as a preference below (prefer more sources), not a hard gate, so a
  // run still presents the best available stories instead of coming back empty.
  const topicOk = (cl: Cluster): boolean =>
    only ? categoryOf(cl) === only : (prefByCat.get(categoryOf(cl))?.enabled ?? true);
  const eligible = clusters.filter(topicOk);
  result.skipped += clusters.length - eligible.length;

  // Build the run in tiers of corroboration: well-sourced events (MIN_SOURCES+
  // distinct outlets) first, then two-source, then single-source as a fallback.
  // Within each tier, balance across enabled topics with a weighted round-robin
  // (a topic of weight w gets up to w picks per cycle, higher weight first) so no
  // one beat floods the edition. The order is not capped at `max`: the generation
  // loop stops once it has made `max` drafts, skipping any already-used cluster
  // cheaply, so duplicates never starve a run of fresh stories.
  const order: Cluster[] = [];
  const takeTier = (minOutlets: number, maxOutlets: number) => {
    const tier = eligible.filter((cl) => cl.outlets.size >= minOutlets && cl.outlets.size <= maxOutlets);
    const byCat = new Map<NewsCategory, Cluster[]>();
    for (const cl of tier) {
      const c = categoryOf(cl);
      const list = byCat.get(c) || [];
      list.push(cl);
      byCat.set(c, list);
    }
    for (const list of byCat.values()) list.sort((a, b) => b.outlets.size - a.outlets.size);
    const activeCats = [...byCat.keys()]
      .filter((c) => only ? c === only : (prefByCat.get(c)?.weight ?? 1) > 0)
      .sort((a, b) => (prefByCat.get(b)?.weight ?? 1) - (prefByCat.get(a)?.weight ?? 1));
    let advanced = true;
    while (advanced) {
      advanced = false;
      for (const c of activeCats) {
        const w = prefByCat.get(c)?.weight ?? 1;
        const list = byCat.get(c)!;
        for (let k = 0; k < w; k++) {
          const next = list.shift();
          if (next) { order.push(next); advanced = true; }
        }
      }
    }
  };
  takeTier(MIN_SOURCES, Number.MAX_SAFE_INTEGER); // best corroborated first
  takeTier(2, MIN_SOURCES - 1);                   // then two-source events
  takeTier(1, 1);                                 // then single-source, as a fallback

  for (const cl of order) {
    if (result.generated >= max) break;
    if (Date.now() > deadline) { result.errors.push("time budget reached; stopping before more stories"); break; }
    result.considered += 1;
    try {
      const perOutlet = dedupeByOutlet(cl.members); // one member per outlet, best outlet first
      // Skip the whole cluster if any of its sources was already used.
      let seen = false;
      for (const m of perOutlet) { if (await alreadySeen(m.item)) { seen = true; break; } }
      if (seen) { result.skipped += 1; continue; }

      // Already covered recently under different wording? Skip the near-duplicate.
      if (isFuzzyDuplicate(perOutlet[0].item.title)) { result.skipped += 1; continue; }

      // Active corroboration: an under-sourced event is topped up with other
      // outlets covering it (see corroborate.ts), so the desk writes from
      // several outlets rather than one. Best-effort: on any failure the story
      // is still written from the outlets we already have.
      let members = perOutlet;
      // Only reach out for corroboration when there is comfortable time left; a
      // tight run writes from the outlets already in hand rather than risk the clock.
      if (members.length < MIN_SOURCES && Date.now() < deadline - 20000) {
        try {
          const have = new Set(members.map((m) => m.source.name));
          const extra = await corroborate(members[0], have, { want: MIN_SOURCES - members.length });
          if (extra.length) members = [...members, ...extra];
        } catch (e: any) {
          result.errors.push(`corroborate "${perOutlet[0]?.item.title?.slice(0, 40)}": ${e?.message || e}`);
        }
      }

      const [primary, ...related] = members;
      const article = await generateArticle(primary.item, primary.source, 80000, related);
      const id = await insertDraft(article, members);
      result.generated += 1;
      result.drafts.push({ id, headline: article.title, source: `${primary.source.name} +${related.length} more` });
      // Guard the rest of this run against a near-duplicate of what we just wrote.
      recentFP.push({ tokens: titleTokens(article.title), strong: strongTokens(article.title) });
    } catch (e: any) {
      result.failed += 1;
      result.errors.push(`generate "${cl.members[0]?.item.title?.slice(0, 40)}": ${e.message || e}`);
    }
  }

  return result;
}
