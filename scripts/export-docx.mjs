import fs from "fs";
import path from "path";

const args = process.argv.slice(2);
const rootDir = process.cwd();

const resolvePath = (value, defaultName) => {
  if (value) {
    if (path.isAbsolute(value)) {
      return value;
    }
    const direct = path.resolve(rootDir, value);
    if (fs.existsSync(direct)) {
      return direct;
    }
    const trimmed = value.replace(/^resume[\\/]/i, "");
    return path.resolve(rootDir, "resume", trimmed);
  }
  return path.resolve(rootDir, "resume", defaultName);
};

const inputPath = resolvePath(args[0], "optimized.html");
const outputPath = resolvePath(args[1], "resume_ats.docx");

if (!fs.existsSync(inputPath)) {
  console.error(`Input HTML not found: ${inputPath}`);
  process.exit(1);
}

let docx;
try {
  docx = await import("docx");
} catch {
  console.log("docx package not found. Install with: npm install docx");
  process.exit(0);
}

const { Document, Packer, Paragraph, HeadingLevel } = docx;

const html = fs.readFileSync(inputPath, "utf8");

const normalizeSpace = (value) => value.replace(/\s+/g, " ").trim();

const decodeHtml = (value) =>
  value
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");

const stripTags = (value) => normalizeSpace(decodeHtml(value.replace(/<[^>]*>/g, " ")));

const extractTagText = (pattern) => {
  const match = html.match(pattern);
  return match ? stripTags(match[1]) : "";
};

const extractSection = (headings) => {
  const list = Array.isArray(headings) ? headings : [headings];
  for (const heading of list) {
    const regex = new RegExp(`<section class="section">\\s*<h2>${heading}<\\/h2>([\\s\\S]*?)<\\/section>`, "i");
    const match = html.match(regex);
    if (match) {
      return match[1];
    }
  }
  return "";
};

const name = extractTagText(/<h1>([\s\S]*?)<\/h1>/i);
const titleLine = extractTagText(/<p class="title">([\s\S]*?)<\/p>/i);
const contactLine = extractTagText(/<p class="contact">([\s\S]*?)<\/p>/i);
const coreExperienceLine = extractTagText(/<p class="core-experience">([\s\S]*?)<\/p>/i);

const summarySection = extractSection(["RESUMO PROFISSIONAL", "PROFESSIONAL SUMMARY"]);
const summaryMatch = summarySection.match(/<p[^>]*>([\s\S]*?)<\/p>/i);
const summaryText = summaryMatch ? decodeHtml(summaryMatch[1]).replace(/<[^>]*>/g, "") : "";
const summaryLines = summaryText.split("\n").map((line) => normalizeSpace(line)).filter(Boolean);

const skillsSection = extractSection(["COMPETENCIAS TECNICAS", "TECHNICAL SKILLS"]);
const skills = [];
const skillRegex = /<li[^>]*>([\s\S]*?)<\/li>/gi;
let skillMatch;
while ((skillMatch = skillRegex.exec(skillsSection)) !== null) {
  const item = stripTags(skillMatch[1]);
  if (item) {
    skills.push(item);
  }
}

const experienceSection = extractSection(["EXPERIENCIA PROFISSIONAL", "PROFESSIONAL EXPERIENCE"]);
const jobs = [];
const jobRegex = /<div class="job">([\s\S]*?)<\/div>/gi;
let jobMatch;
while ((jobMatch = jobRegex.exec(experienceSection)) !== null) {
  const block = jobMatch[1];
  const role = stripTags((block.match(/<p class="job-role">([\s\S]*?)<\/p>/i) || [])[1] || "");
  const company = stripTags((block.match(/<p class="job-company">([\s\S]*?)<\/p>/i) || [])[1] || "");
  const dates = stripTags((block.match(/<p class="job-dates">([\s\S]*?)<\/p>/i) || [])[1] || "");
  const bullets = [];
  const bulletRegex = /<li[^>]*>([\s\S]*?)<\/li>/gi;
  let bulletMatch;
  while ((bulletMatch = bulletRegex.exec(block)) !== null) {
    const bullet = stripTags(bulletMatch[1]);
    if (bullet) {
      bullets.push(bullet);
    }
  }
  jobs.push({ role, company, dates, bullets });
}

const educationSection = extractSection(["FORMACAO ACADEMICA", "EDUCATION"]);
const educationItems = [];
const educationRegex = /<p class="education">([\s\S]*?)<\/p>/gi;
let educationMatch;
while ((educationMatch = educationRegex.exec(educationSection)) !== null) {
  const item = stripTags(educationMatch[1]);
  if (item) {
    educationItems.push(item);
  }
}

const projectsSection = extractSection(["PROJETOS", "PROJECTS"]);
const projects = [];
const projectRegex = /<div class="project">([\s\S]*?)<\/div>/gi;
let projectMatch;
while ((projectMatch = projectRegex.exec(projectsSection)) !== null) {
  const block = projectMatch[1];
  const title = stripTags((block.match(/<p class="project-title">([\s\S]*?)<\/p>/i) || [])[1] || "");
  const lines = [];
  const lineRegex = /<p[^>]*>([\s\S]*?)<\/p>/gi;
  let lineMatch;
  while ((lineMatch = lineRegex.exec(block)) !== null) {
    const line = stripTags(lineMatch[1]);
    if (line && line !== title) {
      lines.push(line);
    }
  }
  projects.push({ title, lines });
}

const paragraphs = [];
if (name) {
  paragraphs.push(new Paragraph({ text: name, heading: HeadingLevel.TITLE }));
}
if (titleLine) {
  paragraphs.push(new Paragraph({ text: titleLine }));
}
if (contactLine) {
  paragraphs.push(new Paragraph({ text: contactLine }));
}
if (coreExperienceLine) {
  paragraphs.push(new Paragraph({ text: coreExperienceLine }));
}

paragraphs.push(new Paragraph({ text: "Summary", heading: HeadingLevel.HEADING_1 }));
for (const line of summaryLines) {
  paragraphs.push(new Paragraph({ text: line }));
}

paragraphs.push(new Paragraph({ text: "Skills", heading: HeadingLevel.HEADING_1 }));
for (const item of skills) {
  paragraphs.push(new Paragraph({ text: item, bullet: { level: 0 } }));
}

paragraphs.push(new Paragraph({ text: "Experience", heading: HeadingLevel.HEADING_1 }));
for (const job of jobs) {
  const header = [job.role, job.company, job.dates].filter(Boolean).join(" | ");
  if (header) {
    paragraphs.push(new Paragraph({ text: header }));
  }
  for (const bullet of job.bullets) {
    paragraphs.push(new Paragraph({ text: bullet, bullet: { level: 0 } }));
  }
}

paragraphs.push(new Paragraph({ text: "Education", heading: HeadingLevel.HEADING_1 }));
for (const item of educationItems) {
  paragraphs.push(new Paragraph({ text: item }));
}

paragraphs.push(new Paragraph({ text: "Projects", heading: HeadingLevel.HEADING_1 }));
for (const project of projects) {
  if (project.title) {
    paragraphs.push(new Paragraph({ text: project.title, heading: HeadingLevel.HEADING_2 }));
  }
  for (const line of project.lines) {
    paragraphs.push(new Paragraph({ text: line }));
  }
}

const doc = new Document({
  sections: [
    {
      properties: {},
      children: paragraphs
    }
  ]
});

fs.mkdirSync(path.dirname(outputPath), { recursive: true });
const buffer = await Packer.toBuffer(doc);
fs.writeFileSync(outputPath, buffer);
