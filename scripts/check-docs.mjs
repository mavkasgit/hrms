#!/usr/bin/env node
// Держит карту защит честной: набор шагов между маркерами docs/quality/gates.md
// совпадает со STEPS, у шага есть доказательство (или осознанный exempt),
// а для harness — каждый документ области есть в docs/INDEX.md.
// Правила — harness/rules/quality-gates.md §3–§5.
//
// Отличия проекта задаёт gate.config.json в scripts/; шаг ничего не правит.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const FRESH_DAYS = 180;
const DAY_MS = 86_400_000;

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
  if (!found) throw new Error("gate.config.json не найден");
  const config = JSON.parse(fs.readFileSync(found, "utf8"));
  const root = findRepoRoot(path.dirname(found));
  if (!root) throw new Error(`корень репозитория не найден для ${found}`);
  return { config, root };
}

async function loadSteps(config, root) {
  const rel = config.stepsModule || ["scripts", "gate.mjs"].join("/");
  const abs = path.join(root, rel);
  const mod = await import(pathToFileURL(abs).href);
  if (!Array.isArray(mod.STEPS)) throw new Error(`${rel}: нет экспорта STEPS`);
  return mod.STEPS;
}

function isValidDate(value) {
  if (typeof value !== "string" || !DATE_RE.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

function isFuture(value) {
  return Date.parse(`${value}T00:00:00Z`) > Date.now();
}

function isStale(value) {
  return Date.now() - Date.parse(`${value}T00:00:00Z`) > FRESH_DAYS * DAY_MS;
}

function isPast(value) {
  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Date.parse(`${value}T00:00:00Z`) < today;
}

function reportOk(message) {
  console.log(`docs-sync: ok — ${message}`);
}

function reportFail(message) {
  console.error(`docs-sync: ${message}`);
}

/** Таблица между маркерами: колонки определяются по заголовку. */
function parseDoc(text, start, end, errors) {
  const a = text.indexOf(start);
  const b = text.indexOf(end);
  if (a === -1 || b === -1 || b < a) {
    errors.push(`gates: не найдены маркеры ${start} … ${end}`);
    return { rows: new Map(), columns: {} };
  }
  const block = text.slice(a + start.length, b);
  const lines = block.split(/\r?\n/);
  const headerIndex = lines.findIndex((line) => /^\s*\|/.test(line) && /Шаг/.test(line));
  if (headerIndex === -1) {
    errors.push("gates: в блоке шагов нет строки заголовка таблицы");
    return { rows: new Map(), columns: {} };
  }
  const header = lines[headerIndex]
    .split("|")
    .slice(1, -1)
    .map((cell) => cell.trim());
  const columns = {
    name: header.findIndex((cell) => /Шаг/.test(cell)),
    tier: header.findIndex((cell) => /Ярус/.test(cell)),
    also: header.findIndex((cell) => /Где ещё/.test(cell)),
    proof: header.findIndex((cell) => /Доказано|Красный ход/.test(cell)),
  };
  const rows = new Map();
  for (const line of lines.slice(headerIndex + 1)) {
    if (!/^\s*\|/.test(line)) continue;
    const cells = line
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    const rawName = cells[columns.name] ?? "";
    const match = /^`([^`]+)`$/.exec(rawName);
    if (!match) continue;
    const name = match[1];
    if (rows.has(name)) errors.push(`gates: шаг \`${name}\` описан дважды`);
    rows.set(name, {
      tier: (cells[columns.tier] ?? "").trim(),
      also: columns.also === -1 ? "" : (cells[columns.also] ?? "").trim(),
      proof: columns.proof === -1 ? "" : (cells[columns.proof] ?? "").trim().replace(/`/g, ""),
    });
  }
  return { rows, columns };
}

function readProofs(file, rel, errors, warns) {
  const empty = { proven: new Map(), exempt: new Map() };
  if (!fs.existsSync(file)) {
    errors.push(`${rel} отсутствует — доказательств нет ни у одного шага`);
    return empty;
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    errors.push(`${rel} не парсится: ${error.message}`);
    return empty;
  }
  const proofs = Array.isArray(parsed) ? parsed : parsed?.steps;
  if (!Array.isArray(proofs)) {
    errors.push(`${rel}: ожидается массив записей или объект { steps, exempt }`);
    return empty;
  }
  const exemptList = Array.isArray(parsed?.exempt) ? parsed.exempt : [];

  const proven = new Map();
  for (const proof of proofs) {
    if (typeof proof?.step !== "string" || proof.step.trim() === "") {
      errors.push(`${rel}: запись без step`);
      continue;
    }
    if (!isValidDate(proof.reviewed) || isFuture(proof.reviewed)) {
      errors.push(`${rel}: у \`${proof.step}\` reviewed должен быть реальной датой не в будущем`);
    } else if (isStale(proof.reviewed)) {
      warns.push(
        `\`${proof.step}\`: доказательство не пересматривали ${FRESH_DAYS}+ дней (${proof.reviewed})`,
      );
    }
    if (proven.has(proof.step)) errors.push(`${rel}: шаг \`${proof.step}\` доказан дважды`);
    proven.set(proof.step, proof);
  }

  const exempt = new Map();
  for (const entry of exemptList) {
    if (typeof entry?.step !== "string" || entry.step.trim() === "") {
      errors.push(`${rel}: exempt без step`);
      continue;
    }
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
      errors.push(`${rel}: exempt \`${entry.step}\` без reason`);
    }
    if (!isValidDate(entry.reviewed) || isFuture(entry.reviewed)) {
      errors.push(
        `${rel}: exempt \`${entry.step}\`: reviewed должен быть реальной датой не в будущем`,
      );
    } else if (isStale(entry.reviewed)) {
      warns.push(`exempt \`${entry.step}\`: обзор старше ${FRESH_DAYS} дней (${entry.reviewed})`);
    }
    if (!isValidDate(entry.expires)) {
      errors.push(`${rel}: exempt \`${entry.step}\`: expires должен быть YYYY-MM-DD`);
    } else if (isPast(entry.expires)) {
      errors.push(`${rel}: exempt \`${entry.step}\`: срок истёк ${entry.expires}`);
    }
    if (exempt.has(entry.step)) errors.push(`${rel}: \`${entry.step}\` в exempt дважды`);
    exempt.set(entry.step, entry);
  }
  return { proven, exempt };
}

