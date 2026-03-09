import fs from "fs";
import path from "path";
import { chromium } from "playwright";
import { spawnSync } from "child_process";

const args = process.argv.slice(2);
const getArgValue = (flag) => {
  const idx = args.indexOf(flag);
  if (idx === -1) {
    return null;
  }
  return args[idx + 1] || "";
};

const urlArg = getArgValue("--url");
const fileArg = getArgValue("--file");
const textArg = getArgValue("--text");
const noExport = args.includes("--no-export");

if (!urlArg && !fileArg && !textArg) {
  console.log(
    "Usage: node scripts/ats-optimize.mjs --url <LINKEDIN_URL> | --file <path> | --text <text> [--no-export]"
  );
  process.exit(0);
}

const rootDir = process.cwd();
const resumeDir = path.join(rootDir, "resume");
const profilePath = path.join(resumeDir, "profile.json");

if (!fs.existsSync(profilePath)) {
  console.error(`profile.json not found: ${profilePath}`);
  process.exit(1);
}

const sanitizeText = (value) =>
  String(value || "").replace(
    /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\uFFFC\uFFFD\uFFFE\uFFFF]/g,
    ""
  );
const stripTitleLabel = (value) => String(value || "").replace(/\btitle\s*:\s*/gi, "");

const sanitizeDeep = (value) => {
  if (typeof value === "string") {
    return sanitizeText(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeDeep(item));
  }
  if (value && typeof value === "object") {
    const result = {};
    for (const [key, val] of Object.entries(value)) {
      result[key] = sanitizeDeep(val);
    }
    return result;
  }
  return value;
};

const profile = sanitizeDeep(JSON.parse(fs.readFileSync(profilePath, "utf8")));

const normalizeSpace = (value) => sanitizeText(stripTitleLabel(value)).replace(/\s+/g, " ").trim();
const normalizeText = (value) => sanitizeText(stripTitleLabel(value)).replace(/\r\n/g, "\n");
let outputLanguage = "pt";
const isEnglishOutput = () => outputLanguage === "en";

const detectOutputLanguage = (text) => {
  const baseText = normalizeText(text || "");
  const contentLines = baseText
    .split("\n")
    .map((line) => line.trim())
    .filter(
      (line) => line && !line.startsWith("#") && !/^(title|company|location|seniority|source)\s*:/i.test(line)
    );
  const analysisText = normalizeSpace(contentLines.join(" "));
  const lower = (analysisText || normalizeSpace(baseText)).toLowerCase();
  if (!lower) {
    return "pt";
  }
  const englishMarkers = ["job description", "responsibilities", "requirements", "nice to have", "benefits", "qualifications"];
  const portugueseMarkers = ["descricao da vaga", "responsabilidades", "requisitos", "beneficios", "qualificacoes"];
  let englishScore = 0;
  let portugueseScore = 0;
  for (const marker of englishMarkers) {
    if (lower.includes(marker)) {
      englishScore += 2;
    }
  }
  for (const marker of portugueseMarkers) {
    if (lower.includes(marker)) {
      portugueseScore += 2;
    }
  }
  const countTokens = (tokens) => {
    let count = 0;
    for (const token of tokens) {
      const regex = new RegExp(`\\b${escapeRegex(token)}\\b`, "g");
      const matches = lower.match(regex);
      if (matches) {
        count += matches.length;
      }
    }
    return count;
  };
  const englishTokens = ["experience", "requirements", "responsibilities", "years", "developer", "engineer", "skills", "team"];
  const portugueseTokens = ["experiencia", "requisitos", "responsabilidades", "anos", "desenvolvedor", "engenheiro", "time"];
  const englishStopWords = ["the", "and", "with", "for", "to", "of", "in", "as", "is", "are", "a", "an", "we", "you"];
  const portugueseStopWords = ["de", "da", "do", "para", "com", "nao", "que", "e", "em", "ao", "como", "uma", "um"];
  englishScore += countTokens(englishTokens) * 2;
  portugueseScore += countTokens(portugueseTokens) * 2;
  englishScore += countTokens(englishStopWords);
  portugueseScore += countTokens(portugueseStopWords);
  if (englishScore === 0 && portugueseScore === 0) {
    return "pt";
  }
  if (englishScore >= portugueseScore + 4) {
    return "en";
  }
  if (portugueseScore >= englishScore + 2) {
    return "pt";
  }
  return englishScore > portugueseScore ? "en" : "pt";
};

const escapeHtml = (value) =>
  sanitizeText(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const resolveInputPath = (value) => {
  if (!value) {
    return "";
  }
  if (path.isAbsolute(value)) {
    return value;
  }
  const direct = path.resolve(rootDir, value);
  if (fs.existsSync(direct)) {
    return direct;
  }
  const trimmed = value.replace(/^resume[\\/]/i, "");
  return path.resolve(resumeDir, trimmed);
};

const readJobTextFromUrl = async (url) => {
  let browser;
  try {
    browser = await chromium.launch();
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: "domcontentloaded" });
    await page.waitForTimeout(1500);
    const text = await page.evaluate(() => (document.body ? document.body.innerText : ""));
    return text || "";
  } catch {
    return "";
  } finally {
    if (browser) {
      await browser.close();
    }
  }
};

const extractKeywordsOverride = (text) => {
  const regex = /##\s*Keywords\s*\(CSV\)\s*([\s\S]*?)(\n##|\n#|$)/i;
  const match = text.match(regex);
  if (!match) {
    return [];
  }
  const lines = match[1]
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) {
    return [];
  }
  const csvLine = lines.find((line) => line.includes(","));
  if (!csvLine) {
    return [];
  }
  return csvLine
    .split(",")
    .map((item) => normalizeSpace(item))
    .filter(Boolean);
};

const extractSectionValue = (text, labels) => {
  for (const label of labels) {
    const inline = new RegExp(`${label}\\s*[:\\-]\\s*(.+)`, "i");
    const inlineMatch = text.match(inline);
    if (inlineMatch && inlineMatch[1]) {
      return normalizeSpace(inlineMatch[1]);
    }
    const heading = new RegExp(`^##\\s*${label}\\s*$`, "im");
    const headingMatch = heading.exec(text);
    if (headingMatch) {
      const rest = text.slice(headingMatch.index + headingMatch[0].length);
      const lines = rest.split("\n");
      for (const line of lines) {
        if (line.trim().startsWith("#")) {
          break;
        }
        if (line.trim()) {
          return normalizeSpace(line);
        }
      }
    }
  }
  return "";
};

const extractSectionBlock = (text, labels) => {
  for (const label of labels) {
    const heading = new RegExp(`^##\\s*${label}\\s*$`, "im");
    const match = heading.exec(text);
    if (!match) {
      continue;
    }
    const rest = text.slice(match.index + match[0].length);
    const lines = rest.split("\n");
    const block = [];
    for (const line of lines) {
      if (line.trim().startsWith("#")) {
        break;
      }
      block.push(line);
    }
    return normalizeText(block.join("\n"));
  }
  return "";
};

const stripListPrefix = (value) => value.replace(/^[-*•]+\s*/, "");
const stripRolePrefix = (value) =>
  value.replace(/^(title|job title|cargo|role|position|titulo|vaga)\s*[:\-]\s*/i, "");

const isRoleTitleValid = (value) => {
  const text = normalizeSpace(value);
  if (!text) {
    return false;
  }
  if (text.length > 80) {
    return false;
  }
  const wordCount = text.split(" ").filter(Boolean).length;
  if (wordCount > 12) {
    return false;
  }
  const punctuationCount = (text.match(/[.;:]/g) || []).length;
  if (punctuationCount >= 2) {
    return false;
  }
  if (/(estamos em busca|procuramos|looking for|hiring)/i.test(text)) {
    return false;
  }
  return true;
};

const normalizeRoleTitle = (value) =>
  normalizeSpace(stripListPrefix(stripRolePrefix(value.replace(/\s+-\s+.*$/, ""))));

const extractRoleTitleFromText = (text) => {
  const lines = text
    .split("\n")
    .map((line) => normalizeRoleTitle(line))
    .filter(Boolean)
    .slice(0, 40);
  const rolePattern =
    /(engenheiro|engineer|developer|desenvolvedor|back-end|backend|full stack|front-end|software|devops|sre|analista|arquitet)/i;
  for (const line of lines) {
    if (rolePattern.test(line) && isRoleTitleValid(line)) {
      return line;
    }
  }
  const sentenceMatch = text.match(
    /(estamos em busca de|buscamos|procuramos|looking for|hiring)\s+([^.\n]+)/i
  );
  if (sentenceMatch && sentenceMatch[2]) {
    const candidate = normalizeRoleTitle(sentenceMatch[2]);
    if (rolePattern.test(candidate) && isRoleTitleValid(candidate)) {
      return candidate;
    }
  }
  return "";
};

