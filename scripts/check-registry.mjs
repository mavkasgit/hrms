#!/usr/bin/env node
// Проверка реестра инструментов гейта (по умолчанию docs/quality/tools.json).
// Правила — harness/rules/quality-gates.md §8. Шаг только читает и сравнивает.
//
// Формат реестра задаёт gate.config.json в scripts/ → registry.format:
//   runs-in  — version = пин в pinned_in, runs_in = шаг/слот хука (harness, hrms, ekr);
//   manifest — schema + pin/pinned_as в манифестах (lab-shift-web).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const FRESH_DAYS = 180;
const HOOK_SLOTS = new Set(["pre-commit", "pre-push", "commit-msg", "prove-checks"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseArgs(argv) {
  let configPath = process.env.GATE_CONFIG || null;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--config") configPath = argv[++i];
    else if (argv[i].startsWith("--config=")) configPath = argv[i].slice("--config=".length);
    else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log("usage: node scripts/check-registry.mjs [--config <path>]");
      process.exit(0);
    }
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
  const mod = await import(pathToFileURL(path.join(root, rel)).href);
  if (!Array.isArray(mod.STEPS)) throw new Error(`${rel}: нет экспорта STEPS`);
  return mod.STEPS;
}

function reportOk(message) {
  console.log(`registry-check: ok — ${message}`);
}

function reportFail(message) {
  console.error(`registry-check: ${message}`);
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
  return Date.now() - Date.parse(`${value}T00:00:00Z`) > FRESH_DAYS * 86_400_000;
}

function tomlPins(text) {
  const pins = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*#/.test(line)) continue;
    const match = line.match(/^\s*"?([A-Za-z0-9_.:@/-]+)"?\s*=\s*"([^"]+)"/);
    if (match) pins.set(match[1], match[2]);
  }
  return pins;
}

function jsonPins(file) {
  const data = JSON.parse(fs.readFileSync(file, "utf8"));
  const pins = new Map();
  for (const key of ["dependencies", "devDependencies", "optionalDependencies"]) {
    for (const [name, version] of Object.entries(data[key] ?? {})) pins.set(name, version);
  }
  for (const [name, version] of Object.entries(data.engines ?? {})) pins.set(name, version);
  return pins;
}

// ---------- формат manifest (lab-shift-web) ----------

function typeOf(value) {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  if (Number.isInteger(value)) return "integer";
  return typeof value;
}

