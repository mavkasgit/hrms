# Testing Guide HRMS

## Обзор тестов

В проекте **HRMS** — E2E на **Playwright**. Один канонический suite (E4 cutover: legacy удалён).

**Канон:** [`e2e/AGENTS.md`](../e2e/AGENTS.md) (слои, cleanup, selectors, auth, npm-скрипты).

| Набор | Где | Команда | Для чего |
|-------|-----|---------|----------|
| **Smoke** | tag `@smoke` | `npm run test:e2e:smoke` | быстрый gate (core pages / happy-path) |
| **API** | `e2e/api/` + tag `@api` | `npm run test:e2e:api` | HTTP-контракты, без кликов |
| **UI** | tag `@ui` | `npm run test:e2e:ui` | **клики / формы / POM — контроль процесса** |
| **Auth** | `e2e/auth/` | `npm run test:e2e:auth` | login без preloaded storage |
| **Regression** | setup + smoke + ui + api + auth | `npm run test:e2e:regression` | полный локальный прогон |
| **Все projects** | — | `npm run test:e2e` | все projects config |

## Cleanup policy (кратко)

Каждый create → **track** → teardown **delete**; prefix `e2e-`. Create without track = bug. **Нет** wipe всей БД; residual только после crash.

## Запуск тестов

```bash
# 1. Тестовое окружение (или DEV: npm run dev)
npm run docker:test:up

# 2. Слои
npm run test:e2e:smoke
npm run test:e2e:api
npm run test:e2e:ui
npm run test:e2e:auth
npm run test:e2e:regression

# Список без запуска
npx playwright test --list
```

### Dev vs test окружение (важно для локального прогона)

Локальный e2e-прогон идёт через **Vite dev server** (`E2E_BASE_URL=http://localhost:5171`), а его proxy `/api` настроен на **`http://127.0.0.1:8011`** (IPv4, `frontend/vite.config.ts`). На этом порту **конкурируют два бэкенда**:

| Кто | Адрес | Откуда | БД |
|-----|-------|--------|----|
| **dev-бэкенд** (uvicorn `--host 0.0.0.0 --port 8011`, `npm run dev`) | IPv4 `0.0.0.0:8011` | `127.0.0.1:8011` → **dev-бэкенд** | **dev** (`hrms_dev` на `:5435`) |
| **test-контейнер** (`hrms-backend-test`, `npm run docker:test:up`) | IPv6 `[::]:8011` | `::1:8011` (localhost → IPv6) | test (`hrms_test` на `:5432` внутри compose) |

Ключевое следствие: **`127.0.0.1:8011` = dev, а `::1:8011` / `localhost:8011` = тестовый контейнер**. На Windows `localhost` резолвится в IPv6 → может попасть в test-контейнер, поэтому vite-прокси и `E2E_API_URL` используют явный `127.0.0.1`.

**После правок backend-кода обязательно перезапускай dev-бэкенд** — uvicorn запускается **без `--reload`**, иначе e2e будут биться по старому коду (типичная ловушка: pytest зелёный, а e2e «не видит фикс»):

```bash
npm run dev:restart   # останавливает и перезапускает dev (DB + backend + frontend)
# или точечно: поднять uvicorn заново (см. npm run dev:backend)
```

Проверка, кто держит порт:

```powershell
Get-NetTCPConnection -LocalPort 8011 -State Listen | Select LocalAddress, LocalPort, OwningProcess
# 0.0.0.0:8011 → python (dev-бэкенд)
# [::]:8011     → com.docker.backend (test-контейнер)
```

Проверка, в какую БД реально пишет dev-бэкенд (данные созданных через API сотрудников):

```powershell
docker exec hrms-postgres psql -U hrms_user -d hrms_dev -c "SELECT id, name FROM employees ORDER BY id DESC LIMIT 3;"
```

> ⚠️ Из-за этой схемы **не** «чини» рассинхрон, гоняясь за конкретным `employee_id`: каждый e2e-тест создаёт **нового** сотрудника с `apiOps.uid()`. Ищи свежесозданную запись по последним id в dev-БД, а не фиксированный номер.

### Параллельный прогон (opt-in)

По умолчанию Playwright: **`workers: 1`**, `fullyParallel: false` (serial — контроль / debug).  
Multi-worker — **opt-in** через `PW_WORKERS` + **`E2E_BROWSER_MODE=managed`** (Playwright сам поднимает Chromium на worker).  
`E2E_BROWSER_MODE=cdp` + `PW_WORKERS>1` → **fail-fast** (shared CDP не обслуживает несколько workers).  
**Канонический smoke — workers: 1** (не задавать `PW_WORKERS` вместе с ним).

