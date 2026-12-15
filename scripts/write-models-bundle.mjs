import { fileURLToPath } from "node:url";
import { getCodegeniePaths } from "../dist/config/paths.js";
import { syncModels } from "../dist/provider/models-sync.js";

const root = fileURLToPath(new URL("..", import.meta.url));
const modelsPath = fileURLToPath(new URL("../bundled-models.json", import.meta.url));
const paths = { ...getCodegeniePaths(root), modelsPath };
const { perProvider } = await syncModels({ paths });

for (const [provider, report] of Object.entries(perProvider)) {
  if (report.status === "failed") {
    throw new Error(`Could not refresh the bundled ${provider} catalog: ${report.error}`);
  }
  console.log(`${provider}: bundled ${report.added.length} models, skipped ${report.skipped.length} rows`);
}