function validateSchema(schema, value, at = "$") {
  const errors = [];
  if (!schema || typeof schema !== "object") return errors;
  if (schema.type) {
    const actual = typeOf(value);
    const expected = schema.type === "number" ? ["number", "integer"] : [schema.type];
    if (!expected.includes(actual)) {
      errors.push(`${at}: ожидался ${schema.type}, получен ${actual}`);
      return errors;
    }
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(
      `${at}: допустимые значения ${schema.enum.join(", ")}, получено ${JSON.stringify(value)}`,
    );
  }
  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${at}: строка короче ${schema.minLength}`);
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${at}: не соответствует ${schema.pattern}`);
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${at}: нужно минимум ${schema.minItems} элементов`);
    }
    if (schema.items) {
      value.forEach((item, index) =>
        errors.push(...validateSchema(schema.items, item, `${at}[${index}]`)),
      );
    }
  }
  if (typeOf(value) === "object") {
    for (const key of schema.required ?? []) {
      if (!(key in value)) errors.push(`${at}: отсутствует поле «${key}»`);
    }
    const props = schema.properties ?? {};
    for (const [key, child] of Object.entries(value)) {
      if (props[key]) errors.push(...validateSchema(props[key], child, `${at}.${key}`));
      else if (schema.additionalProperties === false) errors.push(`${at}: лишнее поле «${key}»`);
    }
  }
  return errors;
}

const NPM_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];
const REQUIREMENT =
  /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(?:\[[^\]]*\])?\s*(===|==|~=|>=|<=|>|<|!=)\s*([^;#\s]+)/;

function readPins(root, pinnedIn) {
  const text = fs.readFileSync(path.join(root, pinnedIn), "utf8");
  if (pinnedIn.endsWith(".json")) {
    const data = JSON.parse(text);
    const pins = new Map();
    for (const section of NPM_SECTIONS) {
      for (const [name, spec] of Object.entries(data[section] ?? {})) pins.set(name, spec);
    }
    for (const [name, spec] of Object.entries(data.engines ?? {})) pins.set(name, spec);
    return pins;
  }
  const pins = new Map();
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\s#.*$/, "");
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const match = REQUIREMENT.exec(line);
    if (match) pins.set(match[1], `${match[2]}${match[3]}`);
  }
  return pins;
}

function isExactSpec(spec) {
  return (
    /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(spec) || /^===\d/.test(spec) || /^==\d/.test(spec)
  );
}

function isFloatingSpec(spec) {
  if (typeof spec !== "string") return true;
  const value = spec.trim();
  return (
    !value ||
    value === "*" ||
    value === "latest" ||
    value.startsWith("http:") ||
    value.startsWith("https:") ||
    value.startsWith("file:") ||
    value.startsWith("workspace:")
  );
}

function checkManifestFormat(root, registry, regRel, schemaRel, STEPS, errors, warns) {
  if (
    registry.reviewed !== undefined &&
    (!isValidDate(registry.reviewed) || isFuture(registry.reviewed))
  ) {
    errors.push(`${regRel}: reviewed должен быть реальной датой не в будущем`);
  } else if (registry.reviewed !== undefined && isStale(registry.reviewed)) {
    warns.push(`${regRel}: обзор старше ${FRESH_DAYS} дней (${registry.reviewed})`);
  }
  for (const tool of Array.isArray(registry.tools) ? registry.tools : []) {
    if (tool?.reviewed === undefined) continue;
    if (!isValidDate(tool.reviewed) || isFuture(tool.reviewed)) {
      errors.push(
        `${tool.name || "(без имени)"}: reviewed должен быть реальной датой не в будущем`,
      );
    } else if (isStale(tool.reviewed)) {
      warns.push(
        `${tool.name || "(без имени)"}: обзор старше ${FRESH_DAYS} дней (${tool.reviewed})`,
      );
    }
  }
  if (schemaRel) {
    const schemaPath = path.join(root, schemaRel);
    if (!fs.existsSync(schemaPath)) {
      errors.push(`${schemaRel} отсутствует`);
    } else {
      try {
        const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
        errors.push(...validateSchema(schema, registry).map((error) => `schema: ${error}`));
      } catch (error) {
        errors.push(`${schemaRel} не разбирается: ${error.message}`);
      }
    }
  }

  const tools = Array.isArray(registry.tools) ? registry.tools : [];
  const byName = new Map();
  for (const tool of tools) {
    if (!tool?.name) continue;
    if (byName.has(tool.name)) errors.push(`${regRel}: инструмент «${tool.name}» описан дважды`);
    byName.set(tool.name, tool);
  }

  for (const tool of tools) {
    if (!tool?.name) continue;
    const label = `«${tool.name}»`;
    const literal = Boolean(tool.pin);
    const manifest = Boolean(tool.pinned_as);
    if (literal === manifest) {
      errors.push(
        `${label}: нужен ровно один способ пина — pin (строка файла) или pinned_as (имя в манифесте)`,
      );
      continue;
    }
    if (literal) {
      if (!tool.version) {
        errors.push(`${label}: у pin нет version — реестр не может утверждать версию`);
        continue;
      }
      if (!tool.pin.includes(tool.version)) {
        errors.push(
          `${label}: version ${JSON.stringify(tool.version)} не совпадает с пином ${JSON.stringify(tool.pin)}`,
        );
      }
      try {
        const text = fs.readFileSync(path.join(root, tool.pinned_in), "utf8");
        if (!text.includes(tool.pin)) {
          errors.push(
            `${label}: пин ${JSON.stringify(tool.pin)} не найден в ${tool.pinned_in} — реестр разошёлся с файлом`,
          );
        }
      } catch {
        errors.push(`${label}: ${tool.pinned_in} не существует`);
      }
      continue;
    }
    if (tool.version) {
      errors.push(
        `${label}: version дублирует манифест — удалите поле, источник версии ${tool.pinned_in}`,
      );
    }
    let pins;
    try {
      pins = readPins(root, tool.pinned_in);
    } catch (error) {
      errors.push(`${label}: ${tool.pinned_in} не читается: ${error.message}`);
      continue;
    }
    const spec = pins.get(tool.pinned_as);
    if (spec === undefined) {
      errors.push(`${label}: пин «${tool.pinned_as}» отсутствует в ${tool.pinned_in}`);
    } else if (isFloatingSpec(spec)) {
      errors.push(
        `${label}: «${tool.pinned_as}» в ${tool.pinned_in} не закреплён (${JSON.stringify(spec)})`,
      );
    } else if (tool.pin_kind === "exact" && !isExactSpec(spec)) {
      errors.push(
        `${label}: «${tool.pinned_as}» должен быть закреплён точно в ${tool.pinned_in}, сейчас ${JSON.stringify(spec)}`,
      );
    }
  }

  const GATE_PLACES = new Set(["gate:fast", "gate", "gate:e2e"]);
  const RUNTIMES = {
    node: (step) => step.cmd === "node" || step.cmd === "npm",
    python: (step) => step.cmd === "python" || step.bin === "python",
  };
  const usedByGate = new Set();
  for (const step of STEPS) {
    if (!step.tool) continue;
    const refs = Array.isArray(step.tool) ? step.tool : [step.tool];
    for (const tool of refs) {
      usedByGate.add(tool);
      if (!byName.has(tool))
        errors.push(`шаг \`${step.name}\`: инструмент «${tool}» не внесён в ${regRel}`);
    }
  }
  for (const tool of tools) {
    if (!tool?.runs_in?.some((place) => GATE_PLACES.has(place))) continue;
    if (Object.hasOwn(RUNTIMES, tool.name)) {
      if (!STEPS.some(RUNTIMES[tool.name]))
        errors.push(`«${tool.name}»: заявлен в гейте, но ни один шаг его не запускает`);
      continue;
    }
    if (!usedByGate.has(tool.name))
      errors.push(`«${tool.name}»: заявлен в гейте, но ни один шаг STEPS его не использует`);
  }
}

