# Resume (HTML)

This project contains a print-ready resume and an ATS-optimized version.

Files
- index.html
- optimized.html
- styles.css
- post.md
- mail-template.txt
- scripts/export-pdf.mjs
- scripts/set-pdf-meta.mjs

How to edit
1) Update placeholders in index.html (NAME, TITLE, EMAIL, PHONE, LINKEDIN, GITHUB, CITY).
2) Paste the job description in post.md and extract keywords for optimized.html.
3) Fill placeholders in optimized.html:
   - {{NAME}}
   - {{ROLE_TITLE}}
   - {{JOB_KEYWORDS}}
   - {{ROLE_DESCRIPTION}}

Generate PDF
1) npm i
2) npx playwright install
3) npm run pdf:index
4) npm run pdf:ats

Optional metadata
- Install exiftool to write PDF metadata.
  Windows: choco install exiftool
  Or download exiftool and add it to PATH.
- Then run: npm run meta:ats

Notes
- The PDF scripts accept the resume/ prefix but will resolve to the local files.
- For a quick export, open index.html in a browser and print to PDF (A4).
