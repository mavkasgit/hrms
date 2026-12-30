#!/usr/bin/env node
// Проверка реестра инструментов гейта (по умолчанию docs/quality/tools.json).
// Правила — harness/rules/quality-gates.md §8. Шаг только читает и сравнивает.
//
// Формат реестра задаёт gate.config.json в scripts/ → registry.format:
//   runs-in  — version = пин в pinned_in, runs_in = шаг/слот хука (harness, hrms, ekr);
//   manifest — schema + pin/pinned_as в манифестах (lab-shift-web);
//   ktm      — корневой tools.json + Ajv-схема tools.schema.json и сгенерированный
//              docs/toolchain.md между маркерами tools:start/end (ktm2000).

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const FRESH_DAYS = 180;
const HOOK_SLOTS = new Set(["pre-commit", "pre-push", "commit-msg", "prove-checks"]);
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseArgs(argv) {
  let configPath = process.env.GATE_CONFIG || null;
  const flags = { json: false, emitTable: false, writeDoc: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--config") configPath = argv[++i];
    else if (arg.startsWith("--config=")) configPath = arg.slice("--config=".length);
    else if (arg === "--json") flags.json = true;
    else if (arg === "--emit-table") flags.emitTable = true;
    else if (arg === "--write-doc") flags.writeDoc = true;
    else if (arg === "--help" || arg === "-h") {
      console.log(
        "usage: node scripts/check-registry.mjs [--config <path>] [--json] [--emit-table] [--write-doc]",
      );
      process.exit(0);
    }
  }
  return { configPath, flags };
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

function localToday() {
  return new Date().toLocaleDateString("sv-SE");
}

function isFuture(value) {
  return value > localToday();
}

function isStale(value) {
  return (
    Date.parse(`${localToday()}T00:00:00Z`) - Date.parse(`${value}T00:00:00Z`) >
    FRESH_DAYS * 86_400_000
  );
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

// ---------- формат ktm (ktm2000) ----------
//
// Реестр в корне (tools.json + tools.schema.json), документ docs/toolchain.md
// генерируется между маркерами tools:start/end. Схема исполняется через Ajv
// (пакет проекта), как и в исходном проектном скрипте.

const KTM_DOC_BLOCK = /<!-- tools:start -->([\s\S]*?)<!-- tools:end -->/;
const KTM_DOC_HEADER = `# Тулчейн: чем проверяется и где закреплено

Сводка «какими инструментами и где мы проверяем» — одно место вместо разбросанных
строк в \`AGENTS.md\` и \`docs/testing-guide.md\`.

Таблица между маркерами **генерируется из \`tools.json\`**:

- пересобрать — \`npm run toolchain:write\`;
- проверить расхождение — \`npm run check:registry\` (краснеет, если документ
  отстал от реестра либо если строку внутри маркеров поправили руками).

<!-- tools:start -->
<%= TABLE %>
<!-- tools:end -->
`;

const ktmNorm = (p) => p.replaceAll("\\", "/");

function ktmWithoutCommentLines(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");
}

async function checkKtmFormat(root, config, flags) {
  const reg = config.registry || {};
  const registryRel = reg.tools || "tools.json";
  const schemaRel = reg.schema || "tools.schema.json";
  const docRel = reg.doc || "docs/toolchain.md";
  const rootManifestRel = reg.rootManifest || "package.json";
  const frontManifestRel = reg.frontManifest || "frontend/package.json";

  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  const exists = (rel) => fs.existsSync(path.join(root, rel));
  const problems = [];
  const notes = [];
  const fail = (msg) => problems.push(msg);

  let rootManifest = null;
  let frontManifest = null;
  try {
    rootManifest = JSON.parse(read(rootManifestRel));
  } catch (error) {
    fail(`${rootManifestRel}: не читается как JSON — ${error.message}`);
  }
  try {
    frontManifest = JSON.parse(read(frontManifestRel));
  } catch (error) {
    fail(`${frontManifestRel}: не читается как JSON — ${error.message}`);
  }

  if (!exists(registryRel)) fail(`${registryRel} отсутствует`);
  if (!exists(schemaRel)) fail(`${schemaRel} отсутствует`);

  let registry = null;
  if (!problems.length) {
    for (const [rel, sink] of [
      [registryRel, "реестр"],
      [schemaRel, "схема"],
    ]) {
      try {
        JSON.parse(read(rel));
      } catch (error) {
        fail(`${rel}: не читается как JSON (${sink}) — ${error.message}`);
      }
    }
  }

  if (!problems.length) {
    try {
      const requireFromProject = createRequire(path.join(root, "package.json"));
      const mod = requireFromProject("ajv/dist/2020.js");
      const Ajv2020 = mod.default ?? mod;
      registry = JSON.parse(read(registryRel));
      const ajv = new Ajv2020({ allErrors: true, strict: true });
      const validate = ajv.compile(JSON.parse(read(schemaRel)));
      if (!validate(registry)) {
        for (const err of validate.errors) {
          const at = err.instancePath || "/";
          const extra = err.params?.additionalProperty ? ` (${err.params.additionalProperty})` : "";
          fail(`схема: ${at} ${err.message}${extra}`);
        }
      }
    } catch (error) {
      registry = null;
      fail(`схема не исполняется: ${error.message}`);
    }
  }

  if (registry) {
    const tools = registry.tools;

    for (const field of ["id", "repo"]) {
      const seen = new Map();
      for (const tool of tools) {
        const key = String(tool[field]).toLowerCase();
        const prev = seen.get(key);
        if (!prev) {
          seen.set(key, tool);
          continue;
        }
        const distinctArtifacts =
          tool.npm_package && prev.npm_package && tool.npm_package !== prev.npm_package;
        if (!(field === "repo" && distinctArtifacts)) {
          fail(`${field} «${tool[field]}» дублирует запись «${prev.id}»`);
        } else {
          notes.push(`repo ${tool[field]} общий для ${prev.id} и ${tool.id} — разные пакеты`);
        }
      }
    }

    for (const tool of tools) {
      const where = tool.pinned_in;
      if (where === "absent") {
        if (tool.version !== "absent")
          fail(`${tool.id}: pinned_in=absent, а version «${tool.version}»`);
        continue;
      }
      if (tool.version === "absent") fail(`${tool.id}: version=absent, а pinned_in «${where}»`);
      const abs = path.join(root, where);
      if (!fs.existsSync(abs)) {
        fail(`${tool.id}: закреплений в ${where} нет — файла/каталога не существует`);
        continue;
      }
      let haystack;
      let single = null;
      if (fs.statSync(abs).isDirectory()) {
        const files = fs
          .readdirSync(abs)
          .filter((name) => /\.(yml|yaml)$/.test(name))
          .map((name) => ktmWithoutCommentLines(fs.readFileSync(path.join(abs, name), "utf8")));
        if (!files.length) {
          fail(`${tool.id}: в каталоге ${where} нет *.yml — где искать закрепление?`);
          continue;
        }
        haystack = files.join("\n");
      } else {
        const text = ktmWithoutCommentLines(fs.readFileSync(abs, "utf8"));
        const lines = text.split(/\r?\n/).filter((l) => l.trim() !== "");
        if (lines.length === 1) single = lines[0].trim();
        else haystack = text;
      }
      if (single !== null) {
        if (single !== tool.version) {
          fail(`${tool.id}: ${where} = «${single}», в реестре заявлено «${tool.version}»`);
        }
      } else if (!haystack.includes(tool.version)) {
        fail(`${tool.id}: «${tool.version}» не найдено в ${where}`);
      }
    }

    const npmPackages = new Set(
      tools.map((t) => t.npm_package).filter((p) => typeof p === "string" && p),
    );
    const rootDeps = Object.keys(rootManifest?.devDependencies || {});
    for (const dep of rootDeps) {
      if (!npmPackages.has(dep))
        fail(`${dep}: есть в ${rootManifestRel} (devDependencies), в реестре нет`);
    }
    const frontDeps = Object.keys({
      ...frontManifest?.devDependencies,
      ...frontManifest?.dependencies,
    });
    for (const tool of tools.filter((t) => t.npm_package)) {
      const declared = ktmNorm(tool.pinned_in) === rootManifestRel ? rootDeps : frontDeps;
      if (!declared.includes(tool.npm_package)) {
        fail(`${tool.id}: пакет ${tool.npm_package} не объявлен в ${tool.pinned_in}`);
      }
    }

    notes.push(`${tools.length} записей, блокирующих ${tools.filter((t) => t.blocking).length}`);
  }

  function renderTable() {
    const rows = registry.tools.toSorted((a, b) => a.id.localeCompare(b.id));
    const head =
      "| id | чем | закреплено где | версия | где исполняется | блокирует | последний обзор |\n| --- | --- | --- | --- | --- | --- | --- |";
    const body = rows.map(
      (t) =>
        `| \`${t.id}\` | ${t.name} (${t.repo}) | \`${t.pinned_in}\` | \`${t.version}\` | ${t.runs_at.join(", ")} | ${t.blocking ? "да" : "нет"} | ${t.last_reviewed} |`,
    );
    return [head, ...body].join("\n");
  }

  let docStatus = "не проверен";
  if (registry && !problems.length) {
    const docAbs = path.join(root, docRel);
    if (!fs.existsSync(docAbs)) {
      docStatus = "не сгенерирован";
      notes.push(`${docRel} ещё не сгенерирован (#383) — расхождение сверять не с чем`);
    } else {
      const block = KTM_DOC_BLOCK.exec(fs.readFileSync(docAbs, "utf8"));
      if (!block) {
        docStatus = "нет маркеров";
        fail(`${docRel}: нет блока <!-- tools:start --> / <!-- tools:end -->`);
      } else {
        const normalizeEol = (text) => text.replace(/\r\n/g, "\n");
        const inDoc = normalizeEol(block[1]).trim();
        const fresh = normalizeEol(renderTable()).trim();
        if (inDoc === fresh) {
          docStatus = "совпадает";
        } else if (flags.writeDoc) {
          docStatus = "расходится — пересобираем";
        } else {
          docStatus = "расходится";
          const listed = new Set([...block[1].matchAll(/\| `([a-z0-9._-]+)`/g)].map((m) => m[1]));
          const ids = new Set(registry.tools.map((t) => t.id));
          const gone = [...listed].filter((id) => !ids.has(id));
          const added = [...ids].filter((id) => !listed.has(id));
          const changed = [...listed].filter((id) => ids.has(id)).length;
          fail(
            `${docRel} отстал от ${registryRel}: новых ${added.length} [${added.join(", ")}], удалённых ${gone.length} [${gone.join(", ")}], сверено строк ${changed} — пересобрать документ`,
          );
        }
      }
    }
  }

  if (flags.writeDoc) {
    if (!registry) {
      console.error("check-registry: реестр не загружен — генерировать не из чего");
      process.exit(1);
    }
    if (problems.length) {
      console.error(
        `check-registry: реестр красный (${problems.length}) — сначала чиним ${registryRel}, потом генерим ${docRel}:\n` +
          problems.map((p) => `  ✗ ${p}`).join("\n"),
      );
      process.exit(1);
    }
    const docAbs = path.join(root, docRel);
    const body = renderTable();
    let text;
    if (fs.existsSync(docAbs)) {
      const current = fs.readFileSync(docAbs, "utf8");
      const block = KTM_DOC_BLOCK.exec(current);
      if (!block) {
        console.error(
          `check-registry: в ${docRel} нет маркеров — нечего обновлять, файл не генерировали мы`,
        );
        process.exit(1);
      }
      text = current.replace(KTM_DOC_BLOCK, `<!-- tools:start -->\n${body}\n<!-- tools:end -->`);
    } else {
      text = KTM_DOC_HEADER.replace("<%= TABLE %>", body);
    }
    fs.writeFileSync(docAbs, text);
    console.log(`${docRel}: ${registry.tools.length} записей перенесено из ${registryRel}`);
    process.exit(0);
  }

  if (flags.emitTable) {
    if (!registry) {
      console.error("check-registry: реестр не загружен");
      process.exit(1);
    }
    console.log(renderTable());
    process.exit(0);
  }

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          generated_at: new Date().toISOString(),
          registry: registry ? registry.tools.length : 0,
          doc: docStatus,
          problems,
          notes,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `реестр: ${registry ? `${registry.tools.length} записей` : "не загружен"} — ${docRel} ${docStatus}`,
    );
    for (const note of notes) console.log(`  · ${note}`);
    for (const problem of problems) console.log(`  ✗ ${problem}`);
  }
  process.exitCode = problems.length ? 1 : 0;
}

async function main() {
  const { configPath, flags } = parseArgs(process.argv.slice(2));
  let config;
  let root;
  let STEPS = [];
  try {
    ({ config, root } = loadConfig(configPath));
    if ((config.registry?.format || "runs-in") !== "ktm") {
      STEPS = await loadSteps(config, root);
    }
  } catch (error) {
    reportFail(error.message);
    process.exit(2);
  }

  const reg = config.registry || {};
  if ((reg.format || "runs-in") === "ktm") {
    await checkKtmFormat(root, config, flags);
    return;
  }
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
