import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { getCodegeniePaths } from "../dist/config/paths.js";
import { localModelsFileSchema } from "../dist/provider/local-models.js";
import { syncModels } from "../dist/provider/models-sync.js";

const modelsPath = fileURLToPath(new URL("../bundled-models.json", import.meta.url));
const staging = mkdtempSync(fileURLToPath(new URL("../.models-bundle-", import.meta.url)));
const paths = getCodegeniePaths(staging);

try {
  const { perProvider } = await syncModels({ providers: ["openrouter"], paths });
  const report = perProvider.openrouter;
  if (report?.status !== "updated") {
    throw new Error(`Could not refresh the bundled OpenRouter catalog: ${report?.error ?? "no catalog returned"}`);
  }
  const catalog = localModelsFileSchema.parse(JSON.parse(readFileSync(paths.modelsPath, "utf8")));
  const section = catalog.providers.openrouter;
  if (!section) throw new Error("The synced OpenRouter catalog is missing");
  section.models = section.models.filter(({ id }) => !id.endsWith(":free"));
  writeFileSync(paths.modelsPath, `${JSON.stringify(catalog, null, 2)}\n`);
  renameSync(paths.modelsPath, modelsPath);
  console.log(`openrouter: bundled ${section.models.length} models, skipped ${report.skipped.length} rows and ${report.added.length - section.models.length} free variants`);
} finally {
  rmSync(staging, { recursive: true, force: true });
}
