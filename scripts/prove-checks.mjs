#!/usr/bin/env node
// prove-checks: каждый шаг гейта умеет падать на реальном нарушении.
//
//   node scripts/prove-checks.mjs [--coverage] [--dry-run] [--json]
//        [--only a,b] [--include-e2e] [--config <path>]
//
// Поддерживает два формата docs/quality/proven-checks.json, которые задаёт
// config.proven.format:
//   project — { steps: [{step, violation, apply, restore?, reviewed}], exempt? }
//             или массив таких записей (hrms, ekranchik-modern, lab-shift-web);
//   harness — { reviewed, checks: [{step, kind, ...}] } (harness/fixtures).
//
// Файлы восстанавливаются из побайтовых копий в памяти; `git checkout` чужую
// незакоммиченную работу не откатывает. Нарушение применяется к копии,
// запускается ровно шаг гейта, требуется fail (а не missing).

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const MAX_AGE_DAYS = 180;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseArgs(argv) {
  let configPath = process.env.GATE_CONFIG || null;
  const opts = {
    only: null,
    dryRun: false,
    json: false,
    coverage: false,
    includeE2e: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--config") configPath = argv[++i];
    else if (arg.startsWith("--config=")) configPath = arg.slice("--config=".length);
    else if (arg === "--only")
      opts.only = (argv[++i] || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    else if (arg.startsWith("--only="))
      opts.only = arg
        .slice("--only=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--json") opts.json = true;
    else if (arg === "--coverage") opts.coverage = true;
    else if (arg === "--include-e2e") opts.includeE2e = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
  }
  return { configPath, opts };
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
  console.log(`prove-checks: ok — ${message}`);
}

function reportFail(message) {
  console.error(`prove-checks: ${message}`);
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
  return Date.now() - Date.parse(`${value}T00:00:00Z`) > MAX_AGE_DAYS * 86_400_000;
}

function isPast(value) {
  const now = new Date();
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  return Date.parse(`${value}T00:00:00Z`) < today;
}

function withinRepo(root, rel) {
  const absolute = path.resolve(root, rel);
  return absolute === root || absolute.startsWith(root + path.sep);
}

function porcelain(root) {
  const result = spawnSync("git", ["status", "--porcelain", "-z"], {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
  });
  return (result.stdout ?? "")
    .split("\0")
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
}

function snapshot(absolute) {
  if (!fs.existsSync(absolute)) return { existed: false };
  const stat = fs.statSync(absolute);
  return { existed: true, bytes: fs.readFileSync(absolute), atime: stat.atime, mtime: stat.mtime };
}

function restoreSnapshots(backups) {
  for (const [absolute, before] of backups) {
    if (before.existed) {
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, before.bytes);
      fs.utimesSync(absolute, before.atime, before.mtime);
    } else {
      fs.rmSync(absolute, { force: true, recursive: true });
    }
  }
}

function git(root, args) {
  return spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
}