```bash
# serial (default) — контроль / debug
npm run test:e2e:ui
npm run test:e2e:smoke

# parallel opt-in (local; file-level, workers: 2)
npm run test:e2e:smoke:parallel
npm run test:e2e:ui:parallel
# optional: test-level parallel (PW_FULLY_PARALLEL=1) — riskier for OnlyOffice popups
```

Изоляция данных: `apiOps.uid()` → prefix `w{N}-` (`workerPrefix(parallelIndex)`), сущности `e2e-…`.  
Default multi-worker: **parallel by file** (`fullyParallel: false`); tests inside a file stay serial.

## Покрытие E2E (карта specs)

Канон написания тестов: **[e2e/AGENTS.md](../e2e/AGENTS.md)** (слои, cleanup, selectors, npm-скрипты).

| Project | Содержание |
|---------|------------|
| **setup** | admin login → storageState |
| **auth** | valid login + bad password (без storage) |
| **api** | catalog, errors, timesheet, vacation balance/periods smoke, order-type letter |
| **smoke** | nav, structure, employees CRUD, orders list shell, timesheet open, vacations happy |
| **ui** | structure/employees lifecycle, vacations/plan/add-days, absences, timesheet deeper, **orders OO** (create, hire/dismissal, edit-docx, group-drafts, other types), **import**, **settings** (users, holidays), **vacation adjustment tabs**, **notifications/statements**, **templates** smoke |

### OnlyOffice (важный сценарий)

`e2e/ui/order-onlyoffice-create.spec.ts` (+ hire/dismissal, other types, edit-docx, group-drafts):

```text
API: seed employee
→ UI /orders: выбрать сотрудника + тип (transfer) + номер
→ «Создать приказ» → popup draft /edit-docx
→ OnlyOffice + «Сохранить приказ» (forcesave + commit)
→ проверка в реестре / API
→ cleanup
```

Нужно для прогона: FE `:5171`, BE `:8000`, OnlyOffice DS (dev: `:8085`).

**Dev-чеклист OO** (ловушки, из-за которых редактор не загружается):

| Что | Значение | Почему |
|-----|----------|--------|
| `ONLYOFFICE_JWT_SECRET` backend'а = `JWT_SECRET` контейнера | `dev-onlyoffice-secret` (`.env.dev`) | иначе DS отклоняет config-токен |
| `ONLYOFFICE_JWT_SECRET` в `e2e/.env` | тот же секрет | иначе API-тесты колбэков получают 403 |
| `BACKEND_INTERNAL_CALLBACK_URL` | `http://host.docker.internal:8011` | DS в контейнере не видит `localhost:8011` — там он сам; файл и колбэки не скачиваются |
| `ONLYOFFICE_PUBLIC_URL` | `http://localhost:8085` | браузер грузит `api.js` с DS напрямую |

Проверка из контейнера: `docker exec hrms-onlyoffice curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer <token из config>" <document.url>` → 200.

### Backlog / техдолг

| # | Долг | Статус |
|---|------|--------|
| 1 | Backups restore | open — destructive; backend tests |
| 2 | Dashboard deep | open — shallow optional |
| 3 | Multi-worker full **ui** suite | ✅ `npm run test:e2e:ui:parallel` |
| 4 | Полный **ui** + OnlyOffice прогон | ✅ локально: `npm run test:e2e:ui` на стенде с Document Server |

## Backend (pytest)

### Postgres для pytest

PostgreSQL — **общая инфраструктура**, живёт независимо от тестового прогона:

| Что | Значение |
|-----|----------|
| Compose | `infra/compose/docker-compose.pytest.yml` (project `hrms-pytest-db`) |
| Контейнер | `hrms-postgres-pytest` |
| Host port | **5436** (`PYTEST_POSTGRES_PORT`, default; loopback `127.0.0.1` + `[::1]`) |
| User / pass / admin DB | `hrms_user` / `hrms_pass` / `postgres` |
| Статичная shared БД | `hrms_test` (для ручного serial-режима) |

```bash
npm run test:db:up      # docker compose up -d (общая инфраструктура)
npm run test:db:wait    # pg_isready в контейнере
npm run test:db:down    # остановить dedicated DB (вручную, НЕ из launcher)
npm run test:db:cleanup # orphan run-DB по TTL (24h) — после убитых прогонов
npm run test:db:cleanup-legacy  # одноразовая уборка старых per-module БД (dry-run → --apply)
```

