// Данные шагов гейта hrms (канонический движок — scripts/gate-engine.mjs).
// Контракт полей: name, tier, command, what; опционально tool, cwd, env,
// requires, missingExitCodes, timeout, hook, also.

export const STEPS = [
  {
    "name": "docs-sync",
    "tier": "fast",
    "command": "node scripts/check-docs.mjs",
    "what": "шаг в STEPS без строки в docs/quality/gates.md или строка без шага"
  },
  {
    "name": "docs-lint",
    "tier": "fast",
    "command": "rumdl check .",
    "what": "структурные дефекты Markdown (fences, списки, заголовки) и битые относительные ссылки",
    "tool": "rumdl",
    "timeout": 120000
  },
  {
    "name": "registry-check",
    "tier": "fast",
    "command": "node scripts/check-registry.mjs",
    "what": "версия в tools.json ≠ пин, инструмент без места запуска, шаг с инструментом без записи в реестре"
  },
  {
    "name": "canon-check",
    "tier": "fast",
    "command": "node scripts/check-canon.mjs",
    "what": "канонические копии гейта разошлись с scripts/gate-canon.json (sha256)"
  },
  {
    "name": "verify-profile-settings",
    "tier": "fast",
    "command": "python scripts/verify-profile-settings.py verify --strict",
    "what": "манифест версии ядра профиля разошёлся с кодом (strict)",
    "tool": "python"
  },
  {
    "name": "reactuse-diff",
    "tier": "fast",
    "command": "node scripts/reactuse-diff.mjs",
    "what": "новый ручной примитив (matchMedia, observers, clipboard) вместо @siberiacancode/reactuse"
  },
  {
    "name": "modern-web",
    "tier": "fast",
    "command": "node scripts/modern-web.mjs",
    "what": "новый legacy-паттерн веб-платформы сверх docs/quality/modern-web-baseline.json",
    "missingExitCodes": [
      2
    ],
    "timeout": 180000
  },
  {
    "name": "frontend-types",
    "tier": "fast",
    "command": "npm --prefix frontend run typecheck",
    "what": "ошибка типов TypeScript (tsc -b)",
    "timeout": 300000
  },
  {
    "name": "frontend-build",
    "tier": "fast",
    "command": "npm --prefix frontend run build:vite",
    "what": "production-сборка frontend (vite build) падает",
    "timeout": 600000
  },
  {
    "name": "frontend-unit",
    "tier": "gate",
    "command": "npm --prefix frontend run test",
    "what": "регрессия frontend (vitest)",
    "timeout": 600000
  },
  {
    "name": "backend-tests",
    "tier": "gate",
    "command": "npm run test:pytest",
    "what": "регрессия backend (pytest, своя изолированная БД)",
    "timeout": 900000
  },
  {
    "name": "e2e-smoke",
    "tier": "e2e",
    "command": "npm run test:e2e:smoke",
    "what": "сломан пользовательский путь (Playwright smoke)",
    "requires": [
      "http://127.0.0.1:8011/api/health",
      "http://localhost:5171/"
    ],
    "timeout": 900000
  }
];