function applyOps(root, ops, backups, label, allowCheckout = false) {
  for (const op of ops ?? []) {
    const [kind, spec] = Object.entries(op)[0] ?? [];
    const rel = spec?.path;
    if (!rel || !withinRepo(root, rel)) throw new Error(`${label}: путь вне репозитория: ${rel}`);
    const absolute = path.join(root, rel);
    if (kind === "checkout" || kind === "stage" || kind === "unstage-remove") {
      if (kind === "checkout") {
        if (!allowCheckout)
          throw new Error(`${label}: checkout запрещён в apply (только в restore)`);
        const res = git(root, ["checkout", "--", rel]);
        if (res.status !== 0) throw new Error(`${label}: git checkout ${rel}: ${res.stderr}`);
      } else if (kind === "stage") {
        if (!backups.has(absolute)) backups.set(absolute, snapshot(absolute));
        const res = git(root, ["add", "-f", rel]);
        if (res.status !== 0) throw new Error(`${label}: git add ${rel}: ${res.stderr}`);
      } else {
        git(root, ["rm", "--cached", "-q", "-f", rel]);
        fs.rmSync(absolute, { force: true });
      }
      continue;
    }
    if (!backups.has(absolute)) backups.set(absolute, snapshot(absolute));
    if (kind === "write") {
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.writeFileSync(absolute, spec.content, "utf8");
      continue;
    }
    if (kind === "append") {
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      fs.appendFileSync(absolute, spec.content, "utf8");
      continue;
    }
    if (kind === "write-private-key") {
      fs.mkdirSync(path.dirname(absolute), { recursive: true });
      const header = ["-----BEGIN", "RSA", "PRIVATE KEY-----"].join(" ");
      const footer = ["-----END", "RSA", "PRIVATE KEY-----"].join(" ");
      fs.writeFileSync(absolute, `${header}\n${"MIIEowIBAAKCAQEA"}${"A".repeat(48)}\n${footer}\n`);
      continue;
    }
    if (kind === "remove") {
      fs.rmSync(absolute, { force: true, recursive: true });
      continue;
    }
    if (kind === "replace") {
      const original = fs.readFileSync(absolute, "utf8");
      let find = spec.find;
      let replace = spec.replace;
      if (!original.includes(find)) {
        const crlf = (value) => value.replace(/\r?\n/g, "\r\n");
        if (original.includes(crlf(find))) {
          find = crlf(find);
          replace = crlf(replace);
        }
      }
      const found = original.split(find).length - 1;
      if (found === 0)
        throw new Error(`${label}: не найдено ${JSON.stringify(spec.find)} в ${rel}`);
      if (found > 1)
        throw new Error(
          `${label}: ${JSON.stringify(spec.find)} встречается в ${rel} ${found} раз — нужен уникальный фрагмент`,
        );
      fs.writeFileSync(absolute, original.replace(find, replace), "utf8");
      continue;
    }
    throw new Error(`${label}: неизвестная операция «${kind}»`);
  }
}

function runGateStep(root, config, stepName) {
  const template = config.proven?.gate || [["scripts", "gate.mjs"].join("/"), "--only", "{step}"];
  const args = template.map((arg) => String(arg).replace("{step}", stepName));
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    windowsHide: true,
    timeout: 600_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  let parsed = null;
  try {
    parsed = JSON.parse(result.stdout ?? "");
  } catch {
    parsed = null;
  }
  const entry = parsed?.steps?.find((item) => item.name === stepName);
  return {
    exit: result.status,
    status: entry?.status ?? null,
    detail: `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  };
}

function stepFailed(result) {
  if (result.status) return result.status === "fail";
  return result.exit !== 0 && result.exit !== null;
}

// ---------- формат project ----------

function validateProjectProofs(root, proofFile, proofRel, STEPS, errors, warns) {
  if (!fs.existsSync(proofFile)) {
    errors.push(`${proofRel} отсутствует`);
    return { proofs: [], exempt: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(proofFile, "utf8"));
  } catch (error) {
    errors.push(`${proofRel} не парсится: ${error.message}`);
    return { proofs: [], exempt: [] };
  }
  const proofs = Array.isArray(parsed) ? parsed : parsed?.steps;
  const exempt = Array.isArray(parsed?.exempt) ? parsed.exempt : [];
  if (!Array.isArray(proofs)) {
    errors.push(`${proofRel}: ожидается массив записей или объект { steps, exempt }`);
    return { proofs: [], exempt: [] };
  }
  const names = new Set(STEPS.map((step) => step.name));
  const byStep = new Map();
  for (const proof of proofs) {
    const label = proof?.step ?? "<без step>";
    if (!names.has(proof?.step)) {
      errors.push(`${label}: шага нет в STEPS — доказательство ссылается на несуществующую защиту`);
      continue;
    }
    if (byStep.has(proof.step)) errors.push(`${proofRel}: шаг \`${proof.step}\` доказан дважды`);
    byStep.set(proof.step, proof);
    if (!isValidDate(proof.reviewed) || isFuture(proof.reviewed)) {
      errors.push(`${label}: reviewed должен быть реальной датой YYYY-MM-DD не в будущем`);
    } else if (isStale(proof.reviewed)) {
      warns.push(
        `${label}: доказательство не пересматривали ${MAX_AGE_DAYS}+ дней (${proof.reviewed})`,
      );
    }
    if (!Array.isArray(proof.apply) || !proof.apply.length) errors.push(`${label}: пустой apply`);
    if (proof.restore !== undefined && !Array.isArray(proof.restore))
      errors.push(`${label}: restore должен быть массивом`);
  }
  const exemptByStep = new Map();
  for (const entry of exempt) {
    const label = entry?.step ?? "<без step>";
    if (!names.has(entry?.step)) {
      errors.push(`exempt ${label}: шага нет в STEPS`);
      continue;
    }
    if (exemptByStep.has(entry.step)) errors.push(`exempt ${label}: запись дважды`);
    exemptByStep.set(entry.step, entry);
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
      errors.push(`exempt ${label}: без reason — исключение без причины не считается`);
    }
    if (!isValidDate(entry.reviewed) || isFuture(entry.reviewed))
      errors.push(`exempt ${label}: reviewed должен быть реальной датой не в будущем`);
    if (!isValidDate(entry.expires)) errors.push(`exempt ${label}: expires должен быть YYYY-MM-DD`);
    else if (isPast(entry.expires)) errors.push(`exempt ${label}: срок истёк ${entry.expires}`);
  }
  for (const step of STEPS) {
    if (!byStep.has(step.name) && !exemptByStep.has(step.name)) {
      errors.push(`шаг \`${step.name}\` без доказательства в ${proofRel}`);
    }
    if (byStep.has(step.name) && exemptByStep.has(step.name)) {
      errors.push(`шаг \`${step.name}\`: одновременно доказательство и exempt`);
    }
  }
  return { proofs, exempt };
}

