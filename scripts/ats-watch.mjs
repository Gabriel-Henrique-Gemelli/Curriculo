import fs from "fs";
import path from "path";
import { spawn } from "child_process";

const rootDir = process.cwd();
const resumeDir = path.join(rootDir, "resume");
const postPath = path.join(resumeDir, "post.md");
const scriptPath = path.join(rootDir, "scripts", "ats-optimize.mjs");

let timer;
let running = false;

const run = () => {
  if (running) {
    return;
  }
  running = true;
  const child = spawn(process.execPath, [scriptPath, "--file", postPath, "--no-export"], { stdio: "inherit" });
  child.on("exit", () => {
    running = false;
  });
};

const schedule = () => {
  if (timer) {
    clearTimeout(timer);
  }
  timer = setTimeout(run, 250);
};

if (!fs.existsSync(postPath)) {
  console.error(`post.md not found: ${postPath}`);
  process.exit(1);
}

console.log(`watching: ${postPath}`);
run();

fs.watch(postPath, { persistent: true }, (eventType) => {
  if (eventType === "change" || eventType === "rename") {
    schedule();
  }
});

