import { NextResponse, after } from "next/server";
import { requireCapability } from "@/lib/session";
import { audit } from "@/lib/schema";
import { readJson } from "@/lib/api";
import { runGeneration } from "@/lib/ai/run";

export const runtime = "nodejs";
// Generation calls the model per story across several feeds, so give it room.
export const maxDuration = 300;

// Manual "generate now" for the AI desk. Gated on story.create (making stories). Pulls RSS
// candidates, dedupes, generates drafts, and lands them as editorial stories in the verification
// stage for the newsroom to review, rate, and publish. Cron can call this same path later.
export async function POST(request: Request) {
  const gate = await requireCapability("story.create");
  if ("response" in gate) return gate.response;
  const { account } = gate;

  if (!process.env.ANTHROPIC_API_KEY) {
    return NextResponse.json({ error: "Generation is not configured. ANTHROPIC_API_KEY is missing." }, { status: 503 });
  }

  const b = await readJson(request).catch(() => ({}));
  const max = Number(b.max) || 3;
  const only = typeof b.only === "string" && b.only ? b.only : undefined;

  // Generation calls the model per story and tops up thin stories with live
  // corroboration, so a run can take minutes. Awaiting the whole run here made the
  // browser wait on a multi-minute request, which the platform edge drops as a
  // failed fetch (the desk saw "load failed"). Instead we start the run in the
  // background and return at once; drafts land in the newsroom as they are written
  // and the desk polls the drafts list for them. Cron keeps its own synchronous path.
  after(async () => {
    try {
      const result = await runGeneration({ max, only });
      await audit(account.email, "ai.generate", "ai", "desk", {
        generated: result.generated, considered: result.considered,
        skipped: result.skipped, failed: result.failed, only: only || "all",
      });
    } catch (e: any) {
      await audit(account.email, "ai.generate.error", "ai", "desk", { error: String(e?.message || e), only: only || "all" }).catch(() => {});
    }
  });
  return NextResponse.json({ started: true, max });
}
