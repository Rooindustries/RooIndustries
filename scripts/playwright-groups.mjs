import fs from "node:fs";
import { REST_GROUPS, assignRestGroups, groupPattern, listSpecFiles } from "./lib/playwright-groups.mjs";

const [group, specListFile] = process.argv.slice(2);
if (!REST_GROUPS.includes(group)) throw new Error(`Unknown rest group "${group}"`);
const specFiles = listSpecFiles();
fs.writeFileSync(specListFile, `${specFiles.join("\n")}\n`);
const timings = JSON.parse(fs.readFileSync(".github/playwright-timings.json", "utf8"));
const assigned = assignRestGroups(specFiles, timings)[group];
if (!assigned.files.length) throw new Error(`Rest group ${group} has no spec files`);
console.error(`${group}: ${assigned.files.length} files, about ${Math.round(assigned.load)}s`);
process.stdout.write(`${groupPattern(assigned.files)}\n`);