const keywordCatalog = [
  { key: "Java", variants: ["java", "java 8", "java 11", "java 17", "jdk 17"] },
  { key: "GCP", variants: ["gcp", "google cloud platform", "google cloud"] },
  { key: "Cassandra", variants: ["cassandra"] },
  { key: "English", variants: ["english", "english advanced", "advanced english", "ingles", "ingles avancado"] },
  { key: "Maven", variants: ["maven"] },
  { key: "Gradle", variants: ["gradle"] },
  { key: "GitHub", variants: ["github"] },
  { key: "Pull Request", variants: ["pull request", "pull requests", "pr"] },
  { key: "Code Review", variants: ["code review", "code reviews"] },
  { key: "Copilot", variants: ["github copilot", "microsoft copilot", "ai copilot", "copilot"] },
  { key: "Integracoes", variants: ["integracoes", "integracao"] },
  { key: "Seguranca", variants: ["seguranca", "security"] },
  { key: "Compliance", variants: ["compliance"] },
  { key: "Governanca", variants: ["governanca", "governance"] },
  { key: "Spring Boot", variants: ["spring boot", "spring"] },
  { key: "Spring Cloud", variants: ["spring cloud"] },
  { key: "Spring Security", variants: ["spring security"] },
  { key: "JPA", variants: ["jpa"] },
  { key: "Hibernate", variants: ["hibernate"] },
  { key: "Flyway", variants: ["flyway"] },
  { key: "Lombok", variants: ["lombok"] },
  { key: "MapStruct", variants: ["mapstruct"] },
  { key: "Jackson", variants: ["jackson"] },
  { key: "OpenAPI/Springdoc", variants: ["openapi", "springdoc"] },
  { key: "Logback/Log4j2", variants: ["logback", "log4j2", "log4j"] },
  { key: "Maven", variants: ["maven"] },
  { key: "JUnit", variants: ["junit"] },
  { key: "Mockito", variants: ["mockito"] },
  { key: "JaCoCo", variants: ["jacoco"] },
  { key: "Resilience4j", variants: ["resilience4j"] },
  { key: "Node.js", variants: ["node.js", "nodejs", "node"] },
  { key: "NestJS", variants: ["nestjs", "nest.js"] },
  { key: "APIs REST", variants: ["apis rest", "api rest", "rest api", "restful"] },
  { key: "PostgreSQL", variants: ["postgresql", "postgres"] },
  { key: "MySQL", variants: ["mysql"] },
  { key: "Docker", variants: ["docker"] },
  { key: "AWS", variants: ["aws", "amazon web services"] },
  { key: "Kubernetes", variants: ["kubernetes", "k8s"] },
  { key: "Kafka", variants: ["kafka"] },
  { key: "RabbitMQ", variants: ["rabbitmq"] },
  { key: "WebFlux", variants: ["webflux"] },
  { key: "TypeScript", variants: ["typescript"] },
  { key: "JavaScript", variants: ["javascript"] },
  { key: "SQL", variants: ["sql"] },
  { key: "Git", variants: ["git"] },
  { key: "Swagger/OpenAPI", variants: ["swagger"] },
  { key: "Postman", variants: ["postman"] },
  { key: "Microservices", variants: ["microservices", "microservicos"] },
  { key: "CI/CD", variants: ["ci/cd", "cicd", "ci", "pipeline", "pipelines", "integracao continua"] },
  { key: "Cloud", variants: ["cloud"] },
  { key: "DevOps", variants: ["devops"] }
];

const techSynonyms = [
  { key: "java", variants: ["java"] },
  { key: "spring boot", variants: ["spring boot", "spring"] },
  { key: "node.js", variants: ["node.js", "nodejs", "node"] },
  { key: "nestjs", variants: ["nestjs", "nest.js"] },
  { key: "postgresql", variants: ["postgresql", "postgres"] },
  { key: "docker", variants: ["docker"] },
  { key: "aws", variants: ["aws", "amazon web services"] },
  { key: "gcp", variants: ["gcp", "google cloud platform", "google cloud"] },
  { key: "cassandra", variants: ["cassandra"] },
  { key: "kubernetes", variants: ["kubernetes", "k8s"] },
  { key: "typescript", variants: ["typescript"] },
  { key: "javascript", variants: ["javascript"] },
  { key: "sql", variants: ["sql"] },
  { key: "apis rest", variants: ["apis rest", "api rest", "rest api", "restful"] }
];

const techDisplay = {
  "java": "Java",
  "spring boot": "Spring Boot",
  "node.js": "Node.js",
  "nestjs": "NestJS",
  "postgresql": "PostgreSQL",
  "docker": "Docker",
  "aws": "AWS",
  "gcp": "GCP",
  "cassandra": "Cassandra",
  "kubernetes": "Kubernetes",
  "typescript": "TypeScript",
  "javascript": "JavaScript",
  "sql": "SQL",
  "apis rest": "APIs REST"
};

const uniqueList = (items) => {
  const seen = new Set();
  const result = [];
  for (const item of items) {
    const key = item.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(item);
    }
  }
  return result;
};

const splitIntoSentences = (text) =>
  text
    .split(/(?<=[.!?])\s+/)
    .map((sentence) => normalizeSpace(sentence))
    .filter(Boolean);

const normalizeSentence = (value) => {
  const trimmed = normalizeSpace(value);
  if (!trimmed) {
    return "";
  }
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
};

const extractSkillItems = (skillsBase) => {
  const items = [];
  for (const entry of skillsBase || []) {
    const parts = entry.split(":");
    if (parts.length < 2) {
      continue;
    }
    const list = parts
      .slice(1)
      .join(":")
      .split(",")
      .map((item) => normalizeSpace(item))
      .filter(Boolean);
    for (const item of list) {
      items.push(item);
    }
  }
  return items;
};

const mapKeywordToTechKey = (keyword) => {
  const lower = keyword.toLowerCase();
  for (const entry of techSynonyms) {
    for (const variant of entry.variants) {
      if (lower === variant || lower.includes(variant)) {
        return entry.key;
      }
    }
  }
  return "";
};

const normalizeKeywordDisplay = (keyword) => {
  if (!keyword) {
    return "";
  }
  const lower = keyword.toLowerCase();
  for (const entry of keywordCatalog) {
    if (entry.key.toLowerCase() === lower) {
      return entry.key;
    }
    if (entry.variants.some((variant) => variant === lower)) {
      return entry.key;
    }
  }
  const techKey = mapKeywordToTechKey(keyword);
  if (techKey && techDisplay[techKey]) {
    return techDisplay[techKey];
  }
  return keyword;
};

const formatKeywordForOutput = (keyword) => {
  const display = normalizeKeywordDisplay(keyword);
  if (!display) {
    return "";
  }
  if (!isEnglishOutput()) {
    return display;
  }
  const lower = display.toLowerCase();
  if (lower === "apis rest") {
    return "REST APIs";
  }
  if (lower === "swagger/openapi") {
    return "OpenAPI/Swagger";
  }
  return display;
};

const translateDateText = (value) => {
  if (!isEnglishOutput()) {
    return value;
  }
  let text = normalizeSpace(value);
  if (!text) {
    return text;
  }
  const monthMap = {
    jan: "Jan",
    fev: "Feb",
    mar: "Mar",
    abr: "Apr",
    mai: "May",
    jun: "Jun",
    jul: "Jul",
    ago: "Aug",
    set: "Sep",
    out: "Oct",
    nov: "Nov",
    dez: "Dec"
  };
  text = text.replace(/\b(jan|fev|mar|abr|mai|jun|jul|ago|set|out|nov|dez)\b/gi, (match) => {
    const key = match.toLowerCase();
    return monthMap[key] || match;
  });
  text = text.replace(/\b(o momento|atual)\b/gi, "Present");
  text = text.replace(/\bde\b/gi, "");
  return normalizeSpace(text);
};

