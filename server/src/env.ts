import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Load the repo-root .env (if present) into process.env. Imported first by
 * index.ts so every other module sees these values when it reads its config.
 * Variables already set in the real environment win over the file.
 */
const envFile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../.env");
if (fs.existsSync(envFile)) {
  process.loadEnvFile(envFile);
}
