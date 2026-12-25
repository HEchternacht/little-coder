// no-vision.ts — PolyStrata started without its vision encoder answers 400 to any request that holds an image.
// The image stays in the history, so every later message (and auto-resume's "continue") fails too.
// Before each request with images, ask the server; if vision is off, send a note in their place so the model
// stops trying. Only the request changes: the session keeps the images, and they are sent again once vision is on.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const NOTE =
  "[Image removed: the vision encoder is not enabled on the model server, so you cannot see images. " +
  "Do not take screenshots or open image files again; work from text instead (page text, DOM, file contents).]\n";

const isImage = (b: any) => b?.type === "image";
const hasImage = (m: any) => Array.isArray(m.content) && m.content.some(isImage);

async function visionOff(baseUrl: string): Promise<boolean> {
  try {
    const r = await fetch(new URL("/health", baseUrl), { signal: AbortSignal.timeout(2000) });
    return ((await r.json()) as any).images === false;
  } catch {
    return false; // unknown: send as is, the server decides
  }
}

export default function (pi: ExtensionAPI) {
  let warned = false;

  // pi passes a copy of the conversation here before each request.
  pi.on("context", async (event, ctx) => {
    const withImages = (event.messages as any[]).filter(hasImage);
    if (ctx.model?.provider !== "strata" || !withImages.length) return;
    if (!(await visionOff(ctx.model.baseUrl))) {
      warned = false;
      return;
    }
    for (const m of withImages) m.content = [{ type: "text", text: NOTE }, ...m.content.filter((b: any) => !isImage(b))];
    if (!warned) ctx.ui?.notify?.("Vision encoder is off on the server: images removed from the request.", "warning");
    warned = true;
    return { messages: event.messages };
  });
}