const translateToEnglish = (value) => {
  if (!isEnglishOutput()) {
    return value;
  }
  let text = normalizeSpace(value);
  if (!text) {
    return text;
  }
  const replacements = [
    [
      /\bArquitetura de microservicos com Java e Spring Boot, incluindo Config Server, Eureka e API Gateway\.?/gi,
      "Microservices architecture in Java and Spring Boot, including Config Server, Eureka, and API Gateway."
    ],
    [
      /\bOrganizei 8 servicos de dominio com roteamento centralizado e configuracao externa\.?/gi,
      "Organized 8 domain services with centralized routing and external configuration."
    ],
    [
      /\bBack-end em Spring Boot com JWT, controle de acesso por papeis e reset de senha por e-mail\.?/gi,
      "Spring Boot backend with JWT, role-based access control, and email password reset."
    ],
    [
      /\bImplementei fluxo de compras com estoque, carrinho e relatorios, cobrindo 12\+ endpoints essenciais\.?/gi,
      "Implemented a purchase flow with inventory, cart, and reports, covering 12+ essential endpoints."
    ],
    [
      /\bPortfolio em HTML\/CSS\/JS com layout responsivo e suporte a 2 idiomas \(PT\/EN\)\.?/gi,
      "HTML/CSS/JS portfolio with a responsive layout and support for 2 languages (PT/EN)."
    ],
    [
      /\bCataloguei 12 certificados e centralizei links para CV, GitHub e WhatsApp\.?/gi,
      "Cataloged 12 certificates and centralized links to CV, GitHub, and WhatsApp."
    ],
    [/\bAPIs REST\b/gi, "REST APIs"],
    [/\bSwagger\/OpenAPI\b/gi, "OpenAPI/Swagger"],
    [/\bEstagiario em Desenvolvimento Back-end\b/gi, "Backend Development Intern"],
    [/\bEstagio em desenvolvimento Back-end\b/gi, "Backend Development Internship"],
    [/\bDesenvolvedor junior\b/gi, "Junior Developer"],
    [/\bBacharelado, Ciencia da Computacao\b/gi, "Bachelor's, Computer Science"],
    [/\bModelagem de Dados\b/gi, "Data Modeling"],
    [/\bMetodologias Ageis\b/gi, "Agile Methodologies"],
    [/\btempo medio de resposta\b/gi, "average response time"],
    [/\btempo de carregamento\b/gi, "load time"],
    [/\btempo de build\b/gi, "build time"],
    [/\berros de integracao com banco\b/gi, "database integration errors"],
    [/\bfalhas no consumo de APIs\b/gi, "API consumption failures"],
    [/\bem Desenvolvimento\b/gi, "in Development"],
    [/\bem desenvolvimento\b/gi, "in development"],
    [/\bcom AWS\b/gi, "with AWS"],
    [/\btratamento de erros\b/gi, "error handling"],
    [/\bmapeamentos e validacoes\b/gi, "mappings and validations"],
    [/\bpadroes de integracao\b/gi, "integration patterns"],
    [/\brevisao de codigo\b/gi, "code review"],
    [/\btestes automatizados\b/gi, "automated tests"],
    [/\bdependencias\b/gi, "dependencies"],
    [/\bdocumentacao\b/gi, "documentation"],
    [/\bpadronizacao\b/gi, "standardization"],
    [/\bresiliencia\b/gi, "resilience"],
    [/\bmonitoramento\b/gi, "monitoring"],
    [/\bmelhorando a estabilidade do servico\b/gi, "improving service stability"],
    [/\baumentando a confiabilidade do produto\b/gi, "improving product reliability"],
    [/\baumentando a confiabilidade do servico\b/gi, "improving service reliability"],
    [/\breduzindo retrabalho\b/gi, "reducing rework"],
    [/\bcom validacao automatizada\b/gi, "with automated validation"],
    [/\bcom exemplos e documentacao consistente\b/gi, "with examples and consistent documentation"],
    [/\bcom padronizacao e validacao consistente\b/gi, "with standardization and consistent validation"],
    [/\bcom padronizacao e resiliencia\b/gi, "with standardization and resilience"],
    [/\bcom validacao e tratamento de erros\b/gi, "with validation and error handling"],
    [/\bcom padronizacao e revisao tecnica\b/gi, "with standardization and technical review"],
    [/\bcom padronizacao\b/gi, "with standardization"],
    [/\bcom revisao tecnica\b/gi, "with technical review"],
    [/\breduzindo o tempo medio de resposta\b/gi, "reducing average response time"],
    [/\breduzindo o tempo de carregamento\b/gi, "reducing load time"],
    [/\breduzindo o tempo de build\b/gi, "reducing build time"],
    [/\belevando a cobertura\b/gi, "raising coverage"],
    [/\breduzindo erros de integracao\b/gi, "reducing integration errors"],
    [/\breduzindo falhas\b/gi, "reducing failures"],
    [/\bmelhorando a estabilidade\b/gi, "improving stability"],
    [/\bmelhorando a experiencia do usuario\b/gi, "improving the user experience"],
    [/\bmelhorando a experiencia\b/gi, "improving experience"],
    [/\bAtuei em\b/gi, "Worked on"],
    [/\bPadronizei testes\b/gi, "Standardized tests"],
    [/\bconsultas\b/gi, "queries"],
    [/\bindices\b/gi, "indexes"],
    [/\bchamadas\b/gi, "calls"],
    [/\bcache local\b/gi, "local cache"],
    [/\bmodelos\b/gi, "models"],
    [/\btestes\b/gi, "tests"],
    [/\btratamento\b/gi, "handling"],
    [/\bservicos\b/gi, "services"],
    [/\bservico\b/gi, "service"],
    [/\bproducao\b/gi, "production"],
    [/\bqualidade\b/gi, "quality"],
    [/\bmanutencao\b/gi, "maintainability"],
    [/\bclareza tecnica\b/gi, "technical clarity"],
    [/\bprevisibilidade\b/gi, "predictability"],
    [/\bintegracoes\b/gi, "integrations"],
    [/\bentregas\b/gi, "deliveries"],
    [/\bfuncionalidades\b/gi, "features"],
    [/\bnegocio\b/gi, "business"],
    [/\bEstagio\b/gi, "Internship"],
    [/\bEstagiario\b/gi, "Intern"],
    [/\bDesenvolvedor\b/gi, "Developer"],
    [/\bjunior\b/gi, "Junior"],
    [/\bMeio periodo\b/gi, "Part-time"],
    [/\bRemota\b/gi, "Remote"],
    [/\bPresencial\b/gi, "On-site"],
    [/\bBrasil\b/gi, "Brazil"],
    [/\bPadronizei\b/gi, "Standardized"],
    [/\bRevisei\b/gi, "Reviewed"],
    [/\bOtimizei\b/gi, "Optimized"],
    [/\bAjustei\b/gi, "Adjusted"],
    [/\bMelhorei\b/gi, "Improved"],
    [/\bReduzi\b/gi, "Reduced"],
    [/\bAumentei\b/gi, "Increased"],
    [/\bBaixei\b/gi, "Lowered"],
    [/\bDiminu[iu]\b/gi, "Reduced"],
    [/\bcom\b/gi, "with"],
    [/\bpara\b/gi, "to"],
    [/\bpor\b/gi, "by"],
    [/(^|\s)e\s+/gi, "$1and "]
  ];
  for (const [pattern, replacement] of replacements) {
    text = text.replace(pattern, replacement);
  }
  return normalizeSpace(text);
};

const localizeText = (value) => {
  const localized = isEnglishOutput() ? translateToEnglish(value) : value;
  return sanitizeText(stripTitleLabel(localized));
};

const localizeSkillLabel = (label) => {
  if (!isEnglishOutput()) {
    return label;
  }
  const lower = normalizeSpace(label).toLowerCase();
  if (lower === "linguagens") {
    return "Languages";
  }
  if (lower === "back-end") {
    return "Back-end";
  }
  if (lower === "cloud") {
    return "Cloud";
  }
  if (lower === "dados") {
    return "Databases";
  }
  if (lower === "qualidade") {
    return "Quality";
  }
  if (lower === "nuvem/devops") {
    return "Cloud/DevOps";
  }
  if (lower === "ferramentas") {
    return "Tools";
  }
  if (lower === "certificacoes") {
    return "Certifications";
  }
  return label;
};

const formatYears = (value) => {
  if (Number.isInteger(value)) {
    return String(value);
  }
  const rounded = Math.round(value * 10) / 10;
  return String(rounded).replace(/\.0$/, "");
};

const joinKeywords = (items) => {
  if (!items.length) {
    return "";
  }
  if (items.length === 1) {
    return items[0];
  }
  if (items.length === 2) {
    return `${items[0]} e ${items[1]}`;
  }
  return `${items.slice(0, -1).join(", ")} e ${items[items.length - 1]}`;
};

const pickKeywordsForSentence = (pool, used, limit, budgetMax) => {
  const result = [];
  for (const keyword of pool) {
    if (result.length >= limit) {
      break;
    }
    if (typeof budgetMax === "number" && used.size >= budgetMax) {
      break;
    }
    const key = keyword.toLowerCase();
    if (!used.has(key)) {
      result.push(keyword);
      used.add(key);
    }
  }
  return result;
};

const keywordRegex = (keyword) => new RegExp(`\\b${escapeRegex(keyword)}\\b`, "i");

const findKeywordsInText = (text, keywordList) => {
  return keywordList.filter((keyword) => keywordRegex(keyword).test(text));
};

const keywordVariations = {
  "APIs REST": {
    pt: ["servicos REST", "endpoints REST"],
    en: ["REST services", "REST endpoints"]
  }
};

const keywordSupportAliases = {
  "OpenAPI/Springdoc": ["Swagger/OpenAPI"],
  "GitHub": ["Git"],
  "Pull Request": ["Git"],
  "Code Review": ["Git"],
  "Integracoes": ["APIs REST"],
  "CI/CD": ["CI/CD"]
};

const isKeywordSupported = (keyword, profileSet) => {
  const lower = keyword.toLowerCase();
  if (profileSet.has(lower)) {
    return true;
  }
  const aliases = keywordSupportAliases[keyword] || [];
  return aliases.some((alias) => profileSet.has(alias.toLowerCase()));
};

const pickKeywordVariant = (keyword, usedKeywords) => {
  if (!keyword) {
    return "";
  }
  const lowerKey = keyword.toLowerCase();
  if (!usedKeywords || !usedKeywords.has(lowerKey)) {
    return keyword;
  }
  const entry = keywordVariations[keyword];
  const variants = entry ? (isEnglishOutput() ? entry.en : entry.pt) : [];
  for (const variant of variants) {
    if (!usedKeywords.has(variant.toLowerCase())) {
      return variant;
    }
  }
  return "";
};

const countKeywordsInText = (text, keywordList) => {
  const matches = findKeywordsInText(text, keywordList);
  return new Set(matches.map((keyword) => keyword.toLowerCase())).size;
};

const extractNumbers = (text) => text.match(/\d+(?:[.,]\d+)?/g) || [];

const tokenize = (text) =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

const similarity = (a, b) => {
  const tokensA = tokenize(a);
  const tokensB = tokenize(b);
  if (!tokensA.length || !tokensB.length) {
    return 0;
  }
  const setA = new Set(tokensA);
  const setB = new Set(tokensB);
  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) {
      intersection += 1;
    }
  }
  const union = new Set([...setA, ...setB]).size;
  return union ? intersection / union : 0;
};

const injectKeyword = (text, keyword) => {
  if (!keyword) {
    return text;
  }
  const displayKeyword = formatKeywordForOutput(keyword);
  const cleaned = normalizeSpace(text).replace(/\.$/, "");
  if (keywordRegex(displayKeyword).test(cleaned)) {
    return cleaned;
  }
  const lower = cleaned.toLowerCase();
  const connector = lower.includes("api") || lower.includes("endpoint") ? (isEnglishOutput() ? "in" : "em") : isEnglishOutput() ? "with" : "com";
  return `${cleaned} ${connector} ${displayKeyword}`;
};

