import fs from "node:fs";
import path from "node:path";
import { listSpecFiles } from "./lib/playwright-groups.mjs";

const [dir] = process.argv.slice(2);
if (!dir) throw new Error("Usage: node scripts/check-playwright-groups.mjs <directory with one timings file per group>");
const ran = fs.readdirSync(dir).flatMap((name) =>
  Object.keys(JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"))));
const specFiles = listSpecFiles();
const missed = specFiles.filter((file) => !ran.includes(file));
const repeated = specFiles.filter((file) => ran.indexOf(file) !== ran.lastIndexOf(file));
if (missed.length) console.error(`Ran in no browser group: ${missed.join(", ")}`);
if (repeated.length) console.error(`Ran in more than one browser group: ${repeated.join(", ")}`);
if (missed.length || repeated.length) process.exit(1);
console.log(`All ${specFiles.length} spec files ran in exactly one browser group.`);