### Изоляция — свойство команды (launcher)

`npm run test:pytest` — единственная точка входа. `scripts/test-run.ps1`
(launcher) генерирует `RUN_ID` (12 hex), создаёт эфемерную БД
`hrms_test_<runid>`, выставляет `TEST_RUN_ID` / `TEST_DB_NAME` /
`TEST_DATABASE_URL` и в `finally` **гарантированно** дропает только свою БД.
Несколько агентов могут гонять тесты параллельно — прогоны не пересекаются и
не дропают чужие БД. Подробности: [ADR-0005](adr/0005-test-db-per-run-launcher.md).

`backend/tests/conftest.py` run-DB **не создаёт и не удаляет** — только
подключается и изолирует схемы `t_<uuid8>` на модуль:

- schema `t_<uuid8>` на **модуль** внутри одной run-DB; в launcher-режиме
  схемы не дропаются (run-DB падает целиком в `finally` launcher'а), в ручном
  режиме на статичной `hrms_test` — `DROP SCHEMA` в teardown;

- per-test cleanup через **`HRMS_TEST_ISOLATION`**:

  | Значение | Поведение | Когда |
  |----------|-----------|--------|
  | `savepoint` (**default**) | outer transaction + nested savepoints; rollback после теста | обычный прогон (быстрее TRUNCATE) |
  | `truncate` | `TRUNCATE ... CASCADE` после теста | debug / сравнение / тесты с реальной видимостью commit |

- маркер `@pytest.mark.requires_truncate` — форс TRUNCATE для одного теста, если savepoint недостаточен.

Параллель: launcher запускает `pytest-xdist` + `--dist=loadfile`
(файл целиком на одном worker — схема модуля живёт в одном worker).

```bash
# через launcher (isolated run-DB :5436)
npm run test:pytest          # -n auto --dist=loadfile
npm run test:pytest:fast     # то же
npm run test:pytest:full     # serial -q
npm run test:pytest:lf       # --lf
npm run test:pytest -- -k db_isolation   # pass-through pytest args

# при нескольких параллельных агентах ограничьте workers:
PYTEST_NUM_WORKERS=4 npm run test:pytest

# ручная отладка (serial, общая статичная БД hrms_test, БЕЗ изоляции run-DB):
# параллельный pytest -n без launcher — ошибка (fail-fast).
npm run test:db:up      # общая инфраструктура должна быть поднята
cd backend
python -m pytest -q --durations=20
python -m pytest tests/test_db_isolation.py -q
# truncate mode:
$env:HRMS_TEST_ISOLATION='truncate'; python -m pytest tests/test_db_isolation.py -q
```

### Ручные тяжёлые прогоны

CI-воркфлоу удалены (ADR-021/022 в harness): тяжёлые проверки запускаются локально по команде.

#### Backend pytest

`npm run test:pytest` — launcher `scripts/test-run.ps1` создаёт изолированную per-run БД и дропает её в `finally`; полный serial-прогон — `npm run test:pytest:full`. Изолированную БД вручную можно создать через `python scripts/test-db.py create <name>` и удалить `python scripts/test-db.py drop <name>`.

#### E2E smoke (Playwright)

| | |
|--|--|
| **Команда** | `npm run test:e2e:smoke` (`setup` + `smoke`, workers: 1) |
| **Стенд** | `npm run docker:test:up` или `npm run dev` (frontend `:5171`, backend `:8011`) |
| **Вход** | break-glass (`E2E_ADMIN_USERNAME=admin` / `E2E_ADMIN_PASSWORD=dev`, `BREAK_GLASS_ENABLED=true`) |

#### E2E UI + OnlyOffice

Полный UI-набор с Document Server: поднимите стенд и контейнер OnlyOffice (`:8085`, см. раздел OnlyOffice выше), затем `npm run test:e2e:ui`. Полный гейт с браузерным smoke — `npm run gate:e2e`.

**Playwright knobs** (`playwright.config.ts`): переменная `CI` включает `forbidOnly`, `retries: 2` и `reuseExistingServer: false`; локально по умолчанию `retries: 0`.

## Auth для E2E

Auth — через **storageState** (`setup/auth.setup.ts` → `e2e/.auth/admin.json`).  
Project `auth` гоняет login без preloaded session. Hardcoded JWT удалён (E4).