const trimToSentences = (text, limit) => {
  const sentences = splitIntoSentences(text);
  return sentences.slice(0, limit).map((sentence) => normalizeSentence(sentence)).join(" ");
};

const hasNumberOverlap = (a, b) => {
  if (!a.length || !b.length) {
    return false;
  }
  const setB = new Set(b);
  return a.some((value) => setB.has(value));
};

const ensureSentenceCase = (value) => {
  const text = normalizeSpace(value);
  if (!text) {
    return "";
  }
  return text[0].toUpperCase() + text.slice(1);
};

const stripNumbersFromText = (value) =>
  normalizeSpace(value.replace(/\d+(?:[.,]\d+)?\s*(?:%|ms|s|min|mins|minuto|minutos|h|seg|segundos)?/gi, ""));

const extractNumberToken = (text) => {
  const regex = /(\d+(?:[.,]\d+)?)(\s*(?:%|ms|s|min|mins|minuto|minutos|h|seg|segundos)?)?/gi;
  let match;
  let last = "";
  while ((match = regex.exec(text)) !== null) {
    last = match[0];
  }
  return normalizeSpace(last).replace(/\s+%$/, "%");
};

const inferMetricNoun = (text) => {
  const lower = text.toLowerCase();
  if (/tempo medio de resposta/.test(lower) || /tempo de resposta/.test(lower) || /resposta/.test(lower)) {
    return "tempo medio de resposta";
  }
  if (/carregamento/.test(lower)) {
    return "tempo de carregamento";
  }
  if (/tempo de build/.test(lower) || /build/.test(lower)) {
    return "tempo de build";
  }
  if (/taxa.*sucesso/.test(lower) || /sucesso.*deploy/.test(lower) || /deploy/.test(lower)) {
    return "taxa de sucesso de deploy";
  }
  if (/cobertura/.test(lower)) {
    return "cobertura";
  }
  if (/issues/.test(lower) && /usabilidade/.test(lower)) {
    return "issues de usabilidade";
  }
  if (/issues/.test(lower)) {
    return "issues";
  }
  if (/falha/.test(lower) && /api/.test(lower)) {
    return "falhas no consumo de APIs";
  }
  if (/erro/.test(lower) && /integracao/.test(lower) && /banco/.test(lower)) {
    return "erros de integracao com banco";
  }
  if (/erro/.test(lower) && /integracao/.test(lower)) {
    return "erros de integracao";
  }
  if (/erro/.test(lower) || /falha/.test(lower)) {
    return "erros";
  }
  return "";
};

const translateMetricNoun = (value) => {
  if (!value) {
    return "";
  }
  const map = {
    "tempo medio de resposta": "average response time",
    "tempo de carregamento": "load time",
    "tempo de build": "build time",
    "taxa de sucesso de deploy": "deploy success rate",
    "cobertura": "coverage",
    "issues de usabilidade": "usability issues",
    "issues": "issues",
    "falhas no consumo de APIs": "API consumption failures",
    "erros de integracao com banco": "database integration errors",
    "erros de integracao": "integration errors",
    "erros": "errors"
  };
  return map[value] || value;
};

const buildFallbackMeasure = (text) => {
  const lower = text.toLowerCase();
  if (isEnglishOutput()) {
    if (/test|postman|junit|mockito|jacoco/.test(lower)) {
      return "with automated validation";
    }
    if (/document|openapi|swagger/.test(lower)) {
      return "with examples and consistent documentation";
    }
    if (/padron/.test(lower)) {
      return "with standardization and consistent validation";
    }
    if (/arquitet|resilien|observabilidade|monitor|log/.test(lower)) {
      return "with standardization and resilience";
    }
    if (/erro|falha/.test(lower)) {
      return "with validation and error handling";
    }
    return "with standardization and technical review";
  }
  if (/test|postman|junit|mockito|jacoco/.test(lower)) {
    return "com validacao automatizada";
  }
  if (/document|openapi|swagger/.test(lower)) {
    return "com exemplos e documentacao consistente";
  }
  if (/padron/.test(lower)) {
    return "com padronizacao e validacao consistente";
  }
  if (/arquitet|resilien|observabilidade|monitor|log/.test(lower)) {
    return "com padronizacao e resiliencia";
  }
  if (/erro|falha/.test(lower)) {
    return "com validacao e tratamento de erros";
  }
  return "com padronizacao e revisao tecnica";
};

const buildMeasurePhrase = (text) => {
  const numberToken = extractNumberToken(text);
  if (!numberToken) {
    return "";
  }
  const metricNoun = inferMetricNoun(text);
  const isPercent = /%/.test(numberToken) || /por cento/i.test(text);
  if (isEnglishOutput()) {
    if (metricNoun) {
      const metricLabel = translateMetricNoun(metricNoun);
      if (metricNoun.startsWith("taxa") || metricNoun === "cobertura") {
        return `raising ${metricLabel} to ${numberToken}`;
      }
      if (metricNoun.startsWith("tempo")) {
        return `reducing ${metricLabel} to ${numberToken}`;
      }
      if (metricNoun.startsWith("erros") || metricNoun.startsWith("falhas") || metricNoun.startsWith("issues")) {
        return isPercent ? `reducing ${metricLabel} by ${numberToken}` : `reducing ${metricLabel} to ${numberToken}`;
      }
    }
    return `reaching ${numberToken}`;
  }
  if (metricNoun) {
    if (metricNoun.startsWith("taxa") || metricNoun === "cobertura") {
      return `elevando a ${metricNoun} para ${numberToken}`;
    }
    if (metricNoun.startsWith("tempo")) {
      return `reduzindo o ${metricNoun} para ${numberToken}`;
    }
    if (metricNoun.startsWith("erros") || metricNoun.startsWith("falhas") || metricNoun.startsWith("issues")) {
      return isPercent ? `reduzindo ${metricNoun} em ${numberToken}` : `reduzindo ${metricNoun} para ${numberToken}`;
    }
  }
  return `atingindo ${numberToken}`;
};

const buildImpactPhrase = (text) => {
  const lower = text.toLowerCase();
  if (isEnglishOutput()) {
    if (/\busabilidade\b|\bui\b/.test(lower)) {
      return "improving user experience";
    }
    if (/test|postman|junit|mockito|jacoco|cobertura/.test(lower)) {
      return "improving product reliability";
    }
    if (/deploy|pipeline|build|cicd/.test(lower)) {
      return "increasing delivery predictability";
    }
    if (/erro|falha/.test(lower)) {
      return "reducing rework";
    }
    if (/tempo|resposta|carregamento|performance/.test(lower)) {
      return "improving service stability";
    }
    return "improving service reliability";
  }
  if (/\busabilidade\b|\bui\b/.test(lower)) {
    return "melhorando a experiencia do usuario";
  }
  if (/test|postman|junit|mockito|jacoco|cobertura/.test(lower)) {
    return "aumentando a confiabilidade do produto";
  }
  if (/deploy|pipeline|build|cicd/.test(lower)) {
    return "aumentando a previsibilidade das entregas";
  }
  if (/erro|falha/.test(lower)) {
    return "reduzindo retrabalho";
  }
  if (/tempo|resposta|carregamento|performance/.test(lower)) {
    return "melhorando a estabilidade do servico";
  }
  return "aumentando a confiabilidade do servico";
};

const actionVerbPastMap = {
  otimizar: "Otimizei",
  ajustar: "Ajustei",
  revisar: "Revisei",
  padronizar: "Padronizei",
  implementar: "Implementei",
  melhorar: "Melhorei",
  reduzir: "Reduzi",
  aumentar: "Aumentei",
  documentar: "Documentei",
  validar: "Validei",
  automatizar: "Automatizei",
  configurar: "Configurei",
  monitorar: "Monitorei",
  testar: "Testei",
  criar: "Criei",
  desenvolver: "Desenvolvi",
  construir: "Construi",
  organizar: "Organizei"
};

const pastVerbPattern =
  /^(padronizei|revisei|melhorei|reduzi|aumentei|otimizei|ajustei|implementei|documentei|validei|automatizei|configurei|monitorei|testei|criei|desenvolvi|construi|organizei|baixei|diminui|diminuiu|elevei)\b/i;

const buildActionPhrase = (text) => {
  const normalized = normalizeSpace(text);
  const actionMatch = normalized.match(/\b(?:ao|apos)\s+([^,.]+)/i);
  let actionSource = actionMatch ? actionMatch[1] : normalized.split(",")[0];
  actionSource = stripNumbersFromText(actionSource);
  actionSource = normalizeSpace(actionSource);
  if (!actionSource) {
    return "";
  }
  if (pastVerbPattern.test(actionSource)) {
    return ensureSentenceCase(actionSource);
  }
  const words = actionSource.split(" ").filter(Boolean);
  const first = words[0] ? words[0].toLowerCase() : "";
  const mapped = actionVerbPastMap[first];
  if (mapped) {
    const rest = words.slice(1).join(" ");
    const cleanedRest = normalizeSpace(
      rest.replace(
        /\b(ajustar|revisar|padronizar|implementar|melhorar|reduzir|aumentar|otimizar|documentar|validar|automatizar|configurar|monitorar|testar|desenvolver|construir|criar|organizar)\b\s*/gi,
        ""
      )
    );
    const suffix = cleanedRest ? ` ${cleanedRest}` : "";
    return normalizeSpace(`${mapped}${suffix}`);
  }
  return normalizeSpace(`Atuei em ${actionSource}`);
};

