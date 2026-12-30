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
    heavy: false,
    record: false,
    list: false,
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
    else if (arg === "--heavy") opts.heavy = true;
    else if (arg === "--record") opts.record = true;
    else if (arg === "--list") opts.list = true;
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

// ---------- формат ktm (ktm2000) ----------
//
// Журнал — карта `{ steps: { name: { proven_at, note, how } }, exempt, updated }`,
// пробники — локальный модуль проекта (`proven.probes`), экспортирующий PROBES.
// Правила покрытия и сроков читает модуль `proven.coverageModule`
// (`checkProofCoverage`/`summarize`), тот же, что использует гейт проекта.

function ktmShell(command, cwd) {
  const result = spawnSync(command, {
    cwd,
    encoding: "utf8",
    shell: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  return { code: result.status, out: `${result.stdout || ""}${result.stderr || ""}` };
}

function ktmContainerUp(name) {
  const result = spawnSync("docker", ["ps", "--format", "{{.Names}}"], { encoding: "utf8" });
  if (result.status !== 0) return false;
  return String(result.stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .includes(name);
}

function ktmAlembicHead(root, migrationsDir) {
  const dir = path.join(root, migrationsDir || "backend/alembic/versions");
  if (!fs.existsSync(dir)) return null;
  const revisions = new Set();
  const revises = new Set();
  for (const name of fs.readdirSync(dir).filter((file) => file.endsWith(".py")).sort()) {
    const text = fs.readFileSync(path.join(dir, name), "utf8");
    const revision = /^revision[^=]*=\s*["']([^"']+)["']/m.exec(text)?.[1];
    if (!revision) continue;
    revisions.add(revision);
    const down = /^down_revision[^=]*=\s*(.+)$/m.exec(text)?.[1] ?? "";
    for (const match of down.matchAll(/["']([^"']+)["']/g)) revises.add(match[1]);
  }
  const heads = [...revisions].filter((revision) => !revises.has(revision));
  return heads.length ? heads.join(",") : null;
}

function ktmDbMigrated(root, spec) {
  const container = spec.container || "ktm2000-postgres-prod";
  if (!ktmContainerUp(container)) return { ok: false, detail: `нет контейнера ${container}` };
  const user = spec.user || "ktm2000_user";
  const database = spec.database || "ktm2000_prod";
  const result = spawnSync(
    "docker",
    [
      "exec",
      container,
      "psql",
      "-U",
      user,
      "-d",
      database,
      "-A",
      "-t",
      "-c",
      "select version_num from alembic_version order by version_num",
    ],
    { encoding: "utf8" },
  );
  if (result.status !== 0) {
    return { ok: false, detail: `alembic_version не прочитан: ${String(result.stderr || "").trim().split(/\r?\n/).slice(-1)[0] || "нет вывода"}` };
  }
  const actual = String(result.stdout || "").trim();
  const head = ktmAlembicHead(root, spec.migrationsDir);
  if (head && actual !== head) {
    return { ok: false, detail: `alembic ${actual || "нет"} ≠ голова ${head}` };
  }
  return { ok: true, detail: actual };
}

async function runKtmFormat(root, config, STEPS, opts) {
  const proven = config.proven || {};
  const proofRel = proven.file || config.docs?.proven || "docs/quality/proven-checks.json";
  const proofFile = path.join(root, proofRel);
  const readRecord = () =>
    fs.existsSync(proofFile)
      ? JSON.parse(fs.readFileSync(proofFile, "utf8"))
      : { steps: {}, exempt: {} };

  const summary = (record, { strict = true } = {}) => {
    const moduleRel = proven.coverageModule || "scripts/proof-coverage-core.mjs";
    const moduleAbs = path.resolve(root, moduleRel);
    if (!fs.existsSync(moduleAbs)) {
      throw new Error(`${moduleRel} не найден (proven.coverageModule)`);
    }
    return import(pathToFileURL(moduleAbs).href).then((mod) => {
      const result = mod.checkProofCoverage(record, { steps: STEPS.map((step) => step.name) });
      return { mod, result, strict };
    });
  };

  if (opts.coverage) {
    const record = readRecord();
    const { mod, result } = await summary(record);
    for (const warn of result.warnings) console.warn(`prove-checks: ! ${warn}`);
    if (result.problems.length) {
      for (const problem of result.problems) reportFail(problem);
      process.exit(1);
    }
    if (result.uncovered.length) {
      for (const name of result.uncovered) reportFail(`шаг \`${name}\` без доказательства в ${proofRel}`);
      process.exit(1);
    }
    reportOk(`${mod.summarize(result)}${result.warnings.length ? `; ${result.warnings.length} warn` : ""}`);
    return 0;
  }

  const probesRel = proven.probes || "scripts/prove-probes.mjs";
  const probesAbs = path.resolve(root, probesRel);
  if (!fs.existsSync(probesAbs)) {
    reportFail(`${probesRel} не найден (proven.probes)`);
    return 2;
  }
  const probesModule = await import(pathToFileURL(probesAbs).href);
  const PROBES = probesModule.PROBES;
  if (!Array.isArray(PROBES)) {
    reportFail(`${probesRel}: нет экспорта PROBES`);
    return 2;
  }
  const record = readRecord();

  if (opts.list) {
    for (const probe of PROBES) {
      console.log(`${probe.step.padEnd(28)} ${probe.heavy ? "heavy " : "      "}${probe.note}`);
    }
    for (const [name, entry] of Object.entries(record.exempt || {})) {
      const why = typeof entry === "string" ? entry : entry.reason;
      const term = typeof entry === "string" ? "без срока" : `до ${entry.expires}`;
      console.log(`${name.padEnd(28)} exempt ${term} — ${why}`);
    }
    return 0;
  }

  if (opts.dryRun) {
    const selected = PROBES.filter((p) =>
      opts.only ? opts.only.includes(p.step) : opts.heavy || !p.heavy,
    );
    for (const probe of selected) console.log(`prove-checks: plan ${probe.step} — ${probe.note}`);
    return 0;
  }

  const baseline = porcelain(root);
  if (baseline.length && !process.env.PROVE_ALLOW_DIRTY) {
    console.error(
      `prove-checks: дерево грязно (${baseline.length} путей) — пробник правит файлы и не имеет права\n` +
        `делать это поверх чужого WIP. Сначала закоммить или уйти в чистое дерево.\n` +
        `Если это осознанно (свои правки): PROVE_ALLOW_DIRTY=1 npm run prove-checks.`,
    );
    return 2;
  }

  const gateTemplate = proven.gate || [["scripts", "gate.mjs"].join("/"), "--only={step}"];

  function applyProbe(probe, state) {
    for (const w of probe.write || []) {
      const abs = path.join(root, w.path);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, w.content);
      state.created.push(abs);
    }
    for (const a of probe.append || []) {
      const abs = path.join(root, a.path);
      const original = fs.readFileSync(abs, "utf8");
      if (!state.backups.has(abs)) state.backups.set(abs, original);
      fs.writeFileSync(abs, original + a.content);
    }
    for (const m of probe.mutate || []) {
      const abs = path.join(root, m.path);
      const original = fs.readFileSync(abs, "utf8");
      if (!state.backups.has(abs)) state.backups.set(abs, original);
      const next = m.from === undefined ? m.to : original.replace(m.from, m.to);
      if (next === original)
        throw new Error(`мутация не применилась: в ${m.path} нет куска «${m.from}»`);
      fs.writeFileSync(abs, next);
    }
    for (const m of probe.mutateJson || []) {
      const abs = path.join(root, m.path);
      const original = fs.readFileSync(abs, "utf8");
      if (!state.backups.has(abs)) state.backups.set(abs, original);
      const doc = JSON.parse(original);
      m.apply(doc);
      fs.writeFileSync(abs, `${JSON.stringify(doc, null, 2)}\n`);
    }
    for (const t of probe.touch || []) {
      const abs = path.join(root, t.path);
      const stat = fs.statSync(abs);
      state.touched.set(abs, { atime: stat.atime, mtime: stat.mtime });
      fs.utimesSync(abs, t.mtime, t.mtime);
    }
  }

  function rollbackProbe(state) {
    for (const [abs, text] of state.backups) fs.writeFileSync(abs, text);
    state.backups.clear();
    for (const abs of state.created) fs.rmSync(abs, { force: true });
    state.created.length = 0;
    for (const [abs, times] of state.touched) fs.utimesSync(abs, times.atime, times.mtime);
    state.touched.clear();
  }

  function runProbe(probe) {
    if (probe.skip_if_absent && !fs.existsSync(path.join(root, probe.skip_if_absent))) {
      return { step: probe.step, status: "skip", detail: probe.skip_reason };
    }
    if (probe.skip_if_no_container && !ktmContainerUp(probe.skip_if_no_container)) {
      return { step: probe.step, status: "skip", detail: probe.skip_reason };
    }
    if (probe.skip_if_db_unmigrated) {
      const db = ktmDbMigrated(root, probe.skip_if_db_unmigrated);
      if (!db.ok) {
        return {
          step: probe.step,
          status: "skip",
          detail: `${probe.skip_reason || "прод-БД не мигрирована"}: ${db.detail}`,
        };
      }
    }
    const state = { backups: new Map(), created: [], touched: new Map() };
    try {
      applyProbe(probe, state);
    } catch (error) {
      rollbackProbe(state);
      return { step: probe.step, status: "error", detail: error.message };
    }
    const extra = probe.args ? probe.args.split(/\s+/).filter(Boolean) : [];
    const args = gateTemplate.map((arg) => String(arg).replace("{step}", probe.step));
    const result = spawnSync(process.execPath, [...args, ...extra], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    const out = `${result.stdout || ""}${result.stderr || ""}`;
    const code = result.status;
    rollbackProbe(state);
    const tailLine = out.trim().split(/\r?\n/).slice(-1)[0] || "";
    const verdict = (() => {
      if (code === 0)
        return {
          status: "red-не-доказан",
          detail: `шаг зелёный при внесённом нарушении (${probe.note}) — проверка ничего не ловит: ${tailLine}`,
        };
      if (!probe.expect.test(out))
        return {
          status: "red-чужой",
          detail: `шаг красный, но не по теме пробника (${probe.note}); ждали /${probe.expect}/: ${tailLine}`,
        };
      return {
        status: "ok",
        detail: `упал как надо (${probe.note}) — ${tailLine.slice(0, 160)}`,
      };
    })();
    const residue = porcelain(root).filter((line) => !baseline.includes(line));
    if (residue.length) {
      return {
        step: probe.step,
        status: "следы",
        detail: `после отката остались пути: ${residue.join(", ")} (исход пробника: ${verdict.status})`,
      };
    }
    return { step: probe.step, note: probe.note, ...verdict };
  }

  const selected = PROBES.filter((probe) =>
    opts.only ? opts.only.includes(probe.step) : opts.heavy || !probe.heavy,
  );
  const results = [];
  for (const probe of selected) {
    process.stderr.write(`▸ ${probe.step} … `);
    const result = runProbe(probe);
    process.stderr.write(`${result.status}\n`);
    results.push(result);
  }

  const failed = results.filter((result) => result.status !== "ok");
  const today = new Date().toLocaleDateString("sv-SE");
  if (opts.record) {
    const runCommand = opts.only
      ? `npm run prove-checks -- --only=${opts.only.join(",")}${opts.heavy ? " --heavy" : ""} --record`
      : `npm run prove-checks${opts.heavy ? " -- --heavy" : ""} --record (полный прогон)`;
    for (const result of results) {
      if (result.status !== "ok") continue;
      record.steps[result.step] = { proven_at: today, note: result.note, how: runCommand };
    }
    record.updated = today;
    fs.writeFileSync(proofFile, `${JSON.stringify(record, null, 2)}\n`);
  }

  if (opts.json) {
    console.log(
      JSON.stringify(
        { proven_at: today, recorded: opts.record, results, exempt: record.exempt || {} },
        null,
        2,
      ),
    );
  } else {
    for (const result of results) {
      console.log(
        `  ${{ ok: "✓", skip: "·", error: "✗", "red-не-доказан": "✗", "red-чужой": "⚠", следы: "✗" }[result.status] || "?"} ${result.step.padEnd(26)} ${result.status} — ${result.detail}`,
      );
    }
    console.log(
      failed.length
        ? `итог: ${failed.length} из ${results.length} пробников не доказали красный ход — см. строки выше`
        : `итог: ${results.length} пробников прошли (красный ход каждого подтверждён)`,
    );
    console.log(
      opts.record
        ? `журнал обновлён: ${proofFile}`
        : "журнал не тронут (read-only по умолчанию; обновить даты — npm run prove-checks -- --record)",
    );
  }
  return failed.length ? 1 : 0;
}

async function main() {
  const { configPath, opts } = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      "usage: node scripts/prove-checks.mjs [--coverage] [--dry-run] [--json] [--only a,b] [--include-e2e] [--heavy] [--record] [--list] [--config <path>]",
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

  if (format === "ktm") {
    process.exitCode = await runKtmFormat(root, config, STEPS, opts);
    return;
  }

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
