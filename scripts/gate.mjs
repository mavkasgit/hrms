#!/usr/bin/env node
// Тонкая обёртка гейта hrms: данные шагов — gate.steps.mjs, CLI/прогон/JSON —
// канонический движок gate-engine.mjs (ADR-023, фаза 2).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { gateEngine } from "./gate-engine.mjs";
import { STEPS } from "./gate.steps.mjs";

const { colors: c, isMainModule, runGate } = gateEngine;

export { STEPS };

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IS_WIN = process.platform === "win32";

function which(bin) {
  const result = spawnSync(IS_WIN ? "where" : "which", [bin], {
    encoding: "utf8",
    windowsHide: true,
  });
  return result.status === 0;
}

function resolvePython() {
  if (process.env.PYTHON) return process.env.PYTHON;
  const preferred = IS_WIN ? "python" : "python3";
  if (which(preferred)) return preferred;
  const fallback = IS_WIN ? "python3" : "python";
  return which(fallback) ? fallback : preferred;
}

const PYTHON = resolvePython();
const VENV_BIN = path.join(ROOT, "backend", ".venv", IS_WIN ? "Scripts" : "bin");

function stepEnv(step) {
  const env = { ...process.env, ...step.env };
  if (fs.existsSync(VENV_BIN)) {
    env.PATH = `${VENV_BIN}${path.delimiter}${env.PATH ?? env.Path ?? ""}`;
  }
  return env;
}

function toolBinary(tool) {
  return tool === "python" ? PYTHON : tool;
}

export function commandFor(step) {
  if (!step.tool) return step.command;
  const prefix = `${step.tool} `;
  return step.command.startsWith(prefix)
    ? `${toolBinary(step.tool)}${step.command.slice(step.tool.length)}`
    : step.command;
}

function prepareStep(step) {
  if (step.tool && !which(toolBinary(step.tool))) {
    return {
      missing: `${toolBinary(step.tool)} не найден в PATH (можно задать PYTHON=/путь)`,
    };
  }
  return {
    command: commandFor(step),
    cwd: path.resolve(ROOT, step.cwd || "."),
    env: stepEnv(step),
    timeout: step.timeout ?? 600_000,
    shell: true,
  };
}

function runVersion(command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", windowsHide: true });
  return (result.stdout || result.stderr || "").trim().replace(/^Python\s+/i, "");
}

function doctor() {
  console.log(c.bold("doctor"));
  for (const bin of ["node", "npm", "docker", "git"]) {
    console.log(`  ${which(bin) ? c.green("✔") : c.red("✖")} ${bin}`);
  }
  console.log(`  ${which(PYTHON) ? c.green("✔") : c.red("✖")} python (${PYTHON})`);
  for (const [name, version] of [
    ["node", process.versions.node],
    ["python", runVersion(PYTHON, ["--version"])],
  ]) {
    console.log(`  ${c.dim("·")} ${name} ${version || "?"}`);
  }
  const docs = spawnSync(process.execPath, ["scripts/check-docs.mjs"], {
    cwd: ROOT,
    encoding: "utf8",
    windowsHide: true,
  });
  console.log(`  ${docs.status === 0 ? c.green("✔") : c.red("✖")} docs-sync`);
  if (docs.status !== 0) process.exitCode = 1;
  console.log(
    c.yellow("  ! guard-tree — не шаг гейта: явное исключение до 2027-06-30 (docs/quality/gates.md §4)"),
  );
  const dirty = spawnSync("git", ["status", "--porcelain"], {
    cwd: ROOT,
    encoding: "utf8",
    windowsHide: true,
  });
  if ((dirty.stdout ?? "").trim()) {
    console.log(
      c.yellow("  ! рабочее дерево грязное — prove-checks вернёт его как было, но полный прогон лучше на чистом"),
    );
  }
}

export function main() {
  return runGate({
    root: ROOT,
    steps: STEPS,
    defaultTier: "gate",
    fastBudgetMs: 60_000,
    prepareStep,
    doctor,
    computeExit: ({ failCount, missingCount, overBudget, opts }) =>
      failCount > 0 || (opts.strict && (missingCount > 0 || overBudget)) ? 1 : 0,
  });
}

if (isMainModule(import.meta.url)) {
  main().then((code) => {
    process.exitCode = code;
  });
}