// ---------- формат harness ----------

const HARNESS_KINDS = new Set(["patch", "create", "external", "manual", "missing"]);

function proofApplicable(root, proof, problems) {
  const label = proof.step || "(без шага)";
  if (proof.kind === "patch") {
    for (const field of ["file", "find", "replace", "restore"]) {
      if (typeof proof[field] !== "string" || !proof[field].trim())
        problems.push(`${label}: в доказательстве нет поля ${field}`);
    }
    if (typeof proof.file !== "string" || !proof.file.trim()) return;
    if (!withinRepo(root, proof.file)) {
      problems.push(`${label}: путь доказательства вне репозитория: ${proof.file}`);
      return;
    }
    const file = path.join(root, proof.file);
    if (!fs.existsSync(file)) {
      problems.push(`${label}: файл доказательства ${proof.file} не существует`);
      return;
    }
    const text = fs.readFileSync(file, "utf8");
    const found = proof.find ? text.split(proof.find).length - 1 : 0;
    if (found === 0)
      problems.push(
        `${label}: нарушение больше не применимо — «${proof.find}» не найдено в ${proof.file}`,
      );
    else if (found > 1)
      problems.push(
        `${label}: «${proof.find}» встречается в ${proof.file} ${found} раз — нужен уникальный фрагмент`,
      );
    return;
  }
  if (proof.kind === "create") {
    if (typeof proof.file !== "string" || !proof.file.trim()) {
      problems.push(`${label}: в доказательстве нет поля file`);
      return;
    }
    if (!withinRepo(root, proof.file)) {
      problems.push(`${label}: путь доказательства вне репозитория: ${proof.file}`);
      return;
    }
    if (fs.existsSync(path.join(root, proof.file))) {
      problems.push(`${label}: файл ${proof.file} уже существует — доказательство сломает дерево`);
    }
    return;
  }
  if (typeof proof.why !== "string" || !proof.why.trim())
    problems.push(`${label}: у доказательства вида ${proof.kind} нет поля why`);
}

