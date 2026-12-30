#!/usr/bin/env node
// Единый движок локального гейта (harness#19, фаза 2 канона ADR-023).
//
// Проект оставляет у себя данные шагов (STEPS) и тонкий адаптер: как найти
// инструмент, как собрать команду, что показать в doctor. Всё остальное —
// разбор CLI, выбор яруса, прогон, человекочитаемый вывод, JSON и код возврата —
// здесь, одинаково для harness и всех проектов.
//
// Контракт CLI:
//   node <gate> [--tier fast|gate|e2e] [--fast] [--e2e] [--only=a,b]
//               [--strict] [--keep-going] [--list] [--doctor] [--json]
//               [--dry-run] [--config <path>] [--help]
// Проектные расширения добавляет `config.parseExtra` (например, `--data`).
//
// Контракт шага: name, tier, command, what; опционально tool, cwd, env,
// timeout, requires, missingExitCodes, honorsStrict, file, check, missing,
// internal, serial, after. Движок ничего не правит в рабочем дереве.

import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const TIER_ORDER = { fast: 0, gate: 1, e2e: 2 };

/** Разбор строки команды на argv с поддержкой одинарных/двойных кавычек. */
function tokenizeCommand(command) {
  const argv = [];
  let current = "";
  let quote = null;
  let has = false;
  for (const ch of String(command)) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      has = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (has || current) argv.push(current);
      current = "";
      has = false;
      continue;
    }
    current += ch;
    has = true;
  }
  if (has || current) argv.push(current);
  return argv;
}

