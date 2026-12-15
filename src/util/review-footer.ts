import type { ReviewResult } from "../types.js";
import { scrubGitHubSecrets } from "../github/comment-sanitizer.js";
import { inlineCode } from "./markdown.js";

export type FooterProvenance = { version: string; commit?: string; runUrl?: string };

// Values in this public line must never be able to introduce markup or new lines.
function safe(value: string): string {
  return scrubGitHubSecrets(value).replace(/[\r\n\u0000-\u001f]+/gu, " ").replace(/\s+/gu, " ").replace(/[<>`\[\]\\]/gu, "").replace(/@/gu, "＠").trim();
}

export function reviewFooter(provenance: FooterProvenance, review: Pick<ReviewResult, "runStats" | "budgetSummary">): string {
  const build = `codegenie v${safe(provenance.version)}${provenance.commit !== undefined ? ` (${inlineCode(safe(provenance.commit).slice(0, 10))})` : ""}`;
  const parts = [`— ${build}`];
  const model = review.budgetSummary?.usage.modelCalls === 0 && !review.runStats?.usedModels?.length ? undefined : review.runStats?.model;
  if (model?.id) {
    const id = model.provider && !model.id.startsWith(`${model.provider}/`) ? `${model.provider}/${model.id}` : model.id;
    const used = new Set((review.runStats?.usedModels ?? []).map((item) => `${item.provider}/${item.id}`));
    used.delete(id);
    const name = safe(id);
    if (name) parts.push(`${name}${used.size ? ` +${used.size} more` : ""}`);
    if (model.reasoning) parts.push(safe(model.reasoning));
  }
  const usage = review.budgetSummary?.usage;
  if (usage !== undefined && usage.modelCalls > 0) {
    const cost = usage.displayCostUSD ?? usage.costUSD;
    if (cost === undefined || !Number.isFinite(cost) || cost < 0 || (usage.unknownCostCalls && usage.displayCostUSD === undefined)) parts.push("cost unknown");
    else parts.push(`${usage.displayCostUSD === undefined && usage.costSource === "billed" ? "" : "≈"}${cost > 0 && cost < 0.005 ? "<$0.01" : `$${cost.toFixed(2)}`}`);
  }
  if (provenance.runUrl) parts.push(`[View Workflow Job](${provenance.runUrl})`);
  return parts.join(" · ");
}