function validateHarnessProofs(root, proofFile, STEPS, errors, warns) {
  if (!fs.existsSync(proofFile)) {
    errors.push("docs/quality/proven-checks.json не найден");
    return null;
  }
  let proven;
  try {
    proven = JSON.parse(fs.readFileSync(proofFile, "utf8"));
  } catch (error) {
    errors.push(`proven-checks.json не разбирается: ${error.message}`);
    return null;
  }
  const checks = Array.isArray(proven.checks) ? proven.checks : [];
  const byStep = new Map();
  const knownSteps = new Set(STEPS.map((step) => step.name));
  if (!isValidDate(proven.reviewed) || isFuture(proven.reviewed))
    errors.push("proven-checks.json: reviewed — невалидная дата (нужен YYYY-MM-DD не в будущем)");
  for (const proof of checks) {
    if (!proof.step) {
      errors.push("proven-checks.json: запись без step");
      continue;
    }
    if (byStep.has(proof.step)) errors.push(`${proof.step}: два доказательства на один шаг`);
    byStep.set(proof.step, proof);
    if (!HARNESS_KINDS.has(proof.kind)) {
      errors.push(
        `${proof.step}: неизвестный kind «${proof.kind}» (ожидается ${[...HARNESS_KINDS].join("|")})`,
      );
    }
    if (!isValidDate(proof.reviewed) || isFuture(proof.reviewed)) {
      errors.push(`${proof.step}: reviewed — невалидная дата (нужен YYYY-MM-DD не в будущем)`);
    } else if (isStale(proof.reviewed)) {
      warns.push(
        `${proof.step}: доказательство не подтверждали ${MAX_AGE_DAYS}+ дней (${proof.reviewed})`,
      );
    }
    proofApplicable(root, proof, errors);
  }
  for (const step of STEPS) {
    const proof = byStep.get(step.name);
    if (!proof) errors.push(`${step.name}: нет доказательства, что шаг умеет падать`);
    else if (step.missing && proof.kind !== "missing") {
      errors.push(`${step.name}: шаг помечен missing — доказательство должно быть kind=missing`);
    } else if (!step.missing && proof.kind === "missing") {
      errors.push(`${step.name}: kind=missing, но шаг не помечен missing`);
    }
  }
  for (const stepName of byStep.keys()) {
    if (!knownSteps.has(stepName))
      errors.push(`${stepName}: доказательство для шага, которого нет в STEPS`);
  }
  return checks;
}

function runHarnessProofs(root, config, STEPS, checks, opts) {
  const runnableKinds = new Set(["patch", "create"]);
  const runnable = checks.filter((proof) => runnableKinds.has(proof.kind));
  const skipped = checks.filter((proof) => !runnableKinds.has(proof.kind));
  const baseline = porcelain(root);
  console.log(
    `prove-checks: ${runnable.length} запускаемых, ${skipped.length} пропущено${opts.dryRun ? " (dry-run)" : ""}`,
  );
  let failed = 0;
  for (const proof of runnable) {
    if (opts.only && !opts.only.includes(proof.step)) continue;
    const step = STEPS.find((item) => item.name === proof.step);
    if (!step) {
      console.log(`[SKIP]   ${proof.step} — шага нет в STEPS`);
      failed += 1;
      continue;
    }
    if (opts.dryRun) {
      console.log(`[PLAN]   ${proof.step} — ${proof.violation || proof.kind} → ожидаем fail`);
      continue;
    }
    if (!withinRepo(root, proof.file)) {
      console.log(`[ERROR]  ${proof.step} — путь доказательства вне репозитория: ${proof.file}`);
      failed += 1;
      continue;
    }
    const absolute = path.join(root, proof.file);
    const before = snapshot(absolute);
    let result;
    try {
      const original = before.existed ? before.bytes.toString("utf8") : "";
      if (proof.kind === "patch") {
        if (!original.includes(proof.find))
          throw new Error(`не найдено ${JSON.stringify(proof.find)}`);
        fs.writeFileSync(absolute, original.replace(proof.find, proof.replace), "utf8");
      } else {
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        fs.writeFileSync(absolute, proof.content || "", "utf8");
      }
      result = runGateStep(root, config, proof.step);
    } catch (error) {
      failed += 1;
      console.log(`[ERROR]  ${proof.step} — ${error.message}`);
      if (before.existed) fs.writeFileSync(absolute, before.bytes);
      else fs.rmSync(absolute, { force: true });
      continue;
    }
    if (before.existed) fs.writeFileSync(absolute, before.bytes);
    else fs.rmSync(absolute, { force: true });
    const residue = porcelain(root).filter((line) => !baseline.includes(line));
    if (residue.length) {
      failed += 1;
      console.log(
        `[DIRTY]  ${proof.step} — дерево не вернулось в исходное состояние: ${residue.join(", ")}`,
      );
    } else if (result.status ? result.status !== "fail" : result.exit === 0) {
      failed += 1;
      console.log(
        `[GREEN]  ${proof.step} — шаг НЕ упал на нарушении (${result.status ?? `exit=${result.exit}`})`,
      );
    } else {
      console.log(`[RED]    ${proof.step} — шаг упал, как обещано`);
    }
  }
  for (const proof of skipped)
    console.log(`[SKIP]   ${proof.step} — kind=${proof.kind}: ${proof.why || "нет причины"}`);
  if (failed) {
    console.error(`\nprove-checks RED: ${failed} проблем`);
    process.exit(1);
  }
  console.log(`\nprove-checks GREEN: ${runnable.length} доказательств`);
}

