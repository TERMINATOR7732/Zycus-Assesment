import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(currentDir, "..", "..");

/**
 * Reads and parses a JSON file relative to the project root.
 * Keeping configuration and mock data outside source code lets non-engineers
 * update categories, rules, and KB articles without changing application logic.
 */
export function loadJsonFile(relativePath) {
  const fullPath = path.join(PROJECT_ROOT, relativePath);
  const rawText = fs.readFileSync(fullPath, "utf8");
  return JSON.parse(rawText);
}

/**
 * Loads all configuration and static reference data needed by the assistant.
 */
export function loadAppData() {
  const categoriesConfig = loadJsonFile("config/categories.json");
  const rulesConfig = loadJsonFile("config/rules.json");
  const knowledgeBase = loadJsonFile("data/knowledge_base.json");
  const directory = loadJsonFile("data/directory.json");
  const initialTickets = loadJsonFile("data/initial_tickets.json");

  return {
    categories: categoriesConfig.categories,
    rules: rulesConfig,
    knowledgeBase,
    directory,
    initialTickets
  };
}
