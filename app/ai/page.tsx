"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import Shell from "@/components/Shell";
import { api, useMe } from "@/lib/client";
import { CATEGORIES } from "@/lib/newsroom";
import LensReelStudio from "@/components/LensReelStudio";
import { Sparkles, RefreshCw, ExternalLink, Youtube, BarChart3 } from "lucide-react";

export default function AiDeskPage() {
  const { can } = useMe();
  const router = useRouter();
  const [drafts, setDrafts] = useState<any[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [running, setRunning] = useState(false);
  const [max, setMax] = useState(3);
  // Which topic this run reaches for. "" means all enabled topics (balanced).
  const [only, setOnly] = useState("");
  const [result, setResult] = useState<any>(null);
  const [err, setErr] = useState("");

  // Create a story from a pasted YouTube video.
  const [ytUrl, setYtUrl] = useState("");
  const [ytCat, setYtCat] = useState<string>("world");
  const [ytBusy, setYtBusy] = useState(false);
  const [ytErr, setYtErr] = useState("");

  // Topics the desk reaches for, so the edition is balanced, not politics-only.
  const [topics, setTopics] = useState<{ category: string; enabled: boolean; weight: number }[]>([]);
  const [topicsBusy, setTopicsBusy] = useState(false);
  const [topicsMsg, setTopicsMsg] = useState("");
  const [topicsDirty, setTopicsDirty] = useState(false);

  // Outlet reliability — read-only learning signal from human ratings.
  const [rel, setRel] = useState<any>(null);
  const [relBusy, setRelBusy] = useState(false);
  const [relErr, setRelErr] = useState("");

  async function loadReliability() {
    setRelBusy(true); setRelErr("");
    try { setRel(await api<any>("/api/ai/reliability")); }
    catch (e: any) { setRelErr(e.message || "Could not load reliability."); }
    finally { setRelBusy(false); }
  }

  async function load() {
    const d = await api<{ drafts: any[] }>("/api/ai/drafts");
    setDrafts(d.drafts || []);
    setLoaded(true);
  }
  async function loadTopics() {
    // Always show a full set of toggles. If the saved prefs can't be read yet,
    // fall back to every category on at normal pull, so the control never vanishes.
    const fallback = CATEGORIES.map((c) => ({ category: c as string, enabled: true, weight: 1 }));
    try {
      const t = await api<{ topics: any[] }>("/api/ai/topics");
      setTopics(t.topics && t.topics.length ? t.topics : fallback);
    } catch { setTopics(fallback); }
  }
  useEffect(() => { load(); if (can("story.create")) loadTopics(); }, []);

  function patchTopic(cat: string, patch: Partial<{ enabled: boolean; weight: number }>) {
    setTopics((prev) => prev.map((t) => (t.category === cat ? { ...t, ...patch } : t)));
    setTopicsDirty(true); setTopicsMsg("");
  }
  async function saveTopics() {
    setTopicsBusy(true); setTopicsMsg("");
    try {
      const r = await api<{ topics: any[] }>("/api/ai/topics", { method: "POST", body: JSON.stringify({ topics }) });
      setTopics(r.topics || topics); setTopicsDirty(false); setTopicsMsg("Saved.");
    } catch (e: any) { setTopicsMsg(e.message || "Could not save."); }
    finally { setTopicsBusy(false); }
  }

  async function generate() {
    setRunning(true); setErr(""); setResult(null);
    try {
      const startCount = drafts.length;
      const startedAt = Date.now();
      const r = await api<any>("/api/ai/generate", { method: "POST", body: JSON.stringify({ max, only: only || undefined }) });
      if (r?.started) {
        // The run writes in the background now (a long synchronous request got
        // dropped by the edge). Watch the drafts list and bring new ones in as
        // they land, instead of waiting on one multi-minute request.
        setResult({ started: true, max: r.max || max });
        const target = r.max || max;
        const deadline = Date.now() + 4 * 60 * 1000;
        let prev = startCount, lastChange = Date.now();
        while (Date.now() < deadline) {
          await new Promise((res) => setTimeout(res, 5000));
          try {
            const d = await api<{ drafts: any[] }>("/api/ai/drafts");
            setDrafts(d.drafts || []); setLoaded(true);
            const n = d.drafts?.length || 0;
            if (n !== prev) { prev = n; lastChange = Date.now(); }
            if (n - startCount >= target) break;               // got everything asked for
            if (n > startCount && Date.now() - lastChange > 60000) break; // quiet after some landed → done
          } catch { /* keep watching */ }
        }
        // Nothing new landed in the watch window. The run writes in the background,
        // so any failure (or a run that finished with zero stories) never reached
        // the fetch above. Read the run's recorded outcome and show the actual
        // reason instead of leaving the desk with a silent "started" note.
        if (prev <= startCount) {
          try {
            const { run } = await api<{ run: any }>("/api/ai/generate");
            const fresh = run?.at && new Date(run.at).getTime() >= startedAt - 1000;
            if (fresh && run.status === "error") {
              setErr(`Generation failed: ${run.error || "unknown error"}.`);
            } else if (fresh) {
              const why = run.errors?.length ? ` First issue: ${run.errors[0]}` : "";
              setErr(`The run finished but produced no new stories (considered ${run.considered}, failed ${run.failed}, skipped ${run.skipped}).${why}`);
            } else {
              setErr("No new stories have landed yet. The run may still be writing in the background, or it stopped early. Check back shortly, and if it stays empty, run it again.");
            }
          } catch { /* leave the started note as-is */ }
        }
      } else {
        setResult(r);
        await load();
      }
    } catch (e: any) { setErr(e.message || "Generation failed."); }
    finally { setRunning(false); }
  }

  async function createFromYouTube() {
    const url = ytUrl.trim();
    if (!url) { setYtErr("Paste a YouTube link first."); return; }
    setYtBusy(true); setYtErr("");
    try {
      const r = await api<{ draft: { id: string; headline: string } }>("/api/ai/youtube", {
        method: "POST", body: JSON.stringify({ url, category: ytCat }),
      });
      setYtUrl("");
      router.push(`/stories/${r.draft.id}`); // open the new draft to review
    } catch (e: any) { setYtErr(e.message || "Could not create a story from that video."); }
    finally { setYtBusy(false); }
  }

  async function purgeAll() {
    const ok = window.prompt("This deletes ALL stories and takes every published article down from the app and website. It cannot be undone.\n\nType DELETE ALL to confirm.");
    if (ok !== "DELETE ALL") return;
    try {
      const r = await api<{ editorial: number; published: number }>("/api/stories/purge", { method: "POST" });
      alert(`Cleared ${r.editorial} editorial and ${r.published} published. The newsroom is fresh.`);
      await load();
    } catch (e: any) { setErr(e?.message || "Purge failed."); }
  }

  return (
    <Shell title="AI Desk" subtitle="Generate drafts from the wire. Each lands as a story to verify, rate, and publish."
      actions={can("story.create") ? (
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <label className="tiny muted">Topic</label>
          <select className="in" value={only} onChange={(e) => setOnly(e.target.value)} style={{ width: 140, textTransform: "capitalize" }} title="Reach for one topic, or all enabled topics">
            <option value="">All topics</option>
            {CATEGORIES.map((c) => <option key={c} value={c} style={{ textTransform: "capitalize" }}>{c}</option>)}
          </select>
          <label className="tiny muted">Count</label>
          <input className="in" type="number" min={1} max={8} value={max} onChange={(e) => setMax(Number(e.target.value))} style={{ width: 64 }} />
          <button className="btn primary" onClick={generate} disabled={running}>
            {running ? <><RefreshCw size={15} className="spin" /> Generating…</> : <><Sparkles size={15} /> Generate now</>}
          </button>
          {can("story.delete") && (
            <button className="btn ghost" style={{ color: "#e88" }} onClick={purgeAll} title="Delete all stories and start fresh">Clear all</button>
          )}
        </div>
      ) : undefined}>

      {can("story.create") && (
        <div className="card pad" style={{ marginBottom: 14 }}>
          <div className="mini" style={{ marginBottom: 8, display: "flex", alignItems: "center", gap: 7 }}>
            <Youtube size={14} style={{ color: "#b81616" }} /> FROM A YOUTUBE VIDEO
          </div>
          <div className="tiny muted" style={{ marginBottom: 10 }}>
            Paste a video link. The desk reads its title, description, and transcript, then writes and scores a draft grounded in what the video actually says. It lands below to verify, rate, and publish.
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <input
              className="in"
              placeholder="https://www.youtube.com/watch?v=…  or  https://youtu.be/…"
              value={ytUrl}
              onChange={(e) => setYtUrl(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && !ytBusy) createFromYouTube(); }}
              disabled={ytBusy}
              style={{ flex: "1 1 320px", minWidth: 0 }}
            />
            <select className="in" value={ytCat} onChange={(e) => setYtCat(e.target.value)} disabled={ytBusy} style={{ width: 150 }}>
              {CATEGORIES.map((c) => <option key={c} value={c}>{c}</option>)}
            </select>
            <button className="btn primary" onClick={createFromYouTube} disabled={ytBusy}>
              {ytBusy ? <><RefreshCw size={15} className="spin" /> Writing…</> : <><Youtube size={15} /> Create story</>}
            </button>
          </div>
          {ytBusy && <div className="tiny muted" style={{ marginTop: 10 }}>Reading the video and writing the brief. This can take up to a minute.</div>}
          {ytErr && <div className="tiny" style={{ marginTop: 10, color: "#ffb4b4" }}>{ytErr}</div>}
        </div>
      )}

      {can("story.create") && topics.length > 0 && (
        <div className="card pad" style={{ marginBottom: 14 }}>
          <div className="mini" style={{ marginBottom: 8, display: "flex", alignItems: "center", gap: 7 }}>
            <Sparkles size={14} /> TOPICS THE DESK REACHES FOR
          </div>
          <div className="tiny muted" style={{ marginBottom: 12 }}>
            Turn a topic off to skip it, or raise its pull so the desk reaches for it more. Each balanced run (Topic set to "All topics") spreads across the topics that are on, so the edition is not flooded with one beat. To pull a single beat on demand, pick it in the Topic menu by Generate now.
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(230px, 1fr))", gap: 10 }}>
            {topics.map((t) => (
              <div key={t.category} style={{ display: "flex", alignItems: "center", gap: 10, padding: "9px 12px", border: "1px solid rgba(128,128,128,0.25)", borderRadius: 8, opacity: t.enabled ? 1 : 0.5 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 8, flex: 1, cursor: "pointer", textTransform: "capitalize" }}>
                  <input type="checkbox" checked={t.enabled} onChange={(e) => patchTopic(t.category, { enabled: e.target.checked })} />
                  {t.category}
                </label>
                <select className="in" value={[1, 2, 3].includes(t.weight) ? t.weight : 1} disabled={!t.enabled} onChange={(e) => patchTopic(t.category, { weight: Number(e.target.value) })} style={{ width: 92 }}>
                  <option value={1}>Normal</option>
                  <option value={2}>More</option>
                  <option value={3}>Most</option>
                </select>
              </div>
            ))}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 12 }}>
            <button className="btn primary sm" onClick={saveTopics} disabled={topicsBusy || !topicsDirty}>{topicsBusy ? "Saving…" : "Save topics"}</button>
            {topicsMsg && <span className="tiny muted">{topicsMsg}</span>}
          </div>
        </div>
      )}

      {can("story.create") && (
        <div className="card pad" style={{ marginBottom: 14 }}>
          <div className="mini" style={{ marginBottom: 8, display: "flex", alignItems: "center", gap: 7, justifyContent: "space-between" }}>
            <span style={{ display: "flex", alignItems: "center", gap: 7 }}><BarChart3 size={14} /> OUTLET RELIABILITY</span>
            <button className="btn ghost sm" onClick={loadReliability} disabled={relBusy}>{relBusy ? "Checking…" : rel ? "Refresh" : "Check now"}</button>
          </div>
          <div className="tiny muted" style={{ marginBottom: rel || relErr ? 12 : 0 }}>
            How outlets actually perform, from human ratings and editor-resolved claims only (never the AI's own scores). Suggestions are advisory; baselines never change on their own.
          </div>
          {relErr && <div className="tiny" style={{ color: "#ffb4b4" }}>{relErr}</div>}
          {rel && (rel.outlets?.length ? (
            <div className="table-wrap"><table className="grid-t">
              <thead><tr><th>Outlet</th><th>Rated</th><th>Human verif.</th><th>False/disputed</th><th>Track baseline</th><th>Suggestion</th></tr></thead>
              <tbody>
                {rel.outlets.map((o: any) => (
                  <tr key={o.outlet}>
                    <td style={{ fontWeight: 600 }}>{o.outlet}</td>
                    <td className="mono tiny">{o.ratedStories}</td>
                    <td className="mono tiny">{o.meanHumanVerification != null ? `${o.meanHumanVerification}/2` : "—"}</td>
                    <td className="mono tiny">{o.badClaimRate != null ? `${Math.round(o.badClaimRate * 100)}%` : "—"}</td>
                    <td className="mono tiny">{o.baseline ? `${o.baseline.trackRecord}/2` : "—"}</td>
                    <td className="tiny">
                      {o.suggestion
                        ? <span className="chip" title={o.suggestion.reason} style={{ background: o.suggestion.direction === "up" ? "rgba(63,122,90,0.18)" : "rgba(192,57,43,0.18)" }}>track {o.suggestion.from}&rarr;{o.suggestion.to}</span>
                        : <span className="muted">&middot;</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table></div>
          ) : <div className="tiny muted" style={{ marginTop: 10 }}>No human-rated AI stories yet. Reliability builds as editors rate stories and resolve claims.</div>)}
        </div>
      )}

      {can("media.upload") && <LensReelStudio />}

      {running && <div className="card pad tiny muted" style={{ marginBottom: 14 }}>Pulling the wire and writing drafts in the background. This can take a minute or two; each story is a two-pass write and score, and new drafts appear below as they land.</div>}
      {err && <div className="card pad" style={{ marginBottom: 14, color: "#ffb4b4" }}>{err}</div>}
      {result && !result.started && (
        <div className="card pad" style={{ marginBottom: 14 }}>
          <div className="mini" style={{ marginBottom: 6 }}>LAST RUN</div>
          <div className="tiny">Considered {result.considered} · generated {result.generated} · skipped {result.skipped} · failed {result.failed}</div>
          {result.errors?.length > 0 && <div className="tiny muted" style={{ marginTop: 6 }}>{result.errors.slice(0, 4).join(" · ")}</div>}
        </div>
      )}
      {result?.started && !running && (
        <div className="card pad" style={{ marginBottom: 14 }}>
          <div className="mini" style={{ marginBottom: 6 }}>LAST RUN</div>
          <div className="tiny">Run started in the background. New drafts are shown below; the wire keeps writing for a short while even after this note.</div>
        </div>
      )}

      {!loaded ? <span className="mono muted tiny">Loading…</span> : drafts.length === 0 ? (
        <div className="card pad muted tiny">No AI drafts yet. Generate now to pull from the wire.</div>
      ) : (
        <div className="card">
          <div className="table-wrap"><table className="grid-t">
            <thead><tr><th>Headline</th><th>Source</th><th>Review</th><th>Score</th><th></th></tr></thead>
            <tbody>
              {drafts.map((d) => (
                <tr key={d.id} style={{ cursor: "pointer" }} onClick={() => router.push(`/stories/${d.id}`)}>
                  <td style={{ fontWeight: 600 }}>{d.final_headline || d.working_headline}</td>
                  <td className="tiny muted">{d.source_name}{d.source_url && <a href={d.source_url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} style={{ marginLeft: 6 }}><ExternalLink size={11} /></a>}</td>
                  <td><span className="chip">{String(d.review_state || "").replace(/_/g, " ")}</span></td>
                  <td className="mono tiny">{d.scores?.totals ? (Object.values(d.scores.totals) as number[]).reduce((a, b) => a + (Number(b) || 0), 0) : "—"}</td>
                  <td className="tiny muted">open →</td>
                </tr>
              ))}
            </tbody>
          </table></div>
        </div>
      )}
    </Shell>
  );
}
