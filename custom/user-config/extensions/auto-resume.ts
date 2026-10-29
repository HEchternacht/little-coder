// auto-resume.ts — when a model turn ends in an error that pi's own retry did not recover
// (e.g. the Strata engine's "lending the prompt path its slots failed: prefill: relayout: the
// stream failed"), send a user message "continue" so the agent carries on instead of stopping.
//
// Not for a user abort (ESC). Bounded: at most MAX_RESUMES in a row, with a growing pause
// (the engine/GPU often needs a moment); a turn that finishes normally resets the count.
// Settings (env, optional): LC_AUTO_RESUME=0 turns it off; LC_AUTO_RESUME_MAX (default 5);
// LC_AUTO_RESUME_TEXT (default "continue").

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const MAX_RESUMES = Math.max(0, Number(process.env.LC_AUTO_RESUME_MAX ?? 5) || 0);
const TEXT = process.env.LC_AUTO_RESUME_TEXT || "continue";
const BASE_DELAY_MS = 3000;

export default function autoResume(pi: ExtensionAPI) {
  if (process.env.LC_AUTO_RESUME === "0") return;
  let resumes = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;

  // `agent_settled`: the run is over and no pi retry/compaction/queued message follows.
  pi.on("agent_settled", async (_event, ctx) => {
    const last = [...(ctx.sessionManager?.getBranch?.() ?? [])]
      .reverse()
      .map((e: any) => e?.message)
      .find((m: any) => m?.role === "assistant");
    if (!last) return;

    if (last.stopReason !== "error") {
      if (last.stopReason !== "aborted") resumes = 0; // a clean finish starts a fresh budget
      return;
    }
    if (resumes >= MAX_RESUMES) {
      ctx.ui?.notify?.(`auto-resume: gave up after ${resumes} tries (${last.errorMessage ?? "error"})`, "error");
      resumes = 0;
      return;
    }

    resumes++;
    const delay = BASE_DELAY_MS * resumes;
    ctx.ui?.notify?.(
      `auto-resume ${resumes}/${MAX_RESUMES} in ${delay / 1000}s: ${String(last.errorMessage ?? "error").slice(0, 160)}`,
      "warning",
    );
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      try {
        pi.sendUserMessage(TEXT);
      } catch {
        /* the session was closed meanwhile */
      }
    }, delay);
  });

  // The user typing something (or aborting) cancels a pending auto-resume.
  pi.on("input", async (event) => {
    if ((event as any).source === "extension") return; // our own "continue" (or another extension's message)
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    resumes = 0;
  });
}
