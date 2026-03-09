import fs from "fs";
import path from "path";
import { spawnSync } from "child_process";

const args = process.argv.slice(2);
const pdfArg = args[0];
let name = args[1];
let roleTitle = args[2];
let roleDescription = args[3];
let jobKeywordsCsv = args[4];
let category = args[5];

if (!pdfArg) {
  console.log("Usage: node scripts/set-pdf-meta.mjs <pdfPath> <name> <roleTitle> <roleDescription> <jobKeywordsCsv>");
  process.exit(0);
}

if (!name || !roleTitle || !roleDescription || !jobKeywordsCsv || !category) {
  const htmlPath = path.resolve(process.cwd(), "resume", "optimized.html");
  if (fs.existsSync(htmlPath)) {
    const html = fs.readFileSync(htmlPath, "utf8");
    const getMeta = (metaName) => {
      const pattern = new RegExp(`<meta\\s+name=["']${metaName}["']\\s+content=["']([^"']*)["']\\s*/?>`, "i");
      const match = html.match(pattern);
      return match ? match[1].trim() : "";
    };
    const normalizeValue = (value) => value.replace(/\s+/g, " ").trim();
    name = name || normalizeValue(getMeta("DC.creator"));
    roleTitle = roleTitle || normalizeValue(getMeta("DC.title"));
    roleDescription = roleDescription || normalizeValue(getMeta("CP.description"));
    jobKeywordsCsv = jobKeywordsCsv || normalizeValue(getMeta("CP.keyword"));
    category = category || normalizeValue(getMeta("CP.category"));
  }
}

if (!name || !roleTitle || !roleDescription || !jobKeywordsCsv) {
  console.log("Usage: node scripts/set-pdf-meta.mjs <pdfPath> <name> <roleTitle> <roleDescription> <jobKeywordsCsv>");
  process.exit(0);
}
if (!category) {
  category = "curriculo";
}

const resolvePdfPath = (value) => {
  if (path.isAbsolute(value)) {
    return value;
  }
  const trimmed = value.replace(/^resume[\\/]/i, "");
  return path.resolve(process.cwd(), "resume", trimmed);
};

const pdfPath = resolvePdfPath(pdfArg);

const exifCheck = spawnSync("exiftool", ["-ver"], { stdio: "ignore" });
if (exifCheck.error) {
  console.log("exiftool not found. Metadata not written.");
  console.log("Windows: choco install exiftool");
  console.log("Or download exiftool and add it to PATH.");
  process.exit(0);
}

const title = `${name} - ${roleTitle}`;
const exifArgs = [
  `-Title=${title}`,
  `-Author=${name}`,
  `-Keywords=${jobKeywordsCsv}`,
  `-Subject=${roleDescription}`,
  `-Category=${category}`,
  "-overwrite_original",
  pdfPath
];

spawnSync("exiftool", exifArgs, { stdio: "inherit" });