// ---------- формат runs-in (harness, hrms, ekr) ----------

function actualPin(root, tool) {
  const pinFile = path.join(root, tool.pinned_in);
  if (!fs.existsSync(pinFile)) return { problem: `pinned_in «${tool.pinned_in}» не существует` };

  if (typeof tool.pinned_pattern === "string" && tool.pinned_pattern.trim() !== "") {
    let pattern;
    try {
      pattern = new RegExp(tool.pinned_pattern, "m");
    } catch (error) {
      return { problem: `pinned_pattern не разбирается: ${error.message}` };
    }
    const match = pattern.exec(fs.readFileSync(pinFile, "utf8"));
    if (!match) return { problem: `pinned_pattern не найден в ${tool.pinned_in}` };
    if (!match[1])
      return { problem: `pinned_pattern в ${tool.pinned_in} не содержит группы захвата` };
    return { pin: match[1] };
  }

  const key = tool.pinned_as || tool.name;
  let pins;
  try {
    pins = pinFile.endsWith(".json")
      ? jsonPins(pinFile)
      : tomlPins(fs.readFileSync(pinFile, "utf8"));
  } catch (error) {
    return { problem: `${tool.pinned_in} не разбирается: ${error.message}` };
  }
  if (key === "min_version") {
    const text = fs.readFileSync(pinFile, "utf8");
    const match = text.match(/^\s*min_version\s*=\s*"([^"]+)"/m);
    if (match) return { pin: match[1] };
  }
  const pin = pins.get(key);
  if (pin === undefined) return { problem: `в ${tool.pinned_in} нет пина «${key}»` };
  return { pin };
}

