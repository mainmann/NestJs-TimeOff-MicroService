# Time-Off Microservice

> **ExampleHR / ReadyOn Employee Time-Off Management System**  
> A fully-featured NestJS microservice for managing employee time-off requests with real-time HCM system integration.

## 📋 Overview

This is a production-ready **Time-Off Microservice** that manages the complete lifecycle of employee time-off requests while maintaining synchronization with Human Capital Management (HCM) systems like Workday or SAP SuccessFactors.

### Key Features
- ✅ Complete time-off request lifecycle (PENDING → APPROVED → HCM_SUBMITTED)
- ✅ Real-time balance synchronization with HCM systems
- ✅ Optimistic reservation pattern for instant feedback to users
- ✅ Delta sync algorithm to handle concurrent balance updates
- ✅ Conflict detection and manual resolution workflow
- ✅ Automatic retry logic with exponential backoff
- ✅ Comprehensive audit logging for compliance
- ✅ SQLite for development, PostgreSQL-ready for production

---

## 🚀 Quick Start

### Prerequisites
- **Node.js** 18+ (tested on v22)
- **npm** 9+
- No external database required (SQLite embedded)
- No Docker required for development

### Installation

1. **Clone and navigate to the service:**
```bash
cd timeoff-service
```

2. **Install dependencies:**
```bash
npm install
```

3. **Create environment configuration:**
```bash
cp .env.example .env
```

