#!/usr/bin/env node
// Самопроверка проекта: физические копии канонических файлов совпадают со
// своим lock `scripts/gate-canon.json`. Соседей не читает — ловит ручную
// правку копии до коммита. Правила — harness/rules/quality-gates.md.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function parseArgs(argv) {
  let configPath = process.env.GATE_CONFIG || null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--config") configPath = argv[++i];
    else if (argv[i].startsWith("--config=")) configPath = argv[i].slice("--config=".length);
  }
  return { configPath };
}

function findRepoRoot(start) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function loadConfig(configPath) {
  const candidates = configPath
    ? [path.resolve(process.cwd(), configPath)]
    : [
        path.join(process.cwd(), "scripts", "gate.config.json"),
        path.join(process.cwd(), "scripts", "quality", "gate.config.json"),
        path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "gate.config.json"),
      ];
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (!found) throw new Error("gate.config.json не найден (ожидается gate.config.json в scripts/)");
  const config = JSON.parse(fs.readFileSync(found, "utf8"));
  const root = findRepoRoot(path.dirname(found));
  if (!root) throw new Error(`корень репозитория не найден для ${found}`);
  return { config, root };
}

export function normalize(text) {
  return text.replace(/\r\n/g, "\n");
}

export function sha256(text) {
  return crypto.createHash("sha256").update(normalize(text), "utf8").digest("hex");
}

function main() {
  const { configPath } = parseArgs(process.argv.slice(2));
  let config;
  let root;
  try {
    ({ config, root } = loadConfig(configPath));
  } catch (error) {
    console.error(`canon-check: ${error.message}`);
    process.exit(2);
  }

  const lockRel = config.lock || "scripts/gate-canon.json";
  const lockPath = path.join(root, lockRel);
  if (!fs.existsSync(lockPath)) {
    console.error(`canon-check: lock ${lockRel} отсутствует`);
    process.exit(1);
  }
  let lock;
  try {
    lock = JSON.parse(fs.readFileSync(lockPath, "utf8"));
  } catch (error) {
    console.error(`canon-check: ${lockRel} не разбирается: ${error.message}`);
    process.exit(1);
  }
  if (typeof lock.canonVersion !== "string" || !/^\d+\.\d+\.\d+$/.test(lock.canonVersion)) {
    console.error(`canon-check: ${lockRel}: canonVersion должен быть semver`);
    process.exit(1);
  }
  const files = lock.files && typeof lock.files === "object" ? lock.files : null;
  const entries = files ? Object.entries(files) : [];
  if (!entries.length) {
    console.error(`canon-check: ${lockRel}: пустой список files`);
    process.exit(1);
  }

  const problems = [];
  for (const [rel, expected] of entries) {
    const abs = path.join(root, rel);
    if (!fs.existsSync(abs)) {
      problems.push(`${rel}: файл отсутствует`);
      continue;
    }
    if (typeof expected !== "string" || !/^sha256:[0-9a-f]{64}$/.test(expected)) {
      problems.push(`${rel}: некорректный хеш в lock`);
      continue;
    }
    const actual = `sha256:${sha256(fs.readFileSync(abs, "utf8"))}`;
    if (actual !== expected)
      problems.push(`${rel}: sha256 не совпадает с lock (канонический файл изменён вручную)`);
  }

  if (problems.length) {
    for (const problem of problems) console.error(`canon-check: ${problem}`);
    console.error("   верните каноническую копию: mise run gates-sync -- --write --project <name>");
    process.exit(1);
  }
  console.log(
    `canon-check: ok — ${entries.length} канонических файлов совпадают с lock ${lock.canonVersion}`,
  );
}

const selfPath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(selfPath)) main();