function formatDuration(ms) {
  if (ms === undefined || ms === null) return "—";
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`;
}

function tailLines(text, lines = 40) {
  const all = String(text ?? "").split(/\r?\n/);
  while (all.length && all[all.length - 1] === "") all.pop();
  return all.slice(Math.max(0, all.length - lines)).join("\n");
}

function colorize(code, text) {
  if (!process.stdout.isTTY || process.env.NO_COLOR) return text;
  return `\u001b[${code}m${text}\u001b[0m`;
}

const colors = {
  bold: (t) => colorize("1", t),
  dim: (t) => colorize("2", t),
  green: (t) => colorize("32", t),
  yellow: (t) => colorize("33", t),
  red: (t) => colorize("31", t),
};

function usage(defaultTier, extra = "") {
  return [
    `usage: node <gate> [--tier fast|gate|e2e] [--only a,b] [--strict] [--keep-going]`,
    `       [--list] [--doctor] [--json] [--dry-run] [--help]${extra ? ` ${extra}` : ""}`,
    `       ярус по умолчанию: ${defaultTier}`,
  ].join("\n");
}

function parseEngineArgs(argv, { defaultTier = "gate", parseExtra, extraUsage = "" } = {}) {
  const opts = {
    tier: defaultTier,
    strict: false,
    only: null,
    list: false,
    doctor: false,
    json: false,
    dryRun: false,
    keepGoing: true,
    help: false,
    concurrency: undefined,
  };
  let cursor = 0;
  while (cursor < argv.length) {
    const raw = argv[cursor];
    const next = () => argv[++cursor];
    if (raw === "--tier") {
      opts.tier = next();
    } else if (raw.startsWith("--tier=")) {
      opts.tier = raw.slice("--tier=".length);
    } else if (raw === "--fast") {
      opts.tier = "fast";
    } else if (raw === "--e2e") {
      opts.tier = "e2e";
    } else if (raw === "fast" || raw === "gate" || raw === "e2e") {
      opts.tier = raw;
    } else if (raw === "--only") {
      opts.only = String(next() ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (raw.startsWith("--only=")) {
      opts.only = raw
        .slice("--only=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    } else if (raw === "--strict") {
      opts.strict = true;
    } else if (raw === "--keep-going") {
      opts.keepGoing = true;
    } else if (raw === "--no-keep-going") {
      opts.keepGoing = false;
    } else if (raw === "--list") {
      opts.list = true;
    } else if (raw === "--doctor") {
      opts.doctor = true;
    } else if (raw === "--json") {
      opts.json = true;
    } else if (raw === "--dry-run") {
      opts.dryRun = true;
    } else if (raw === "--concurrency") {
      opts.concurrency = Number(next());
    } else if (raw.startsWith("--concurrency=")) {
      opts.concurrency = Number(raw.slice("--concurrency=".length));
    } else if (raw === "--help" || raw === "-h") {
      opts.help = true;
    } else if (parseExtra) {
      const consumed = parseExtra(raw, { next, opts, argv });
      if (consumed === false) throw new Error(`gate: неизвестный аргумент: ${raw}`);
    } else {
      throw new Error(`gate: неизвестный аргумент: ${raw}`);
    }
    cursor += 1;
  }
  return { opts, usage: usage(defaultTier, extraUsage) };
}

async function reachable(url, timeoutMs = 1500) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
    return response.ok || response.status < 500;
  } catch {
    return false;
  }
}

function defaultSelect(steps, opts, tierOrder = TIER_ORDER) {
  if (opts.only) return steps.filter((step) => opts.only.includes(step.name));
  const max = tierOrder[opts.tier];
  return steps.filter((step) => tierOrder[step.tier] <= max);
}

function spawnResolved(resolved, timeoutDefault) {
  return new Promise((resolve) => {
    const started = Date.now();
    const timeout = resolved.timeout ?? timeoutDefault;
    const child = resolved.argv
      ? spawn(resolved.command, resolved.argv, {
          cwd: resolved.cwd,
          env: resolved.env ?? process.env,
          windowsHide: true,
          shell: false,
        })
      : spawn(resolved.command, {
          cwd: resolved.cwd,
          env: resolved.env ?? process.env,
          windowsHide: true,
          shell: true,
        });
    let stdout = "";
    let stderr = "";
    let error = null;
    let settled = false;
    const timer = timeout
      ? setTimeout(() => {
          error = new Error(`timeout ${timeout} мс`);
          child.kill();
        }, timeout)
      : null;
    const finish = (status) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        result: { status, error },
        stdout,
        stderr,
        durationMs: Date.now() - started,
      });
    };
    child.stdout?.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    child.on("error", (err) => {
      error = err;
      finish(null);
    });
    child.on("close", (code) => finish(code));
  });
}

/**
 * Прогон гейта. Конфиг:
 *   root, steps, defaultTier, tiers, tierOrder, fastBudgetMs, concurrency,
 *   parseExtra, selectSteps, prepareStep, executeStep, doctor, dryRun,
 *   initialPost (например, проверка data-списка до прогона), postRun,
 *   computeExit, jsonExtra, helpExtra.
 */
async function runGate(config) {
  const {
    root,
    steps,
    defaultTier = "gate",
    tierOrder = TIER_ORDER,
    fastBudgetMs = 60_000,
    concurrency: defaultConcurrency = 1,
  } = config;
  let parsed;
  try {
    parsed = parseEngineArgs(process.argv.slice(2), {
      defaultTier,
      parseExtra: config.parseExtra,
      extraUsage: config.helpExtra,
    });
  } catch (error) {
    console.error(error.message);
    return 2;
  }
  const { opts, usage: usageText } = parsed;
  if (opts.help) {
    console.log(usageText);
    return 0;
  }
  if (config.validateOpts) {
    const problem = config.validateOpts(opts);
    if (problem) {
      console.error(problem);
      return 2;
    }
  }
  const knownTiers = config.tiers ?? Object.keys(tierOrder);
  if (!knownTiers.includes(opts.tier)) {
    console.error(`gate: неизвестный ярус «${opts.tier}» (${knownTiers.join("|")})`);
    return 2;
  }
  if (opts.list) {
    for (const step of steps) {
      console.log(`${String(step.tier).padEnd(4)} ${step.name.padEnd(24)} ${step.what ?? ""}`);
    }
    return 0;
  }
  if (opts.doctor) {
    if (config.doctor) {
      await config.doctor(opts, { root, steps });
      return process.exitCode ?? 0;
    }
    console.log("doctor");
    console.log(`  project: ${path.basename(root)}`);
    console.log(`  node: ${process.version}`);
    const dirty = spawnSync("git", ["status", "--porcelain"], { cwd: root, encoding: "utf8" });
    if ((dirty.stdout ?? "").trim()) console.log("  ! рабочее дерево грязное");
    return 0;
  }

  if (config.precheck) {
    const verdict = config.precheck(opts);
    if (verdict) {
      if (verdict.stderr) console.error(verdict.stderr);
      if (verdict.stdout) console.log(verdict.stdout);
      return verdict.code ?? 2;
    }
  }

  const known = new Set(steps.map((step) => step.name));
  if (opts.only) {
    if (opts.only.length === 0) {
      console.error("gate: пустой --only= — назовите шаги через запятую");
      return 2;
    }
    const unknown = opts.only.filter((name) => !known.has(name));
    if (unknown.length) {
      console.error(
        `gate: неизвестный шаг в --only: ${unknown.join(", ")}; есть: ${[...known].join(", ")}`,
      );
      return 2;
    }
  }

  const selected = config.selectSteps
    ? config.selectSteps(steps, opts)
    : defaultSelect(steps, opts, tierOrder);

  if (opts.dryRun) {
    if (config.dryRun) {
      const lines = config.dryRun(opts, selected, steps);
      for (const line of lines ?? []) console.log(line);
      return 0;
    }
    console.log(`gate --dry-run — tier ${opts.tier} — ${selected.length} steps`);
    for (const step of selected) console.log(`  ${step.name} (${step.tier})`);
    return 0;
  }

  if (!selected.length) {
    console.error("gate: ни один шаг не выбран");
    return 2;
  }

  const startedAt = Date.now();
  if (!opts.json) {
    console.log(
      `gate — tier=${opts.tier} — steps=${selected.length}${opts.strict ? " — strict" : ""}`,
    );
  }

  const results = [];
  let done = 0;
  const printResult = (step, outcome) => {
    done += 1;
    if (opts.json) return;
    const ok = outcome.status === "ok";
    const icon =
      outcome.status === "ok"
        ? colors.green("✔")
        : outcome.status === "missing" || outcome.status === "not-checked"
          ? colors.yellow("?")
          : colors.red("✖");
    const label = `${String(done).padStart(2)}/${String(selected.length).padEnd(2)} ${step.name}`;
    const line = `${icon} ${label.padEnd(40)} ${formatDuration(outcome.durationMs)}  ${outcome.status}`;
    console.log(outcome.reason && !ok ? `${line} — ${outcome.reason}` : line);
    if (!ok && outcome.output) {
      const text = tailLines(outcome.output, 40);
      if (text) console.log(text.replace(/^/gm, "      "));
    }
  };

  const execute = async (step) => {
    let outcome;
    let started = Date.now();
    try {
      if (config.executeStep) {
        outcome = await config.executeStep(step, { opts, root, config, engine: { tailLines } });
      } else if (typeof step.check === "function") {
        started = Date.now();
        const verdict = await step.check({ root, opts });
        const status = verdict?.status ?? (verdict?.ok ? "ok" : "fail");
        outcome = {
          status,
          durationMs: verdict?.durationMs ?? Date.now() - started,
          reason: verdict?.detail ?? verdict?.reason,
          output: verdict?.output ?? "",
        };
      } else if (step.missing) {
        outcome = { status: "missing", durationMs: 0, reason: step.missing, output: "" };
      } else if (step.internal) {
        if (!config.runInternal) {
          outcome = {
            status: "fail",
            durationMs: 0,
            reason: `неизвестная внутренняя проверка «${step.internal}»`,
            output: "",
          };
        } else {
          started = Date.now();
          const verdict = config.runInternal(step, { opts, root });
          outcome = {
            status: verdict.status ?? (verdict.ok ? "ok" : "fail"),
            durationMs: Date.now() - started,
            reason: verdict.detail ?? verdict.reason,
            output: verdict.output ?? "",
          };
        }
      } else {
        const prepared = config.prepareStep
          ? await config.prepareStep(step, { opts, root, config })
          : {
              command: step.command,
              cwd: path.resolve(root, step.cwd || "."),
              env: { ...process.env, ...step.env },
              timeout: step.timeout,
              shell: true,
            };
        if (prepared?.missing) {
          outcome = { status: "missing", durationMs: 0, reason: prepared.missing, output: "" };
        } else {
          if (step.requires) {
            let missingUrl = null;
            for (const url of step.requires) {
              if (!(await reachable(url))) {
                missingUrl = url;
                break;
              }
            }
            if (missingUrl) {
              outcome = {
                status: "missing",
                durationMs: 0,
                reason: `${missingUrl} не отвечает — подними стенд`,
                output: "",
              };
              return record(step, outcome);
            }
          }
          const { result, stdout, stderr, durationMs } = await spawnResolved(
            prepared,
            step.timeout ?? 600_000,
          );
          if (result.error) {
            outcome = {
              status: "missing",
              durationMs,
              reason: result.error.message,
              output: "",
            };
          } else if (result.status === 0) {
            outcome = { status: "ok", durationMs, reason: null, output: "" };
          } else if (step.missingExitCodes?.includes(result.status)) {
            outcome = {
              status: "missing",
              durationMs,
              reason: `код ${result.status}`,
              output: `${tailLines(stdout, 40)}${stderr ? `\n${tailLines(stderr, 10)}` : ""}`,
            };
          } else {
            outcome = {
              status: "fail",
              durationMs,
              reason: `код ${result.status}`,
              output: `${stdout}${stderr ? `\n${tailLines(stderr, 10)}` : ""}`,
            };
          }
        }
      }
    } catch (error) {
      outcome = { status: "fail", durationMs: 0, reason: error.message, output: "" };
    }
    return record(step, outcome);
  };

  const record = (step, outcome) => {
    const normalized = {
      name: step.name,
      tier: step.tier,
      ok: outcome.status === "ok",
      status: outcome.status,
      durationMs: Math.round(outcome.durationMs ?? 0),
      reason: outcome.reason ?? null,
    };
    const entry = { ...normalized, output: outcome.output ?? "" };
    results.push(entry);
    printResult(step, entry);
    return normalized;
  };

  // Серийные шаги — первыми (им нужен чистый каталог сборки), остальные —
  // в ограниченном пуле; зависимость `after` ждёт названные шаги.
  const finished = new Set();
  for (const step of selected.filter((s) => s.serial)) {
    await execute(step);
    finished.add(step.name);
  }
  const pending = selected.filter((s) => !s.serial);
  const selectedNames = new Set(selected.map((s) => s.name));
  const concurrency = Math.max(
    1,
    Math.min(opts.concurrency ?? defaultConcurrency, pending.length || 1),
  );
  const active = new Set();
  let stopScheduling = false;
  await new Promise((resolve, reject) => {
    const pump = () => {
      if (stopScheduling) {
        if (!active.size) resolve();
        return;
      }
      while (active.size < concurrency) {
        const index = pending.findIndex(
          (step) =>
            !step.after ||
            step.after.every((name) => finished.has(name) || !selectedNames.has(name)),
        );
        if (index === -1) break;
        const [step] = pending.splice(index, 1);
        active.add(step.name);
        execute(step)
          .then((r) => {
            finished.add(step.name);
            if (r.status === "fail" && !opts.keepGoing) stopScheduling = true;
          })
          .catch(reject)
          .finally(() => {
            active.delete(step.name);
            pump();
          });
      }
      if (!pending.length && active.size === 0) {
        resolve();
      } else if (!active.size && pending.length) {
        const waiting = pending
          .map((step) => `${step.name} (after ${(step.after ?? []).join(", ")})`)
          .join(", ");
        reject(new Error(`gate: невыполнимый порядок шагов: ${waiting}`));
      }
    };
    pump();
  });

  const elapsedMs = Date.now() - startedAt;
  const budgetMs = opts.tier === "fast" ? fastBudgetMs : null;
  const overBudget = Boolean(budgetMs && elapsedMs > budgetMs);
  const post = config.postRun
    ? await config.postRun({ opts, results, selected, elapsedMs, budgetMs, overBudget })
    : null;
  const postFail = post?.failCount ?? 0;
  const okCount = results.filter((r) => r.status === "ok").length;
  const failCount =
    results.filter((r) => r.status === "fail" || r.status === "timeout").length + postFail;
  const missingCount = results.filter((r) => r.status === "missing").length;
  const notCheckedCount = results.filter((r) => r.status === "not-checked").length;

  if (opts.json) {
    const extraJson = config.jsonExtra
      ? config.jsonExtra({ opts, results, elapsedMs, budgetMs })
      : {};
    console.log(
      JSON.stringify(
        {
          tier: opts.tier,
          strict: opts.strict,
          generated_at: new Date().toISOString(),
          elapsedMs,
          durationMs: elapsedMs,
          budgetMs,
          steps: results.map(({ output: _output, ...rest }) => rest),
          passed: okCount,
          failed: failCount,
          missing: missingCount,
          notChecked: notCheckedCount,
          totals: {
            steps: results.length,
            ok: okCount,
            fail: failCount,
            missing: missingCount,
            notChecked: notCheckedCount,
            seconds: Number((elapsedMs / 1000).toFixed(2)),
          },
          ...post?.json,
          ...extraJson,
        },
        null,
        2,
      ),
    );
  } else {
    for (const line of post?.lines ?? []) console.log(line);
    console.log("");
    const notChecked = notCheckedCount ? `, ${notCheckedCount} not-checked` : "";
    console.log(
      `итог: ${results.length} шагов, ${okCount} ok, ${failCount} fail, ${missingCount} missing${notChecked} — ${(elapsedMs / 1000).toFixed(1)} с`,
    );
    const failedNames = results
      .filter((r) => r.status === "fail" || r.status === "timeout")
      .map((r) => r.name);
    if (failedNames.length) console.log(`failed: ${failedNames.join(", ")}`);
    const missingNames = results.filter((r) => r.status === "missing").map((r) => r.name);
    if (missingNames.length) console.log(`missing: ${missingNames.join(", ")}`);
    const notCheckedNames = results.filter((r) => r.status === "not-checked").map((r) => r.name);
    if (notCheckedNames.length) console.log(`not-checked: ${notCheckedNames.join(", ")}`);
    if (budgetMs) {
      const message = overBudget
        ? `fast превысил бюджет: ${formatDuration(elapsedMs)} > ${formatDuration(budgetMs)}`
        : `budget fast: ${formatDuration(elapsedMs)} / ${formatDuration(budgetMs)}`;
      if (overBudget) console.log(colors.yellow(message));
      else console.log(colors.dim(message));
    }
  }

  let exitCode = failCount > 0 ? 1 : 0;
  if (opts.strict && missingCount > 0) exitCode = 1;
  if (config.computeExit) {
    const custom = config.computeExit({
      opts,
      results,
      okCount,
      failCount,
      missingCount,
      notCheckedCount,
      elapsedMs,
      budgetMs,
      overBudget,
      postFail,
    });
    if (typeof custom === "number") exitCode = custom;
    else if (custom === true) exitCode = 1;
  }
  return exitCode;
}

function isMainModule(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  return path.resolve(argv1) === path.resolve(fileURLToPath(metaUrl));
}

export const gateEngine = {
  runGate,
  isMainModule,
  colors,
  tokenizeCommand,
  formatDuration,
  tailLines,
};
