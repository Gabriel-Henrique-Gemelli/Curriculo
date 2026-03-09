import fs from "fs";
import path from "path";
import { chromium } from "playwright";
import { pathToFileURL } from "url";

const args = process.argv.slice(2);
if (args.length < 2) {
  console.log("Usage: node scripts/export-pdf.mjs <inputHtmlPath> <outputPdfPath>");
  process.exit(0);
}

const rootDir = process.cwd();

const resolveInputPath = (value) => {
  if (path.isAbsolute(value)) {
    return value;
  }
  const direct = path.resolve(rootDir, value);
  if (fs.existsSync(direct)) {
    return direct;
  }
  const trimmed = value.replace(/^resume[\\/]/i, "");
  return path.resolve(rootDir, "resume", trimmed);
};

const resolveOutputPath = (value) => {
  if (path.isAbsolute(value)) {
    return value;
  }
  const trimmed = value.replace(/^resume[\\/]/i, "");
  return path.resolve(rootDir, "resume", trimmed);
};

const inputPath = resolveInputPath(args[0]);
if (!fs.existsSync(inputPath)) {
  console.error(`Input HTML not found: ${inputPath}`);
  process.exit(1);
}

const outputPath = resolveOutputPath(args[1]);
fs.mkdirSync(path.dirname(outputPath), { recursive: true });

const fileUrl = pathToFileURL(inputPath).toString();
const browser = await chromium.launch();
const page = await browser.newPage();
await page.goto(fileUrl, { waitUntil: "networkidle" });
await page.pdf({
  path: outputPath,
  format: "A4",
  printBackground: true,
  preferCSSPageSize: true
});
await browser.close();