function checkRunsInFormat(root, registry, regRel, STEPS, errors, warns) {
  const KNOWN_STEPS = new Set(STEPS.map((step) => step.name));
  if (!isValidDate(registry.reviewed) || isFuture(registry.reviewed)) {
    errors.push(`${regRel}: reviewed должен быть реальной датой не в будущем`);
  } else if (isStale(registry.reviewed)) {
    warns.push(`${regRel}: обзор старше ${FRESH_DAYS} дней (${registry.reviewed})`);
  }

  const tools = Array.isArray(registry.tools) ? registry.tools : [];
  if (tools.length === 0) errors.push(`${regRel}: пустой список tools`);
  const seen = new Set();

  for (const tool of tools) {
    const label = tool.name || "(без имени)";
    if (!tool.name) {
      errors.push(`${regRel}: запись без name`);
      continue;
    }
    if (seen.has(tool.name)) errors.push(`${regRel}: дубликат инструмента ${tool.name}`);
    seen.add(tool.name);

    for (const field of ["version", "pinned_in", "source", "why"]) {
      if (typeof tool[field] !== "string" || tool[field].trim() === "") {
        errors.push(`${label}: пустое или отсутствующее поле ${field}`);
      }
    }
    if (typeof tool.blocking !== "boolean")
      errors.push(`${label}: blocking должен быть true/false`);
    if (!isValidDate(tool.reviewed) || isFuture(tool.reviewed)) {
      errors.push(`${label}: reviewed должен быть реальной датой не в будущем`);
    } else if (isStale(tool.reviewed)) {
      warns.push(`${label}: обзор старше ${FRESH_DAYS} дней (${tool.reviewed})`);
    }

    const runsIn = Array.isArray(tool.runs_in) ? tool.runs_in : [];
    if (runsIn.length === 0)
      errors.push(`${label}: пустой runs_in — инструмент нигде не запускается`);
    for (const slot of runsIn) {
      if (!KNOWN_STEPS.has(slot) && !HOOK_SLOTS.has(slot)) {
        errors.push(`${label}: неизвестное место запуска «${slot}»`);
      }
    }
    if (
      tool.blocking === true &&
      !runsIn.some((slot) => KNOWN_STEPS.has(slot) || HOOK_SLOTS.has(slot))
    ) {
      errors.push(`${label}: blocking, но ни шаг гейта, ни хук его не запускают`);
    }

    if (typeof tool.pinned_in !== "string" || tool.pinned_in.trim() === "") continue;
    const actual = actualPin(root, tool);
    if (actual.problem) errors.push(`${label}: ${actual.problem}`);
    else if (actual.pin !== tool.version) {
      errors.push(`${label}: version «${tool.version}» ≠ пин «${actual.pin}» в ${tool.pinned_in}`);
    }
  }

  for (const step of STEPS) {
    if (step.tool && !seen.has(step.tool)) {
      errors.push(`${step.name}: инструмент «${step.tool}» не описан в ${regRel}`);
    }
  }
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

  const reg = config.registry || {};
  const regRel = reg.tools || "docs/quality/tools.json";
  const registryPath = path.join(root, regRel);
  if (!fs.existsSync(registryPath)) {
    reportFail(`${regRel} не найден`);
    process.exit(1);
  }
  let registry;
  try {
    registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  } catch (error) {
    reportFail(`${regRel} не разбирается: ${error.message}`);
    process.exit(1);
  }

  const errors = [];
  const warns = [];
  const format = reg.format || "runs-in";
  if (format === "manifest") {
    checkManifestFormat(root, registry, regRel, reg.schema, STEPS, errors, warns);
  } else if (format === "runs-in") {
    checkRunsInFormat(root, registry, regRel, STEPS, errors, warns);
  } else {
    reportFail(`неизвестный формат реестра «${format}» в gate.config.json`);
    process.exit(2);
  }

  for (const warn of warns) console.warn(`registry-check: ! ${warn}`);
  if (errors.length) {
    for (const error of errors.slice(0, 20)) reportFail(error);
    if (errors.length > 20) console.error(`registry-check: ... ещё ${errors.length - 20}`);
    process.exit(1);
  }
  const tools = Array.isArray(registry.tools) ? registry.tools : [];
  reportOk(
    `${tools.length} инструментов сверены с пинами${warns.length ? `, ${warns.length} warn` : ""}`,
  );
}

main().catch((error) => {
  reportFail(error.message);
  process.exit(2);
});