function runProjectProofs(root, config, STEPS, proofs, opts) {
  const stepNames = new Set(STEPS.map((step) => step.name));
  const baseline = porcelain(root);
  const failures = [];
  const results = [];
  for (const proof of proofs) {
    if (opts.only && !opts.only.includes(proof.step)) continue;
    const step = STEPS.find((item) => item.name === proof.step);
    if (step?.tier === "e2e" && !opts.includeE2e) continue;
    const label = proof.step ?? "<без step>";
    if (!stepNames.has(proof.step)) {
      failures.push(`${label}: шага нет в STEPS`);
      continue;
    }
    if (opts.dryRun) {
      console.log(`prove-checks: plan ${label} — ${proof.violation}`);
      continue;
    }
    const backups = new Map();
    let outcome;
    let applyError = null;
    try {
      applyOps(root, proof.apply, backups, label);
      outcome = runGateStep(root, config, proof.step);
    } catch (error) {
      applyError = error;
    } finally {
      restoreSnapshots(backups);
      if (Array.isArray(proof.restore) && proof.restore.length) {
        const restoreOps = proof.restore.filter((op) => {
          const [kind, spec] = Object.entries(op)[0] ?? [];
          if (kind !== "checkout") return true;
          const abs = path.resolve(root, spec?.path ?? "");
          return !backups.has(abs);
        });
        try {
          applyOps(root, restoreOps, new Map(), `${label} (restore)`, true);
        } catch (error) {
          failures.push(`${label}: откат не удался: ${error.message}`);
        }
      }
    }
    const residue = porcelain(root).filter((line) => !baseline.includes(line));
    if (applyError) {
      failures.push(`${label}: ${applyError.message}`);
    } else if (residue.length) {
      failures.push(`${label}: дерево не вернулось в исходное состояние: ${residue.join(", ")}`);
    } else if (!stepFailed(outcome)) {
      failures.push(
        `${label}: шаг не упал на нарушении «${proof.violation}» (статус ${outcome.status ?? `exit=${outcome.exit}`})` +
          (outcome.detail ? `\n${outcome.detail.slice(-2000)}` : ""),
      );
    } else {
      results.push({ step: label, violation: proof.violation, status: "fail" });
    }
  }
  if (opts.dryRun) return;
  if (opts.json) console.log(JSON.stringify({ proved: results, failures }, null, 2));
  else
    for (const result of results)
      console.log(`prove-checks: ✔ ${result.step} — ${result.violation}`);
  if (failures.length) {
    for (const failure of failures) reportFail(failure);
    process.exit(1);
  }
  reportOk(`${results.length} шагов падают на реальном нарушении`);
}

async function main() {
  const { configPath, opts } = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      "usage: node scripts/prove-checks.mjs [--coverage] [--dry-run] [--json] [--only a,b] [--include-e2e] [--config <path>]",
    );
    return;
  }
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

  const proven = config.proven || {};
  const format = proven.format || "project";
  const proofRel = proven.file || config.docs?.proven || "docs/quality/proven-checks.json";
  const proofFile = path.join(root, proofRel);
  const errors = [];
  const warns = [];

  if (format === "harness") {
    const checks = validateHarnessProofs(root, proofFile, STEPS, errors, warns);
    for (const warn of warns) console.warn(`warn: ${warn}`);
    if (errors.length) {
      for (const error of errors) reportFail(error);
      process.exit(1);
    }
    if (opts.coverage) {
      reportOk(`${checks.length} доказательств покрывают ${STEPS.length} шагов`);
      return;
    }
    runHarnessProofs(root, config, STEPS, checks, opts);
    return;
  }

  const { proofs, exempt } = validateProjectProofs(root, proofFile, proofRel, STEPS, errors, warns);
  for (const warn of warns) console.warn(`prove-checks: ! ${warn}`);
  if (errors.length) {
    for (const error of errors) reportFail(error);
    process.exit(1);
  }
  if (opts.coverage) {
    reportOk(
      `prove-coverage: у всех ${STEPS.length} шагов есть доказанный красный ход (${proofs.length} записей, ${exempt.length} exempt)`,
    );
    return;
  }
  runProjectProofs(root, config, STEPS, proofs, opts);
}

main().catch((error) => {
  reportFail(error.message);
  process.exit(2);
});