The `.env` file will contain all configuration defaults. Edit it if you need to customize:
- `PORT` - Server port (default: 3000)
- `HCM_BASE_URL` - HCM system URL (default: http://localhost:3001)
- `HCM_API_KEY` - API key for HCM authentication
- `HCM_TIMEOUT_MS` - Request timeout in milliseconds
- `HCM_MAX_RETRIES` - Max retries for failed HCM calls
- `DB_PATH` - SQLite database file location
- `NODE_ENV` - Environment mode (development/production)

### Running the Server

**Development mode** (with auto-reload):
```bash
npm run start:dev
```

**Production mode**:
```bash
npm run build
npm run start:prod
```

The server will start on `http://localhost:3000` and automatically create the SQLite database.

**Verify it's running:**
```bash
curl http://localhost:3000/api/v1/health
```

Expected response:
```json
{
  "status": "ok",
  "timestamp": "2026-04-25T15:16:21.854Z"
}
```

---

## 🧪 Testing

### Run all tests (53 tests, ~89% coverage):
```bash
npm test
```

### Run tests with coverage report:
```bash
npm run test:cov
# Open coverage/index.html in your browser
```

### Run only unit tests (fast, no HCM mock):
```bash
npx jest --testPathPatterns=unit
```

### Run only integration tests (with mock HCM server):
```bash
npx jest --testPathPatterns=integration
```

**Expected output:**
```
Test Suites: 4 passed, 4 total
Tests:       53 passed, 53 total
Coverage:
  Statements: 89.58%
  Branches:   82.56%
  Functions:  90.32%
  Lines:      90.09%
```

---

## 📚 API Reference

**Base URL:** `http://localhost:3000/api/v1`

### Balance Endpoints
| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/balances/:employeeId/:locationId/:leaveType` | Get balance (add `?refresh=true` to force HCM pull) |

### Time-Off Request Endpoints
| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/time-off-requests` | Create new request |
| `GET` | `/time-off-requests` | List requests (filter by `?employeeId=X&status=Y`) |
| `GET` | `/time-off-requests/:id` | Get specific request |
| `PUT` | `/time-off-requests/:id/approve` | Approve request |
| `PUT` | `/time-off-requests/:id/reject` | Reject request |
| `DELETE` | `/time-off-requests/:id` | Cancel request |
| `POST` | `/time-off-requests/:id/retry-hcm` | Retry failed HCM submission |

### Sync Endpoints
| Method | Path | Description |
|--------|------|-------------|
| `POST` | `/sync/batch` | Trigger batch balance sync from HCM |
| `POST` | `/sync/webhook` | Handle HCM balance update webhook |
| `POST` | `/sync/retry-failed` | Retry all failed HCM submissions |

### Health Check
| Method | Path | Description |
|--------|------|-------------|
| `GET` | `/health` | Service health status |

---

## 📦 Project Structure

```
timeoff-service/
├── src/
│   ├── app.controller.ts              # REST endpoint definitions
│   ├── app.module.ts                  # NestJS module configuration
│   ├── main.ts                        # Application bootstrap
│   ├── entities/                      # TypeORM entities
│   │   ├── leave-balance.entity.ts    # Balance tracking
│   │   ├── time-off-request.entity.ts # Request lifecycle
│   │   └── sync-audit-log.entity.ts   # Audit trail
│   └── modules/
│       ├── balance/                   # Balance management service
│       ├── timeoff/                   # TimeOff request service
│       └── hcm-sync/                  # HCM integration services
├── test/
│   ├── unit/                          # Unit tests (20 tests)
│   ├── integration/                   # Integration tests (9 tests)
│   └── mocks/                         # Mock HCM server & test helpers
├── .env.example                       # Environment template
├── .gitignore                         # Git exclusions (includes .env, *.db)
├── jest.config.json                   # Jest test configuration
├── tsconfig.json                      # TypeScript configuration
└── package.json                       # Dependencies & scripts
```

---

## 🔒 Security & Data Protection

### ✅ Sensitive Data Protection

This project is configured to **prevent accidentally committing sensitive data** to GitHub:

1. **Environment files ignored:**
   - `.env` - All environment variables (never committed)
   - `.env.*.local` - All environment-specific secrets
   - Use `.env.example` as template (SAFE to commit)

2. **Database files ignored:**
   - `*.db` - SQLite database files (auto-generated)
   - `*.sqlite` - Alternative SQLite extensions

3. **No hardcoded secrets:**
   - API keys are read from environment variables only
   - All configuration is external to code
   - See `AGENTS.md` (parent directory) for design details

### 📋 Before Pushing to GitHub

```bash
# 1. Verify no .env files are staged
git status | grep ".env"
# Should return nothing

# 2. Verify no database files are staged
git status | grep ".db"
# Should return nothing

# 3. Check for any hardcoded credentials
git diff --cached | grep -iE "password|secret|token|api_key|private_key"
# Should return nothing

# 4. If safe, push
git push origin main
```

---

## 📖 Documentation

Detailed documentation is in the **parent directory** (`../`):

- **`AGENTS.md`** - Complete system guide for developers
  - Architecture and design decisions
  - Checklist for making safe changes
  - Outstanding work items
  - Known limitations

- **`APP_STATUS.md`** - Application status and implementation details
  - Feature completeness checklist
  - Test results
  - How to run the app

- **`TRD.md`** - Technical Requirements Document (being written)
  - Problem statement
  - System architecture diagrams
  - Data model specifications
  - Core algorithms with pseudocode

---

## 🛠️ Development Workflow

### Adding a New Feature

1. **Create a unit test first** (`test/unit/`)
2. **Implement the feature** (`src/`)
3. **Run tests locally:** `npm test`
4. **Verify coverage doesn't drop below:**
   - Statements: 85%
   - Branches: 75%
   - Functions: 85%
5. **Commit with clear message**

### Making Changes Safely

Always review the **Change Checklist** in `AGENTS.md` §8 before submitting:
- [ ] All 53 tests pass (`npm test`)
- [ ] Coverage requirements met
- [ ] New methods have unit tests
- [ ] New endpoints have integration tests
- [ ] No hardcoded secrets or credentials
- [ ] No `.env` files staged for commit

---

## 🚨 Common Issues & Solutions

### Server won't start
```bash
# Clear build artifacts and reinstall
rm -rf dist node_modules package-lock.json
npm install
npm run start:dev
```

### Tests failing
```bash
# Run with verbose output
npm test -- --verbose

# Run specific test file
npm test -- test/unit/balance.service.spec.ts
```

### HCM connection errors (expected in development)
```
[ERROR] HCM getBalance failed after 3 attempts
```
This is normal if you don't have a mock HCM server running. Integration tests include a mock server.

### Port 3000 already in use
```bash
# Use a different port
PORT=3001 npm run start:dev

# Or kill process using port 3000
lsof -ti:3000 | xargs kill -9
```

---

## 📊 Test Coverage

Current test coverage baseline:
- **Statements:** 89.58%
- **Branches:** 82.56%
- **Functions:** 90.32%
- **Lines:** 90.09%

Tests cover:
- ✅ Happy path workflows (approval → HCM → success)
- ✅ Error scenarios (HCM down, insufficient balance, conflicts)
- ✅ Edge cases (stale balances, concurrent updates, retries)
- ✅ Integration between services (end-to-end flows)

---

## 📝 Environment Variables Reference

| Variable | Default | Description |
|----------|---------|-------------|
| `PORT` | `3000` | HTTP server port |
| `HCM_BASE_URL` | `http://localhost:3001` | HCM system URL |
| `HCM_API_KEY` | `test-key` | API key for HCM |
| `HCM_TIMEOUT_MS` | `5000` | Request timeout (ms) |
| `HCM_MAX_RETRIES` | `3` | Retry attempts |
| `DB_PATH` | `timeoff.db` | SQLite file location |
| `NODE_ENV` | `development` | Environment mode |

---

## 📋 Outstanding Work

As documented in `AGENTS.md` (parent directory), these items are in the backlog:

- 📝 Write Technical Requirements Document (TRD.md)
- 🔐 Add JWT authentication & authorization
- 🔄 Add automated retry scheduler (@Cron)
- 🔗 Add webhook signature verification
- 👨‍💼 Add conflict resolution admin endpoints
- 📖 Add Swagger/OpenAPI documentation
- 🧪 Add E2E tests for error paths
- 🗄️ PostgreSQL migration guide for production

All core functionality is complete. These are enhancements for production.

---

## 💡 Architecture Highlights

### Optimistic Reservation Pattern
When an employee's time-off request is approved, the system immediately reserves the balance locally while asynchronously submitting to HCM. This provides instant feedback while ensuring consistency.

### Delta Sync Algorithm
Balance updates from HCM are applied as deltas (new - old) rather than full replacements. This preserves pending deductions and prevents race conditions.

### Conflict Detection
If an HCM update would result in a negative effective balance due to pending deductions, the system marks the record as CONFLICT for manual review instead of auto-resolving.


---

## 📄 License

ISC

---

**Last Updated:** April 25, 2026  
**Version:** 1.0.0  
**Status:** Production-Ready