function parseHookSteps(text, errors) {
  const start = text.indexOf("local staged = new Mapping");
  const end = text.indexOf("\nhooks {", start);
  if (start === -1 || end === -1) {
    errors.push("hk.pkl: не найден блок `local staged = new Mapping…` до `hooks {`");
    return [];
  }
  const block = text.slice(start, end);
  return [...block.matchAll(/\["([^"]+)"\]\s*=/g)].map((match) => match[1]);
}

function expectedAlso(step) {
  const labels = [...(step.hook?.length ? ["pre-commit"] : []), ...(step.also ?? [])];
  return labels.length ? labels.join(", ") : "—";
}

function indexLinks(index) {
  const links = new Set();
  for (const match of index.matchAll(/\]\(([^)]+)\)/g)) {
    const target = match[1].split("#")[0].replace(/\\/g, "/").replace(/^\.\//, "");
    links.add(target);
  }
  return links;
}

function unregisteredDocs(root, indexFile, dirs) {
  const index = path.join(root, indexFile);
  if (!fs.existsSync(index)) return [`${indexFile} не найден`];
  const links = indexLinks(fs.readFileSync(index, "utf8"));
  const missing = [];
  for (const area of dirs) {
    const dir = path.join(root, "docs", area);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || path.extname(entry.name) !== ".md") continue;
      const rel = `${area}/${entry.name}`;
      if (links.has(rel) || links.has(`docs/${rel}`)) continue;
      missing.push(`docs/${rel}`);
    }
  }
  return missing;
}