const run = async () => {
  let jobText = "";
  const fallbackPath = path.join(resumeDir, "post.md");

  if (textArg) {
    jobText = textArg;
  } else if (fileArg) {
    const inputPath = resolveInputPath(fileArg);
    if (!fs.existsSync(inputPath)) {
      console.error(`File not found: ${inputPath}`);
      process.exit(1);
    }
    jobText = fs.readFileSync(inputPath, "utf8");
  } else if (urlArg) {
    jobText = await readJobTextFromUrl(urlArg);
    if (!jobText) {
      console.log("LinkedIn URL text extraction failed. Using resume/post.md.");
      if (!fs.existsSync(fallbackPath)) {
        console.error("resume/post.md not found.");
        process.exit(1);
      }
      jobText = fs.readFileSync(fallbackPath, "utf8");
    }
  }

  jobText = normalizeText(jobText || "");
  if (!jobText.trim()) {
    console.error("Job description text is empty.");
    process.exit(1);
  }
  outputLanguage = detectOutputLanguage(jobText);

  const keywordOverride = extractKeywordsOverride(jobText);

  const roleFromSection = extractSectionValue(jobText, ["Role", "Cargo", "Position", "Job Title", "Title", "Titulo"]);
  const companyFromSection = extractSectionValue(jobText, ["Company", "Empresa"]);
  const guessedRole = extractRoleTitleFromText(jobText);
  const roleCandidate = normalizeRoleTitle(roleFromSection || guessedRole || "");
  const roleTitleValid = isRoleTitleValid(roleCandidate);
  const roleTitle = localizeText(roleTitleValid ? roleCandidate : profile.baseTitle);
  const company = normalizeSpace(companyFromSection);

  const jobTextLower = jobText.toLowerCase();
  const skillItems = extractSkillItems(profile.skillsBase || []);

  const profileKeywordSet = new Set(
    uniqueList([
      ...skillItems,
      ...Object.keys(profile.tech_experience || {}).map((key) => techDisplay[key] || key),
      ...(profile.experience || []).flatMap((job) => job.tech || []),
      ...(profile.projects || []).flatMap((project) => project.tech || [])
    ]).map((item) => normalizeSpace(item).toLowerCase())
  );
  profileKeywordSet.add("english");
  profileKeywordSet.add("english advanced");
  profileKeywordSet.add("advanced english");
  profileKeywordSet.add("ingles avancado");
  if (profile.links && profile.links.github) {
    profileKeywordSet.add("github");
  }

  const requirementsText = extractSectionBlock(jobText, ["Requisitos", "Requirements", "Qualificacoes", "Qualifications"]);
  const detectKeywordsFromText = (textLower) =>
    keywordCatalog
      .map((item, index) => {
        let count = 0;
        for (const variant of item.variants) {
          const regex = new RegExp(escapeRegex(variant), "gi");
          const matches = textLower.match(regex);
          count += matches ? matches.length : 0;
        }
        return { key: item.key, count, index };
      })
      .filter((item) => item.count > 0)
      .sort((a, b) => {
        if (b.count !== a.count) {
          return b.count - a.count;
        }
        return a.index - b.index;
      })
      .map((item) => item.key);

  const detectedFromRequirements = detectKeywordsFromText((requirementsText || jobText).toLowerCase());
  let detectedKeywords = detectedFromRequirements;
  if (requirementsText && detectedKeywords.length < 8) {
    detectedKeywords = uniqueList([...detectedKeywords, ...detectKeywordsFromText(jobTextLower)]);
  }

  const fallbackKeywords = uniqueList([
    ...skillItems,
    ...Object.keys(profile.tech_experience || {}).map((key) => techDisplay[key] || key),
    "APIs REST",
    "Microservices",
    "CI/CD",
    "Cloud"
  ]);

  const rawKeywords = uniqueList(keywordOverride.length ? keywordOverride : detectedKeywords);
  const supportedKeywords = rawKeywords.filter((keyword) => isKeywordSupported(keyword, profileKeywordSet));
  const missingKeywordGaps = rawKeywords.filter((keyword) => !isKeywordSupported(keyword, profileKeywordSet));

  let keywords = uniqueList(supportedKeywords);
  if (keywords.length < 12) {
    const pool = uniqueList([...keywords, ...supportedKeywords, ...fallbackKeywords]);
    for (const item of pool) {
      if (keywords.length >= 12) {
        break;
      }
      if (!keywords.some((existing) => existing.toLowerCase() === item.toLowerCase())) {
        keywords.push(item);
      }
    }
  }
  if (keywords.length > 20) {
    keywords = keywords.slice(0, 20);
  }

  const keywordPriority = keywordOverride.length ? keywords : uniqueList([...supportedKeywords, ...keywords]);
  const coreKeywords = keywordPriority.slice(0, 8);
  const secondaryKeywords = keywordPriority.slice(8, 14);

  const requirementRegex = /(\d+)\+?\s*(years|year|anos|ano)/gi;
  const requirementsRaw = [];
  let match;
  while ((match = requirementRegex.exec(jobText)) !== null) {
    const years = Number.parseInt(match[1], 10);
    const start = Math.max(0, match.index - 80);
    const end = Math.min(jobTextLower.length, match.index + match[0].length + 80);
    const window = jobTextLower.slice(start, end);
    let techKey = "";
    for (const entry of techSynonyms) {
      for (const variant of entry.variants) {
        if (window.includes(variant)) {
          techKey = entry.key;
          break;
        }
      }
      if (techKey) {
        break;
      }
    }
    requirementsRaw.push({ years, techKey, snippet: window });
  }

  const requirementByTech = new Map();
  for (const req of requirementsRaw) {
    if (!req.techKey) {
      continue;
    }
    const current = requirementByTech.get(req.techKey) || 0;
    if (req.years > current) {
      requirementByTech.set(req.techKey, req.years);
    }
  }

  const requirementStatus = new Map();
  for (const [techKey, years] of requirementByTech.entries()) {
    const exp = profile.tech_experience ? profile.tech_experience[techKey] : null;
    if (!exp) {
      requirementStatus.set(techKey, { years, met: false, total: 0, professional: 0, missing: true });
      console.log(`Hard requirement not met: ${techDisplay[techKey] || techKey} ${years} anos (you have 0).`);
      continue;
    }
    const total = exp.total_years_real;
    const professional = exp.professional_years_real;
    const met = total >= years;
    requirementStatus.set(techKey, { years, met, total, professional, missing: false });
    if (!met) {
      console.log(
        `Hard requirement not met: ${techDisplay[techKey] || techKey} ${years} anos (you have ${formatYears(total)}).`
      );
    }
  }

  const formatYearLabel = (value) => {
    const text = formatYears(value);
    const numeric = Number(text);
    if (isEnglishOutput()) {
      const unit = numeric === 1 ? "year" : "years";
      return `${text} ${unit}`;
    }
    const unit = numeric === 1 ? "ano" : "anos";
    return `${text} ${unit}`;
  };

  const formatTechShort = (techKey) => {
    const exp = profile.tech_experience ? profile.tech_experience[techKey] : null;
    if (!exp) {
      return "";
    }
    const display = techDisplay[techKey] || techKey;
    const totalLabel = formatYearLabel(exp.total_years_real);
    const professionalLabel = formatYearLabel(exp.professional_years_real);
    const prodLabel = isEnglishOutput() ? "production" : "prod";
    return `${display} ${totalLabel} total (${professionalLabel} ${prodLabel})`;
  };

  const formatTechInline = (techKey) => {
    const exp = profile.tech_experience ? profile.tech_experience[techKey] : null;
    if (!exp) {
      return "";
    }
    const display = techDisplay[techKey] || techKey;
    const totalLabel = formatYearLabel(exp.total_years_real);
    const professionalLabel = formatYearLabel(exp.professional_years_real);
    const prodLabel = isEnglishOutput() ? "production" : "prod";
    return `${display} ${totalLabel} total (${professionalLabel} ${prodLabel})`;
  };
  const keywordTechKeys = uniqueList(
    keywords
      .map((keyword) => mapKeywordToTechKey(keyword))
      .filter((key) => key && profile.tech_experience && profile.tech_experience[key])
  );

  const requiredTechsMet = [];
  for (const [techKey, status] of requirementStatus.entries()) {
    if (status.met && profile.tech_experience && profile.tech_experience[techKey]) {
      requiredTechsMet.push(techKey);
    }
  }

  const defaultCoreOrder = ["java", "spring boot", "node.js", "postgresql", "aws", "docker", "nestjs", "kubernetes"];
  const coreExperiencePriority = uniqueList(["java", ...requiredTechsMet, ...keywordTechKeys, ...defaultCoreOrder]);
  const coreExperienceTechs = coreExperiencePriority
    .filter((key) => profile.tech_experience && profile.tech_experience[key])
    .slice(0, 5);

  const keywordPool = uniqueList([...coreKeywords, ...secondaryKeywords]);
  const summaryBudgetMin = 5;
  const summaryBudgetMax = 7;
  const summaryBlocked = new Set(["git"]);
  const summaryJobKeywords = uniqueList(supportedKeywords.map((keyword) => normalizeKeywordDisplay(keyword)))
    .filter((keyword) => keyword && !summaryBlocked.has(keyword.toLowerCase()))
    .filter((keyword) => isKeywordSupported(keyword, profileKeywordSet));
  const summaryFallbackPool = uniqueList([...keywordPool, ...fallbackKeywords].map((keyword) => normalizeKeywordDisplay(keyword)))
    .filter((keyword) => keyword && !summaryBlocked.has(keyword.toLowerCase()))
    .filter((keyword) => isKeywordSupported(keyword, profileKeywordSet));
  const summaryPool = uniqueList([...summaryJobKeywords, ...summaryFallbackPool]);
  const summaryJobSet = new Set(summaryJobKeywords.map((keyword) => keyword.toLowerCase()));

  const pickJobOrSupported = (options) => {
    for (const option of options) {
      const display = normalizeKeywordDisplay(option);
      if (display && summaryJobSet.has(display.toLowerCase())) {
        return display;
      }
    }
    for (const option of options) {
      const display = normalizeKeywordDisplay(option);
      if (display && isKeywordSupported(display, profileKeywordSet)) {
        return display;
      }
    }
    return "";
  };

  const usedSummaryKeywords = new Set();
  const addSummaryKeyword = (value) => {
    const normalized = normalizeKeywordDisplay(value);
    if (!normalized) {
      return "";
    }
    const key = normalized.toLowerCase();
    if (usedSummaryKeywords.has(key)) {
      return "";
    }
    usedSummaryKeywords.add(key);
    return formatKeywordForOutput(normalized);
  };

  const languageKeyword = addSummaryKeyword(pickJobOrSupported(["Java", "TypeScript", "JavaScript"]));
  const apiKeyword = addSummaryKeyword(pickJobOrSupported(["APIs REST"]));
  const frameworkKeyword = addSummaryKeyword(pickJobOrSupported(["Spring Boot", "Node.js", "NestJS"]));
  const databaseKeyword = addSummaryKeyword(pickJobOrSupported(["PostgreSQL", "MySQL"]));
  const docsKeyword = addSummaryKeyword(pickJobOrSupported(["Swagger/OpenAPI", "OpenAPI/Springdoc"]));
  const devopsKeyword = addSummaryKeyword(pickJobOrSupported(["Docker", "AWS", "Kubernetes"]));

  const pickExtraKeyword = () => {
    for (const keyword of summaryPool) {
      const key = keyword.toLowerCase();
      if (!usedSummaryKeywords.has(key)) {
        usedSummaryKeywords.add(key);
        return formatKeywordForOutput(keyword);
      }
    }
    return "";
  };

  const sentence1Stack = [languageKeyword, apiKeyword].filter(Boolean);
  const sentence2Stack = [frameworkKeyword, databaseKeyword].filter(Boolean);
  const sentence3Stack = [docsKeyword, devopsKeyword].filter(Boolean);

  while (usedSummaryKeywords.size < summaryBudgetMin && usedSummaryKeywords.size < summaryBudgetMax) {
    if (sentence1Stack.length < 2) {
      const extra = pickExtraKeyword();
      if (extra) {
        sentence1Stack.push(extra);
      } else {
        break;
      }
      continue;
    }
    if (sentence2Stack.length < 2) {
      const extra = pickExtraKeyword();
      if (extra) {
        sentence2Stack.push(extra);
      } else {
        break;
      }
      continue;
    }
    if (sentence3Stack.length < 2) {
      const extra = pickExtraKeyword();
      if (extra) {
        sentence3Stack.push(extra);
      } else {
        break;
      }
      continue;
    }
    break;
  }

  const buildSentence1Core = () => {
    const [first, second] = sentence1Stack;
    if (first && second) {
      return isEnglishOutput()
        ? `Develop backend services in ${first} for ${second}`
        : `Desenvolvo servicos back-end em ${first} para ${second}`;
    }
    if (first) {
      return isEnglishOutput() ? `Develop backend services in ${first}` : `Desenvolvo servicos back-end em ${first}`;
    }
    if (second) {
      return isEnglishOutput() ? `Develop backend services for ${second}` : `Desenvolvo servicos back-end para ${second}`;
    }
    return isEnglishOutput() ? "Develop backend services" : "Desenvolvo servicos back-end";
  };

  const buildSentence2Core = () => {
    const [first, second] = sentence2Stack;
    if (first && second) {
      return isEnglishOutput()
        ? `Evolve solutions with ${first} and ${second}`
        : `Evoluo solucoes com ${first} e ${second}`;
    }
    if (first) {
      return isEnglishOutput() ? `Evolve solutions with ${first}` : `Evoluo solucoes com ${first}`;
    }
    if (second) {
      return isEnglishOutput() ? `Evolve solutions with ${second}` : `Evoluo solucoes com ${second}`;
    }
    return isEnglishOutput() ? "Evolve solutions" : "Evoluo solucoes";
  };

  const buildSentence3Core = () => {
    const [first, second] = sentence3Stack;
    if (first && second) {
      return isEnglishOutput()
        ? `Deliver releases with ${first} and ${second}`
        : `Entrego releases com ${first} e ${second}`;
    }
    if (first) {
      return isEnglishOutput() ? `Deliver releases with ${first}` : `Entrego releases com ${first}`;
    }
    if (second) {
      return isEnglishOutput() ? `Deliver releases with ${second}` : `Entrego releases com ${second}`;
    }
    return isEnglishOutput() ? "Deliver releases" : "Entrego releases";
  };

  const sentence1 = normalizeSentence(
    isEnglishOutput()
      ? `${buildSentence1Core()}, owning delivery, stability, and continuous evolution of critical, business-aligned features`
      : `${buildSentence1Core()}, com responsabilidade por entregas, estabilidade e evolucao continua de funcionalidades criticas alinhadas ao negocio`
  );
  const sentence2 = normalizeSentence(
    isEnglishOutput()
      ? `${buildSentence2Core()}, automating tests, code review, and integration patterns to raise quality, performance, maintainability, and technical clarity`
      : `${buildSentence2Core()}, automatizando testes, revisao de codigo e padroes de integracao para elevar qualidade, performance, manutencao e clareza tecnica`
  );
  let sentence3 = normalizeSentence(
    isEnglishOutput()
      ? `${buildSentence3Core()}, reinforcing production predictability, consistent integrations, and delivery in short cycles`
      : `${buildSentence3Core()}, reforcando previsibilidade em producao, integracoes consistentes e cumprimento de prazos em ciclos curtos`
  );

  const countWords = (text) => normalizeSpace(text).split(/\s+/).filter(Boolean).length;
  let summaryText = [sentence1, sentence2, sentence3].filter(Boolean).join(" ");
  if (countWords(summaryText) < 65) {
    sentence3 = normalizeSentence(
      isEnglishOutput()
        ? `${buildSentence3Core()}, reinforcing production predictability, consistent integrations, and delivery in short cycles with disciplined execution and close collaboration with the team`
        : `${buildSentence3Core()}, reforcando previsibilidade em producao, integracoes consistentes e cumprimento de prazos em ciclos curtos, com disciplina tecnica e colaboracao constante com o time`
    );
    summaryText = [sentence1, sentence2, sentence3].filter(Boolean).join(" ");
  }
  const summaryHtml = escapeHtml(summaryText);

  const coreExperienceLine = coreExperienceTechs
    .map((techKey) => formatTechShort(techKey))
    .filter(Boolean)
    .join("; ");

  const roleDescription = summaryText;
  const jobKeywordsCsv = keywords.map((keyword) => formatKeywordForOutput(keyword)).join(", ");

  const skillsPoolSet = new Set(keywordPool.map((keyword) => keyword.toLowerCase()));
  const buildSkillsHtml = () => {
    const lines = [];
    const skillsBudgetMin = 10;
    const skillsBudgetMax = 14;
    const groupSelections = [];
    for (const entry of profile.skillsBase || []) {
      const parts = entry.split(":");
      if (parts.length < 2) {
        continue;
      }
      const label = localizeSkillLabel(normalizeSpace(parts[0]));
      const items = parts
        .slice(1)
        .join(":")
        .split(",")
        .map((item) => normalizeSpace(item))
        .filter(Boolean);
      groupSelections.push({ label, items, selected: [] });
    }

    let skillsCount = 0;
    const usedSkills = new Set();
    const addSkill = (group, item) => {
      const key = item.toLowerCase();
      if (usedSkills.has(key) || skillsCount >= skillsBudgetMax) {
        return;
      }
      group.selected.push(item);
      usedSkills.add(key);
      skillsCount += 1;
    };

    for (const group of groupSelections) {
      for (const item of group.items) {
        if (skillsPoolSet.has(item.toLowerCase())) {
          addSkill(group, item);
        }
      }
    }

    if (skillsCount < skillsBudgetMin) {
      for (const group of groupSelections) {
        for (const item of group.items) {
          if (skillsCount >= skillsBudgetMin) {
            break;
          }
          addSkill(group, item);
        }
      }
    }

    for (const group of groupSelections) {
      if (group.selected.length) {
        const formattedItems = group.selected.map((item) => formatKeywordForOutput(item));
        lines.push(`<li><strong>${escapeHtml(group.label)}:</strong> ${escapeHtml(formattedItems.join(", "))}</li>`);
      }
    }

    if (profile.certifications && profile.certifications.length) {
      const certLabel = localizeSkillLabel("Certificacoes");
      const certItems = profile.certifications.map((item) => localizeText(item));
      lines.push(`<li><strong>${escapeHtml(certLabel)}:</strong> ${escapeHtml(certItems.join(", "))}</li>`);
    }
    return lines.join("\n          ");
  };

  const experiencePlainBullets = [];
  const experienceBulletGroups = [];
  const buildExperienceHtml = () => {
    const qualityStrongPattern =
      /test|postman|junit|mockito|jacoco|document|openapi|swagger|padron|arquitet|resilien|valid/i;
    const qualityFallbackPattern = /erro|falha|logs?|monitor|cobertura|pipeline|deploy|build|ci\/cd/i;
    const buildXyzBullet = (baseText, keyword, fallbackKeyword, usedKeywords) => {
      const base = normalizeSpace(baseText);
      if (!base) {
        return "";
      }
      const actionPhrase = buildActionPhrase(base);
      if (!actionPhrase) {
        return "";
      }
      const measurePhrase = buildMeasurePhrase(base) || buildFallbackMeasure(base);
      const impactPhrase = buildImpactPhrase(base);
      let text = normalizeSpace(`${actionPhrase}, ${measurePhrase}, ${impactPhrase}.`);
      const localUsed = usedKeywords || new Set();
      const baseKeywords = findKeywordsInText(text, keywordPriority);
      baseKeywords.forEach((item) => localUsed.add(item.toLowerCase()));
      const maxKeywordsPerBullet = 2;
      const applyKeyword = (value) => {
        const candidate = pickKeywordVariant(value, localUsed);
        if (!candidate) {
          return;
        }
        if (candidate.toLowerCase() === "git") {
          return;
        }
        if (countKeywordsInText(text, keywordPriority) < maxKeywordsPerBullet) {
          text = injectKeyword(text, candidate);
          localUsed.add(candidate.toLowerCase());
        }
      };

      applyKeyword(keyword);
      applyKeyword(fallbackKeyword);
      return text;
    };

    return (profile.experience || [])
      .map((job) => {
        const jobTech = (job.tech || []).map((item) => item.toLowerCase());
        const jobKeywordMatches = keywordPriority.filter((keyword) => {
          const lower = keyword.toLowerCase();
          return jobTech.some((tech) => tech === lower || tech.includes(lower) || lower.includes(tech));
        });
        const jobKeywordMatchesForBullets = jobKeywordMatches.filter((keyword) => keyword.toLowerCase() !== "git");
        const jobCoreMatches = coreKeywords.filter((keyword) =>
          jobKeywordMatchesForBullets.some((match) => match.toLowerCase() === keyword.toLowerCase())
        );
        const jobSecondaryMatches = secondaryKeywords.filter((keyword) =>
          jobKeywordMatchesForBullets.some((match) => match.toLowerCase() === keyword.toLowerCase())
        );
        const primaryKeyword = jobCoreMatches[0] || jobKeywordMatchesForBullets[0] || "";
        const secondaryKeyword =
          jobSecondaryMatches.find((keyword) => keyword.toLowerCase() !== primaryKeyword.toLowerCase()) ||
          jobCoreMatches.find((keyword) => keyword.toLowerCase() !== primaryKeyword.toLowerCase()) ||
          "";

        const jobBullets = (job.bullets || []).map((bullet) => normalizeSpace(bullet)).filter(Boolean);
        const primaryBase =
          jobBullets.find((bullet) => extractNumbers(bullet).length) || jobBullets[0] || "";
        const secondaryCandidates = jobBullets.filter((bullet) => bullet !== primaryBase);
        const secondaryFiltered = primaryKeyword
          ? secondaryCandidates.filter((bullet) => !keywordRegex(primaryKeyword).test(bullet))
          : secondaryCandidates;
        let secondaryBase =
          secondaryFiltered.find((bullet) => qualityStrongPattern.test(bullet)) ||
          secondaryCandidates.find((bullet) => qualityStrongPattern.test(bullet)) ||
          secondaryFiltered.find((bullet) => qualityFallbackPattern.test(bullet)) ||
          secondaryCandidates.find((bullet) => qualityFallbackPattern.test(bullet)) ||
          secondaryFiltered[0] ||
          secondaryCandidates[0] ||
          "";

        if (secondaryBase && similarity(primaryBase, secondaryBase) > 0.75) {
          const alternative = (secondaryFiltered.length ? secondaryFiltered : secondaryCandidates).find(
            (bullet) => bullet !== secondaryBase && similarity(primaryBase, bullet) < 0.6
          );
          if (alternative) {
            secondaryBase = alternative;
          }
        }

        const usedJobKeywords = new Set();
        let bullet1 = buildXyzBullet(primaryBase, primaryKeyword, "", usedJobKeywords);
        if (!bullet1 && secondaryBase) {
          bullet1 = buildXyzBullet(secondaryBase, primaryKeyword, "", usedJobKeywords);
        }
        let bullet2 = buildXyzBullet(secondaryBase, secondaryKeyword, "", usedJobKeywords);
        if (!bullet2) {
          const alternative = secondaryCandidates.find((bullet) => bullet !== secondaryBase);
          if (alternative) {
            bullet2 = buildXyzBullet(alternative, secondaryKeyword, "", usedJobKeywords);
          }
        }

        if (bullet2 && similarity(bullet1, bullet2) > 0.75) {
          const alternative = secondaryCandidates.find(
            (bullet) => bullet !== secondaryBase && similarity(primaryBase, bullet) < 0.6
          );
          if (alternative) {
            bullet2 = buildXyzBullet(alternative, secondaryKeyword, "", usedJobKeywords);
          }
        }

        const bulletItems = [bullet1, bullet2].filter(Boolean);
        const localizedBullets = bulletItems.map((bullet) => localizeText(bullet));
        localizedBullets.forEach((bullet) => experiencePlainBullets.push(bullet));
        experienceBulletGroups.push(localizedBullets);
        const bullets = localizedBullets.map((bullet) => `<li>${escapeHtml(bullet)}</li>`);

        const roleText = localizeText(job.role);
        const typeText = localizeText(job.type);
        const datesText = translateDateText(job.dates);
        const companyLine = `${job.company} - ${typeText}`;
        return `
        <div class="job">
          <div class="job-header">
            <div class="job-left">
              <p class="job-role">${escapeHtml(roleText)}</p>
              <p class="job-company">${escapeHtml(companyLine)}</p>
            </div>
            <p class="job-dates">${escapeHtml(datesText)}</p>
          </div>
          <ul>
            ${bullets.join("\n            ")}
          </ul>
        </div>`;
      })
      .join("");
  };

  const buildEducationHtml = () => {
    return (profile.education || [])
      .map((item) => {
        const details = [item.course, item.school].filter(Boolean).join(", ");
        const localizedDetails = localizeText(details);
        const notes = item.notes && item.notes.length ? ` | ${item.notes.map((note) => localizeText(note)).join("; ")}` : "";
        const datesText = translateDateText(item.dates);
        return `<p class="education">${escapeHtml(`${localizedDetails} | ${datesText}${notes}`)}</p>`;
      })
      .join("\n        ");
  };

  const buildProjectsHtml = () => {
    return (profile.projects || [])
      .map((project) => {
        const bullets = (project.bullets || [])
          .map((bullet) => `<p>${escapeHtml(localizeText(bullet))}</p>`)
          .join("\n          ");
        const linkLabel = isEnglishOutput() ? "Link" : "Link";
        const links = (project.links || [])
          .map((link) => `<p>${linkLabel}: ${escapeHtml(link)}</p>`)
          .join("\n          ");
        return `
        <div class="project">
          <p class="project-title">${escapeHtml(project.name)}</p>
          ${bullets}
          ${links}
        </div>`;
      })
      .join("");
  };

  const titleKeywords = uniqueList([...coreKeywords, ...secondaryKeywords]).filter(
    (keyword) => profileKeywordSet.has(keyword.toLowerCase()) || mapKeywordToTechKey(keyword)
  );
  const defaultTitleStackItems = ["Java", "Spring Boot", "Node.js", "APIs REST", "PostgreSQL", "AWS"];
  const titleStack = titleKeywords.length
    ? titleKeywords
        .slice(0, 6)
        .map((keyword) => formatKeywordForOutput(keyword))
        .join(" | ")
    : defaultTitleStackItems.map((keyword) => formatKeywordForOutput(keyword)).join(" | ");

  const contactLine = [
    profile.email,
    profile.phone,
    profile.links?.linkedin,
    profile.links?.github,
    localizeText(profile.location)
  ]
    .filter(Boolean)
    .join(" | ");

  const coreExperienceDisplay = escapeHtml(coreExperienceLine).replace(/; /g, ";\n        ");
  const coreExperienceLabel = isEnglishOutput() ? "Core Experience" : "Experiencia Principal";
  const coreExperienceHtml = coreExperienceLine
    ? `<p class="core-experience">${coreExperienceLabel}: ${coreExperienceDisplay}</p>`
    : "";
  const htmlLang = isEnglishOutput() ? "en" : "pt-BR";
  const categoryLabel = isEnglishOutput() ? "resume" : "curriculo";
  const sectionLabels = isEnglishOutput()
    ? {
        summary: "PROFESSIONAL SUMMARY",
        skills: "TECHNICAL SKILLS",
        experience: "PROFESSIONAL EXPERIENCE",
        education: "EDUCATION",
        projects: "PROJECTS"
      }
    : {
        summary: "RESUMO PROFISSIONAL",
        skills: "COMPETENCIAS TECNICAS",
        experience: "EXPERIENCIA PROFISSIONAL",
        education: "FORMACAO ACADEMICA",
        projects: "PROJETOS"
      };

  const html = `<!doctype html>
<html lang="${htmlLang}">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(profile.name)} - ${escapeHtml(roleTitle)}</title>
    <meta name="author" content="${escapeHtml(profile.name)}">
    <meta name="description" content="${escapeHtml(roleDescription)}">
    <meta name="keywords" content="${escapeHtml(jobKeywordsCsv)}">
    <meta name="DC.title" content="${escapeHtml(roleTitle)}">
    <meta name="DC.creator" content="${escapeHtml(profile.name)}">
    <meta name="CP.keyword" content="${escapeHtml(jobKeywordsCsv)}">
    <meta name="CP.description" content="${escapeHtml(roleDescription)}">
    <meta name="CP.category" content="${escapeHtml(categoryLabel)}">
    <link rel="stylesheet" href="styles.css">
  </head>
  <body>
    <div class="page">
      <header class="header">
        <h1>${escapeHtml(profile.name)}</h1>
        <p class="title">${escapeHtml(roleTitle)} | ${escapeHtml(titleStack)}</p>
        <p class="contact">${escapeHtml(contactLine)}</p>
      </header>
      ${coreExperienceHtml}
      <section class="section">
        <h2>${sectionLabels.summary}</h2>
        <p>${summaryHtml}</p>
      </section>

      <section class="section">
        <h2>${sectionLabels.skills}</h2>
        <ul class="skills-list">
          ${buildSkillsHtml()}
        </ul>
      </section>

      <section class="section">
        <h2>${sectionLabels.experience}</h2>
        ${buildExperienceHtml()}
      </section>

      <section class="section">
        <h2>${sectionLabels.education}</h2>
        ${buildEducationHtml()}
      </section>

      <section class="section">
        <h2>${sectionLabels.projects}</h2>
        ${buildProjectsHtml()}
      </section>
    </div>
  </body>
</html>`;

  const htmlTextNormalized = normalizeSpace(html.replace(/<[^>]+>/g, " "));
  const jobTextLines = jobText
    .split("\n")
    .map((line) => normalizeSpace(line))
    .filter(
      (line) =>
        line.length >= 60 &&
        !line.startsWith("#") &&
        !/^(title|company|location|seniority|source)\b/i.test(line)
    );
  const jobTextLeakDetected =
    /(estamos em busca|we are looking for|looking for a|we're looking for|hiring)/i.test(htmlTextNormalized) ||
    jobTextLines.some((line) => htmlTextNormalized.toLowerCase().includes(line.toLowerCase()));

  fs.mkdirSync(resumeDir, { recursive: true });
  const optimizedPath = path.join(resumeDir, "optimized.html");
  fs.writeFileSync(optimizedPath, html, "utf8");

  const outputBaseName = isEnglishOutput() ? "curriculo ENG" : "curriculo";
  const pdfPath = path.join(resumeDir, `${outputBaseName}.pdf`);
  const docxPath = path.join(resumeDir, `${outputBaseName}.docx`);
  if (!noExport) {
    const exportScript = path.join(rootDir, "scripts", "export-pdf.mjs");
    const exportResult = spawnSync(process.execPath, [exportScript, optimizedPath, pdfPath], { stdio: "inherit" });
    if (exportResult.error) {
      console.log(`PDF export failed: ${exportResult.error.message}`);
    }

    const metaScript = path.join(rootDir, "scripts", "set-pdf-meta.mjs");
    spawnSync(process.execPath, [metaScript, pdfPath, profile.name, roleTitle, roleDescription, jobKeywordsCsv, categoryLabel], {
      stdio: "inherit"
    });

    const docxScript = path.join(rootDir, "scripts", "export-docx.mjs");
    spawnSync(process.execPath, [docxScript, optimizedPath, docxPath], { stdio: "inherit" });
  } else {
    console.log("export_skipped: --no-export");
  }

  const yearsDetected = [];
  const gaps = [];
  if (requirementsRaw.length) {
    console.log("Requisitos de anos detectados:");
    for (const req of requirementsRaw) {
      if (!req.techKey) {
        yearsDetected.push(`${req.years} anos (tecnologia nao mapeada)`);
        console.log(`- ${req.years} anos (tecnologia nao mapeada)`);
        continue;
      }
      const status = requirementStatus.get(req.techKey);
      if (!status || status.missing) {
        yearsDetected.push(`${techDisplay[req.techKey] || req.techKey}: ${req.years} anos`);
        gaps.push(`${techDisplay[req.techKey] || req.techKey} ${req.years} anos`);
        console.log(`- ${techDisplay[req.techKey] || req.techKey}: ${req.years} anos (GAP)`);
        continue;
      }
      const total = formatYears(status.total);
      const professional = formatYears(status.professional);
      const label = status.met ? "OK" : "GAP";
      yearsDetected.push(`${techDisplay[req.techKey] || req.techKey}: ${req.years} anos`);
      if (!status.met) {
        gaps.push(`${techDisplay[req.techKey] || req.techKey} ${req.years} anos`);
      }
      console.log(
        `- ${techDisplay[req.techKey] || req.techKey}: ${req.years} anos requisitado | total ${total} anos | producao ${professional} anos (${label})`
      );
    }
  } else {
    console.log("Requisitos de anos detectados: nenhum.");
  }

  const matchedKeywords = rawKeywords.filter((keyword) => isKeywordSupported(keyword, profileKeywordSet));
  const missingKeywords = missingKeywordGaps;
  const allGaps = uniqueList([...missingKeywords, ...gaps]);

  console.log(`matched_keywords: ${matchedKeywords.length ? matchedKeywords.join(", ") : "nenhum"}`);
  console.log(`missing_keywords: ${missingKeywords.length ? missingKeywords.join(", ") : "nenhum"}`);
  console.log(`gaps_keywords: ${missingKeywords.length ? missingKeywords.join(", ") : "nenhum"}`);
  console.log(`years_requirements_detected: ${yearsDetected.length ? yearsDetected.join("; ") : "nenhum"}`);
  console.log(`gaps: ${allGaps.length ? allGaps.join("; ") : "nenhum"}`);

  console.log(`optimized.html: ${optimizedPath}`);
  console.log(`pdf_output: ${pdfPath}`);
  console.log(`docx_output: ${docxPath}`);

  if (!noExport) {
    console.log("PDF metadata:");
    console.log(`Title: ${profile.name} - ${roleTitle}`);
    console.log(`Author: ${profile.name}`);
    console.log(`Subject: ${roleDescription}`);
    console.log(`Keywords: ${jobKeywordsCsv}`);
    console.log(`Category: ${categoryLabel}`);
  } else {
    console.log("pdf_metadata_skipped: --no-export");
  }

  const priorityKeywords = keywordPriority.slice(0, 10);
  const summaryPlain = summaryText;
  const experienceHeaders = (profile.experience || [])
    .map((job) => {
      const roleText = localizeText(job.role);
      const datesText = translateDateText(job.dates);
      return `${roleText} ${job.company} ${datesText}`;
    })
    .join(" ");
  const titlePlain = `${roleTitle} ${titleStack} ${coreExperienceLine} ${experienceHeaders}`;
  const experiencePlain = experiencePlainBullets.join(" ");
  const skillsPlain = `${coreExperienceLine} ${keywordPool.map((keyword) => formatKeywordForOutput(keyword)).join(" ")} ${localizeText((profile.skillsBase || []).join(" "))}`;
  const mediumText = `${experiencePlain} ${skillsPlain}`;
  const summaryCount = countKeywordsInText(summaryPlain, priorityKeywords);
  const titleCount = countKeywordsInText(titlePlain, priorityKeywords);
  const mediumCount = countKeywordsInText(mediumText, priorityKeywords);
  const relevanceScore = summaryCount * 3 + titleCount * 2 + mediumCount;
  console.log(
    `relevance_score: ${relevanceScore} (summary ${summaryCount}*3, title ${titleCount}*2, skills/experience ${mediumCount}*1)`
  );

  const lintWarnings = [];
  const pushWarning = (warning) => {
    if (!lintWarnings.includes(warning)) {
      lintWarnings.push(warning);
    }
  };

  const summaryKeywordCount = countKeywordsInText(summaryText, keywordPriority);
  if (summaryKeywordCount > summaryBudgetMax) {
    pushWarning("summary keyword overflow");
  }
  if (!roleTitleValid && roleCandidate) {
    pushWarning("role_title too long / invalid");
  }
  if (jobTextLeakDetected) {
    pushWarning("job text copied from posting detected");
  }

  const checkSentence = (sentence) => {
    const matches = findKeywordsInText(sentence, keywordPriority);
    const lowered = matches.map((keyword) => keyword.toLowerCase());
    const unique = new Set(lowered);
    if (unique.size !== lowered.length) {
      pushWarning("repeated keyword in same sentence");
    }
    if (unique.size > 2) {
      pushWarning("more than 2 technologies in a sentence");
    }
  };

  splitIntoSentences(summaryText).forEach((sentence) => checkSentence(sentence));

  for (const group of experienceBulletGroups) {
    for (const bullet of group) {
      checkSentence(bullet);
    }
    if (group.length >= 2 && similarity(group[0], group[1]) > 0.75) {
      pushWarning("bullet duplicated or too similar");
    }
  }

  const topKeywords = (rawKeywords.length ? rawKeywords : keywords).slice(0, 15);
  console.log(`role_title: ${roleTitle}`);
  console.log(`Top 15 keywords: ${topKeywords.join(", ")}`);

  console.log("warnings:");
  if (lintWarnings.length) {
    for (const warning of lintWarnings) {
      console.log(`- ${warning}`);
    }
  } else {
    console.log("- none");
  }

  if (!noExport) {
    const exifCheck = spawnSync("exiftool", ["-ver"], { stdio: "ignore" });
    if (exifCheck.error) {
      console.log(`exiftool not found. Run: exiftool -Title -Author -Subject -Keywords -Category "${pdfPath}"`);
    } else {
      spawnSync("exiftool", ["-Title", "-Author", "-Subject", "-Keywords", "-Category", pdfPath], { stdio: "inherit" });
    }
  }

  if (company) {
    console.log(`company_detected: ${company}`);
  }
};

run().catch((error) => {
  console.error(error?.message || error);
  process.exit(1);
});