async function main() {
  const { configPath } = parseArgs(process.argv.slice(2));
  let config;
  let root;
  let STEPS;
  try {
    ({ config, root } = loadConfig(configPath));
    STEPS = await loadSteps(config, root);
  } catch (error) {
    reportFail(error.message);
    process.exit(2);
  }

  const docs = config.docs || {};
  const gatesRel = docs.gates || "docs/quality/gates.md";
  const gatesPath = path.join(root, gatesRel);
  const start = docs.start || docs.markers?.[0] || "<!-- gate-steps:start -->";
  const end = docs.end || docs.markers?.[1] || "<!-- gate-steps:end -->";
  const errors = [];
  const warns = [];

  if (!fs.existsSync(gatesPath)) {
    reportFail(`${gatesRel} отсутствует`);
    process.exit(1);
  }
  const { rows: documented, columns } = parseDoc(
    fs.readFileSync(gatesPath, "utf8"),
    start,
    end,
    errors,
  );
  const code = new Map(STEPS.map((step) => [step.name, step]));
  const proofsMode = docs.proofs || "project";

  let proven = new Map();
  let exempt = new Map();
  if (proofsMode === "project") {
    const provenRel = docs.proven || "docs/quality/proven-checks.json";
    ({ proven, exempt } = readProofs(path.join(root, provenRel), provenRel, errors, warns));
  }

  for (const [name, step] of code) {
    const row = documented.get(name);
    if (!row) {
      errors.push(`шаг \`${name}\` (${step.tier}) есть в STEPS, но не в карте защит`);
      continue;
    }
    if (row.tier !== step.tier) {
      errors.push(`шаг \`${name}\`: ярус в карте «${row.tier}», в коде «${step.tier}»`);
    }
    if (docs.also === true && columns.also !== -1) {
      const expected = expectedAlso(step);
      if (row.also !== expected) {
        errors.push(
          `шаг \`${name}\`: колонка «Где ещё живёт» в карте «${row.also}», из STEPS «${expected}»`,
        );
      }
    }
    if (proofsMode !== "project") continue;
    const hasProof = proven.has(name);
    const hasExempt = exempt.has(name);
    if (hasProof && hasExempt) {
      errors.push(`шаг \`${name}\`: одновременно доказательство и exempt — выберите одно`);
      continue;
    }
    if (!hasProof && !hasExempt) {
      errors.push(
        `шаг \`${name}\`: нет доказательства — добавьте запись в proven-checks.json или exempt с reason, reviewed и expires`,
      );
      continue;
    }
    if (hasProof) {
      const expected = `proven-checks.json#${name}`;
      if (row.proof !== expected) {
        errors.push(
          `шаг \`${name}\`: колонка «Доказано падает» «${row.proof}», ожидается «${expected}»`,
        );
      }
    } else if (!/^exempt\b/.test(row.proof)) {
      errors.push(
        `шаг \`${name}\`: в карте «${row.proof}», а в proven-checks.json — exempt (нужно «exempt: причина»)`,
      );
    }
  }
  const ignored = new Set(Array.isArray(docs.ignore) ? docs.ignore : []);
  for (const name of documented.keys()) {
    if (!code.has(name) && !ignored.has(name)) {
      errors.push(`карта защит обещает шаг \`${name}\`, которого нет в STEPS`);
    }
  }
  if (proofsMode === "project") {
    for (const name of [...proven.keys(), ...exempt.keys()]) {
      if (!code.has(name))
        errors.push(`proven-checks.json ссылается на шаг \`${name}\`, которого нет в STEPS`);
    }
  }

  let hookCount = 0;
  if (docs.hookFile) {
    const hookPath = path.join(root, docs.hookFile);
    if (!fs.existsSync(hookPath)) {
      errors.push(`${docs.hookFile} отсутствует`);
    } else {
      const hookSteps = parseHookSteps(fs.readFileSync(hookPath, "utf8"), errors);
      hookCount = hookSteps.length;
      const claimed = new Map();
      for (const step of STEPS) {
        for (const hook of step.hook ?? []) {
          if (claimed.has(hook)) {
            errors.push(
              `hk.pkl шаг \`${hook}\` заявлен двумя шагами STEPS: ${claimed.get(hook)} и ${step.name}`,
            );
          } else claimed.set(hook, step.name);
        }
      }
      for (const hook of hookSteps) {
        if (!claimed.has(hook))
          errors.push(`hk.pkl проверяет \`${hook}\`, но ни один шаг STEPS его не заявляет`);
      }
      for (const hook of claimed.keys()) {
        if (!hookSteps.includes(hook))
          errors.push(`STEPS заявляет \`${hook}\`, но в hk.pkl его нет`);
      }
    }
  }

  if (docs.index) {
    const indexFile = docs.index.file || "docs/INDEX.md";
    const dirs = docs.index.dirs || ["machines", "remote", "stack", "agents", "quality"];
    const missing = unregisteredDocs(root, indexFile, dirs);
    if (missing.length)
      errors.push(`документы области без ссылки в ${indexFile}: ${missing.join(", ")}`);
  }

  for (const warn of warns) console.warn(`docs-sync: ! ${warn}`);
  if (errors.length) {
    for (const error of errors) reportFail(error);
    console.error("   исправьте карту защит, proven-checks.json или STEPS в гейте проекта");
    process.exit(1);
  }
  const parts = [`${code.size} шагов совпадают с картой`];
  if (proofsMode === "project")
    parts.push(`доказательства: ${proven.size} записей, ${exempt.size} exempt`);
  if (hookCount) parts.push(`${hookCount} staged-шагов сходятся с hk.pkl`);
  if (docs.index) parts.push(`документы областей — с ${docs.index.file || "docs/INDEX.md"}`);
  if (warns.length) parts.push(`${warns.length} warn`);
  reportOk(parts.join("; "));
}

main().catch((error) => {
  reportFail(error.message);
  process.exit(2);
});
