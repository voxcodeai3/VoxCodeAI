# VoxCodeAI QA & Security Test Report

**Date:** 2026-12-17  
**Project:** VoxCodeAI (`D:\Web dev\project_code\VoxCode`)  
**Stack audited:** React 19 + Vite 8 frontend, Express 5 + Mongoose 9 backend, MongoDB, JWT/OTP/Google OAuth authentication, OpenRouter/OpenAI-compatible AI model manager, Fish Audio/browser TTS, Web Speech recognition, Monaco editor.  
**Audit type:** End-to-end QA, API/security testing, regression verification, frontend build/lint and secret-safety review.

> **Note:** The reference document `VoxCode_project_report.docx` was not present in the workspace, so this audit was performed directly against the repository source and a live isolated backend instance.

---

## 1. Executive Summary

| Metric | Baseline (before fixes) | Final (after fixes) |
|---|---:|---:|
| Automated test cases defined | 476 | 476 |
| Executed | 474 | 474 |
| Passed | 404 | **474** |
| Failed | 70 | **0** |
| Blocked (external credentials/services) | 2 | **2** |
| Not Tested | 0 | **0** |
| Pass Rate (Passed / Executed × 100) | 85.2% | **100.0%** |

- **Final result:** 474/474 executed automated cases passed (**100.0%**), with **0 failures**.
- **2 cases are BLOCKED**, not passed: live Google OAuth redirect and live SMTP/Apps Script email delivery require external credentials that were intentionally left blank in the isolated QA environment.
- Blocked cases are excluded from the Pass Rate denominator and are never counted as passed.
- Live AI-provider calls, live Fish Audio TTS, and browser microphone/Web Speech audio tests were also unavailable in this environment; their validation/error paths were tested and passed, while live integration remains **BLOCKED** (see Section 6).
- All pre-existing uncommitted user changes in the working tree were preserved. No commits or pushes were made, and `.env` was never accessed.

---

## 2. Test Environment & Methodology

### Isolation and secret safety
- Ran an isolated backend instance on **port 5055** against a disposable MongoDB database: `mongodb://127.0.0.1:27017/voxcode_qa_test`.
- The QA launcher lives in a temp directory outside the repository and starts the server with that temp directory as `cwd`, so `dotenv` cannot load the user's `backend/.env`.
- All provider, OAuth, SMTP/Apps Script, Fish Audio and TTS secrets were explicitly blanked via environment variables; only variable names were referenced.
- The user's `.env` file was never read, printed, copied, modified or staged.
- Deterministic seed fixtures were recreated before the final clean run (`seed-qa.js`): 7 users (super admin, limited admin, manager admin, target admin, two students, Google-only user), 3 learning paths (published/draft/inactive), 2 stages, 4 topics (including draft), 2 lessons, 5 questions, 1 assessment, 1 stack, technologies and a course.
- Suites were executed sequentially from a fresh seed in order 01 → 06, because admin/learning/project/assessment suites intentionally mutate test fixtures and settings.
- The test harness uses Node's built-in `fetch`/FormData and isolated `mongoose`/JWT helpers from the backend's installed modules; no new dependencies or test framework were added.

### Reproduction
From the QA temp directory:
```text
node seed-qa.js
node qa-server.js            # isolated server on port 5055
node 01-auth-security.js
node 02-admin-platform.js
node 03-learning-core.js
node 04-projects-files-versions.js
node 05-assessments-practice-quiz-interviews.js
node 06-ai-conversations-tts.js
node inspect-results.js results-*.json
```

---

## 3. Results by Suite

| Suite | Area | Total | Passed | Failed | Blocked | Not Tested | Pass Rate |
|---|---|---:|---:|---:|---:|---:|---:|
| `01-auth-security.js` | Auth & Session Security | 63 | 62 | 0 | 1 | 0 | 100.0% |
| `02-admin-platform.js` | Admin, RBAC & Platform Settings | 74 | 73 | 0 | 1 | 0 | 100.0% |
| `03-learning-core.js` | Learning Paths, Roadmap & Foundation | 106 | 106 | 0 | 0 | 0 | 100.0% |
| `04-projects-files-versions.js` | Projects, Files & Versions | 74 | 74 | 0 | 0 | 0 | 100.0% |
| `05-assessments-practice-quiz-interviews.js` | Assessments, Practice, Teaching, Quiz & Interviews | 116 | 116 | 0 | 0 | 0 | 100.0% |
| `06-ai-conversations-tts.js` | AI Chat, Conversations & TTS | 43 | 43 | 0 | 0 | 0 | 100.0% |
| **Total** | **All automated suites** | **476** | **474** | **0** | **2** | **0** | **100.0%** |

---

## 4. Results by Module

| Module prefix | Area | Total | Passed | Failed | Blocked |
|---|---|---:|---:|---:|---:|
| AUTH | Authentication & Session Security | 63 | 62 | 0 | 1 |
| ADM | Admin, RBAC & Platform Settings | 74 | 73 | 0 | 1 |
| LRN | Learning Paths, Roadmap, Foundation & Learning Memory | 106 | 106 | 0 | 0 |
| PRJ | Projects, Files, Sandbox, Import/Export & Versions | 74 | 74 | 0 | 0 |
| ASM | Adaptive Assessments | 29 | 29 | 0 | 0 |
| PRC | Code Practice | 18 | 18 | 0 | 0 |
| TCH | Teaching Sessions | 15 | 15 | 0 | 0 |
| QZ | Mini Quizzes | 21 | 21 | 0 | 0 |
| INT | Interviews | 33 | 33 | 0 | 0 |
| AIT | AI Chat & Provider Configuration | 18 | 18 | 0 | 0 |
| CNV | Conversations CRUD & Ownership | 18 | 18 | 0 | 0 |
| TTS | Text-to-Speech | 7 | 7 | 0 | 0 |
| **Total** | | **476** | **474** | **0** | **2** |

---

## 5. Defects Fixed and Security Hardening

All fixes were targeted and minimal, preserving the existing architecture, API shapes/status behavior expected by the application, and pre-existing user work. The final regression run above was executed after all fixes.

### 5.1 Critical — Untrusted JavaScript execution / sandbox escape
- **Files:** `backend/utils/sandbox.js` (new), `backend/controllers/projectController.js`, `backend/services/adaptiveAssessmentService.js`
- Added an isolated V8 `vm` context (`runInSandbox`) with code generation from strings disabled, no `eval`/`Function`, no host objects/timers, and a 2000 ms timeout.
- `POST /api/projects/:id/run` now executes project files via the safe sandbox instead of `new Function` / raw evaluation.
- Adaptive assessment coding-question evaluation also now uses the safe sandbox (with test-case `input` support) instead of `new Function`, closing a server-side RCE vector through submitted answers.
- **Verified:** `PRJ-070` (console output capture), `PRJ-071` (runtime error), `PRJ-072` (blocks `setTimeout.constructor` process escape), `PRJ-073` (blocks Function-constructor escape), `PRJ-074` (infinite loop terminated ~2 s).

### 5.2 High — Path traversal, unsafe upload paths and folder deletion
- **Files:** `backend/controllers/projectController.js`, `backend/models/Project.js`
- Validated folder/file names, parent paths, final paths, move destinations and overwrite targets to block traversal and separators.
- Multer import configured with `preservePath: true`; import preview/files reject or skip traversal paths and sensitive/generated files (`.env`, `node_modules/**`, private keys/PEM).
- Export validates `folderPath` (non-existent folder → 400 rather than exporting everything or leaking errors).
- Fixed folder deletion to remove the folder entry itself and all descendants, with accurate deleted file/folder counts.
- `Project.findProject` rejects invalid ObjectIds cleanly instead of throwing 500s.
- **Verified:** `PRJ-032`, `PRJ-042/043`, `PRJ-046/047`, `PRJ-051`, `PRJ-056/057`, `PRJ-061/062`, `PRJ-080..085`.

### 5.3 High — Authorization, ownership and IDOR protections
- **Assessment attempts:** `adaptiveAssessmentService.js` / `assessmentController.js` — submit-answer, complete-attempt and result access enforce attempt ownership; invalid ids → 400/404; missing assessments/attempts → 404; malformed question/attempt ids never 500.
- **Assessments answer leak:** first/active question payloads strip `correctAnswer`, `solution`, `testCases`, `hints` and `explanation` until appropriate review/completion.
- **Practice / projects:** exercise start rejects unattached project; exercise completion verifies project ownership before saving progress.
- **Learning memory / dashboard:** progress save validates path/lesson relationship; project progress verifies project ownership; onboarding and active-path updates accept only valid published/active paths.
- **Conversations & interviews:** invalid ids and invalid interview index/count values rejected; cross-user access returns 404/403 consistently.
- **Admin user deletion:** cascade now deletes `Conversation` records by the actual `userId` field (previously a wrong `user` key left conversation data behind).
- **Verified:** `ASM-016/017/020/024/027/028`, `PRC-008/024`, `LRN-072/117/126/152/154`, `CNV-005/010/012`, `INT-007/008/009/010/011`, `ADM-106`.

### 5.4 High — Draft/inactive/non-member content access and platform enforcement
- **Roadmap/foundation:** rejects draft, unpublished or inactive paths/topics; invalid ids return 400/404.
- **Practice / mini-quiz / teaching / progress:** reject draft topics, inactive or unpublished paths, stages not belonging to the path, and topics not in the published roadmap.
- **Platform settings middleware:** maintenance mode blocks non-exempt API routes (including login) with 503; `aiTeacherEnabled=false` blocks `/api/ai` with 503 and code `AI_TEACHER_DISABLED`; exempt test/admin/platform status routes behave as designed.
- **Admin search:** user search escapes regex metacharacters, preventing Mongo regex errors/injection (invalid patterns return normal 200 empty results, not 500).
- **Verified:** `LRN-012/026/027/041/042/132/154`, `PRC-003/006`, `QZ-004`, `TCH-003/004`, `ADM-021/079/080/082`, `PRJ-020..025`.

### 5.5 Medium — Validation, data integrity and error handling
- **Assessment skill results:** fixed `difficultyBreakdown` initialization bug that crashed answer submission with a 500 for a newly seen skill (`ASM-021/022/024`).
- **Resume progress:** `/api/learning/memory/resume` now computes `progressPercent` from completed vs. total published lessons in the active path (previously hardcoded to 0); returns the most recently progressed lesson (`LRN-118`).
- **Transactions/status codes:** assessment/curriculum/version controllers map service errors to correct 4xx statuses; `ProjectVersion` validates `source`/`aiAction` enums and rejects invalid ids.
- **Version folder fidelity:** `ProjectVersion` schema and create/restore/backup/AI-checkpoint flows preserve `isFolder` entries so restore/compare/checkpoint snapshots do not turn folders into files.
- **Learner profile:** `preferredLanguages` requires an array, trims/filters values and removes duplicates.
- **Global API hardening:** malformed JSON → 400 JSON, oversized JSON → 413 JSON, unknown `/api` route → 404 JSON (instead of HTML/stack/500).
- **Verified:** `ASM-021/022/024/025/029`, `LRN-084/118/123/125/126`, `PRJ-100..116`, `AUTH-080/081/082`.

### 5.6 Pre-existing user work preserved
The working tree already contained uncommitted user modifications before QA began. They were left intact and not reverted:
- `backend/.env.example` (AI model backoff/status documentation comments)
- `backend/routes/adminRoutes.js` (AI model diagnostics endpoints; QA added regex escaping and cascade fix around existing work)
- `backend/services/aiService.js` (model failure recording/failover behavior)
- `backend/services/interviewService.js` (model failure recording)
- `backend/services/modelManager.js` (model backoff/status/probe support)
- `frontend/src/pages/Admin.jsx` (AI Models status card)

The QA changes listed above remain uncommitted in the working tree; no commit, push or branch operation was performed.

---

## 6. Blocked and Environment-Limited Checks

These items are **BLOCKED**, not passed. They require real credentials, reachable external services or a browser/audio device that are intentionally absent from the QA environment.

| Check | Reason blocked | Tested fallback / adjacent behavior |
|---|---|---|
| `AUTH-073` Live Google OAuth redirect | `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` intentionally blank; live Google consent cannot be exercised | Callback error/tampered-state/cancelled-mode handling passed (`AUTH-070..072`); Google-only account password login behavior passed (`AUTH-035/036`). |
| `ADM-111` Live OTP / password-reset email via SMTP or Apps Script | SMTP/Apps Script credentials blank; outbound email unavailable | OTP generation, verification, throttling, expiry, brute-force lockout, reset and diagnostics endpoint all tested and passed (`AUTH-013..051`, `ADM-110`). |
| Live AI provider inference (chat, hints, review, teaching messages, interview generation/evaluation) | All AI model/provider keys blank by design | Unconfigured-provider behavior and fallbacks passed (`AIT-023..026`, `PRC-011..014`, `TCH-012`, `INT-014/017/018/026`); model list/reset/test diagnostics passed (`ADM-090..092`, `AIT-027`). |
| Live Fish Audio / remote TTS synthesis | `TTS_API_KEY` / provider credentials blank | TTS status, input validation, max length and 503 `TTS_NOT_CONFIGURED` fallback passed (`TTS-001..007`). |
| Real browser microphone, Web Speech STT and audible playback | Headless API/Node harness has no browser audio device or live speech service; UI build/lint only | Frontend production build and lint passed; `VoiceContext` static behavior reviewed; no browser audio E2E executed. |

`VoxCode_project_report.docx` was not found in the workspace; it is noted as a missing reference input rather than a passing test.

---

## 7. Frontend Build, Lint & Secret Safety Checks

- **Backend syntax check:** 23/23 changed/new backend JavaScript files passed `node --check`.
- **Frontend production build:** `npm run build` succeeded (Vite 8, 2535 modules transformed; `dist/index.html`, CSS and JS bundles emitted). One non-blocking chunk-size warning remains (main JS bundle ~1.13 MB / ~300 kB gzip) — pre-existing optimization opportunity.
- **Frontend lint:** `npm run lint` (oxlint) exited successfully with **0 errors**; only warnings remain (unused imports/variables, React hooks dependency warnings, React Compiler purity/ref warnings, `set-state-in-effect` suggestions across existing components, including pre-existing warnings in `Admin.jsx`).
- **Secret scan:** scanned 212 tracked/source files (excluding `.env`; never read) with patterns for OpenAI-like keys, Google API keys, GitHub tokens, AWS keys, private keys, QA-only secrets and `VITE_*` secret variables. **0 real secrets found.** One false positive was the existing slug `python-flask-html-css-javascript` (contains substring `sk-html-css-javascript`).
- **Tracked env files:** only `backend/.env.example` and `frontend/.env.example` are tracked; both contain placeholders only (`frontend/.env.example` has only `VITE_API_URL=http://localhost:5000/api`). `.env` is not tracked and `.gitignore` covers `.env`, `.env.*` with `!.env.example`.
- **Working tree:** only intended backend/frontend source changes plus new `backend/utils/sandbox.js` are present; no QA artifacts, logs or secrets were added to the repository.

---

## 8. Residual Risks & Recommendations

1. **Run live integration smoke tests** in a non-production environment once Google OAuth, SMTP/Apps Script, AI provider, Fish Audio and browser microphone credentials/devices are available. Those areas remain BLOCKED here.
2. **Commit the QA suites into a durable test location/CI** (the harness currently lives in a temp directory outside the repo) so regressions are caught automatically before release.
3. **Review OTP console logging in the test/development transport** (`AUTH-014` relies on it). Ensure OTP codes are never logged in production and consider suppressing the console fallback outside `NODE_ENV=test`.
4. **Frontend hygiene:** address the existing lint warnings (unused variables/imports, hook dependency arrays, React Compiler warnings) and consider route-level code splitting for the large main bundle.
5. **Secret hygiene before any commit/push:** continue to keep `.env` untracked and only commit placeholder `.env.example` values; note `backend/.env.example` now documents model backoff/status behavior.

---

## 9. Full Test-Case Matrix (476 cases)

Status legend: **PASS** = executed and verified; **FAIL** = executed and failed; **BLOCKED** = not executed due to missing external credentials/services (never counted as passed); **SKIP** = not executed.

### 01-auth-security.js — Auth & Session Security (63 cases: 62 passed, 0 failed, 1 blocked)

| ID | Test case | Status | Evidence / notes |
|---|---|---|---|
| AUTH-001 | GET /api/test health returns 200 | PASS | status=200 |
| AUTH-002 | GET / root health reports db connected | PASS | status=200 body={"status":"ok","service":"VoxCode backend","db":"connected"} |
| AUTH-003 | GET /api/platform/status is public and returns safe booleans | PASS | status=200 body={"allowRegistration":true,"maintenanceMode":false,"aiTeacherEnabled":true,"voiceAIEnabled":true} |
| AUTH-004 | CORS allows configured frontend origin with credentials | PASS | acao=http://localhost:5173 acac=true |
| AUTH-005 | CORS does not reflect arbitrary evil origin | PASS | acao=http://localhost:5173 |
| AUTH-010 | Register rejects missing name (400) | PASS | status=400 body={"message":"Name is required"} |
| AUTH-011 | Register rejects invalid email (400) | PASS | status=400 |
| AUTH-012 | Register rejects password < 8 chars (400) | PASS | status=400 |
| AUTH-013 | Register valid user returns 201 and pending only | PASS | status=201 |
| AUTH-014 | OTP generated and logged (test transport) | PASS | otpFound=true |
| AUTH-015 | Duplicate pending registration throttled 429 | PASS | status=429 |
| AUTH-016 | Login before verification returns 403 EMAIL_UNVERIFIED | PASS | status=403 code=EMAIL_UNVERIFIED |
| AUTH-017 | Login unverified with wrong password is generic 401 | PASS | status=401 |
| AUTH-018 | Verify email rejects wrong OTP (400) | PASS | status=400 |
| AUTH-019 | Failed OTP increments verificationAttempts | PASS | attempts=1 |
| AUTH-020 | Verify email with correct OTP creates verified account + JWT | PASS | status=200 token=true |
| AUTH-021 | OTP cannot be reused after verification | PASS | status=400 msg=Email is already verified. |
| AUTH-022 | Verified user can log in | PASS | status=200 |
| AUTH-023 | Register existing account returns 409 | PASS | status=409 |
| AUTH-024 | Register brute-test account 201 | PASS | status=201 |
| AUTH-025 | OTP locked after 5 failed attempts even with correct code (429) | PASS | status=429 msg=Too many failed attempts. Please request a new code. |
| AUTH-026 | Expired OTP rejected (400) | PASS | status=400 msg=Verification code has expired. Please request a new one. |
| AUTH-027 | Resend within 60s throttled (429) | PASS | status=429 |
| AUTH-028 | Resend after cooldown returns 200 with new OTP | PASS | status=200 changed=true |
| AUTH-029 | Resent OTP verifies successfully | PASS | status=200 |
| AUTH-030 | Resend for unknown email is generic 200 (no enumeration) | PASS | status=200 |
| AUTH-031 | Resend for already verified account returns 400 | PASS | status=400 |
| AUTH-032 | Login missing credentials => 400 | PASS | status=400 |
| AUTH-033 | Login wrong password => 401 | PASS | status=401 |
| AUTH-034 | Login unknown email => generic 401 | PASS | status=401 msg=Invalid email or password. |
| AUTH-035 | Google-only account password login => 403 USE_GOOGLE | PASS | status=403 code=USE_GOOGLE |
| AUTH-036 | Google-only account has no password credential | PASS | status=403 code=USE_GOOGLE |
| AUTH-037 | Student blocked from admin portal login (403) | PASS | status=403 |
| AUTH-038 | Admin can log in via admin portal | PASS | status=200 role=admin |
| AUTH-039 | Super admin can log in via admin portal | PASS | status=200 |
| AUTH-040 | Forgot password unknown email returns generic 200 | PASS | status=200 |
| AUTH-041 | Forgot password for known user returns 200 + code | PASS | status=200 codeFound=true |
| AUTH-042 | Forgot password immediate repeat throttled (429) | PASS | status=429 |
| AUTH-043 | Reset password rejects short password (400) | PASS | status=400 |
| AUTH-044 | Reset password rejects wrong code (400) | PASS | status=400 |
| AUTH-045 | Reset password rejects expired code (400) | PASS | status=400 |
| AUTH-046 | Forgot password re-request after cooldown issues new code | PASS | status=200 |
| AUTH-047 | Reset attempts capped at 5 (429) | PASS | status=429 msg=Too many failed attempts. Please request a new code. |
| AUTH-048 | Reset password succeeds with valid code | PASS | status=200 msg=Password has been successfully reset. Check your inbox for a confirmation email. |
| AUTH-049 | Old password no longer works after reset | PASS | status=401 |
| AUTH-050 | New password works after reset | PASS | status=200 |
| AUTH-051 | Reset code cannot be reused | PASS | status=400 |
| AUTH-060 | GET /api/auth/me without token => 401 | PASS | status=401 |
| AUTH-061 | GET /api/auth/me invalid token => 401 | PASS | status=401 |
| AUTH-062 | GET /api/auth/me expired token => 401 | PASS | status=401 |
| AUTH-063 | GET /api/auth/me wrong-signature token => 401 | PASS | status=401 |
| AUTH-064 | GET /api/auth/me token for nonexistent user => 401 | PASS | status=401 |
| AUTH-065 | GET /api/auth/me valid student token => user payload without password | PASS | status=200 |
| AUTH-066 | Student/default portal login still works for admin account (role in payload) | PASS | status=200 |
| AUTH-067 | Email diagnostics requires admin; student denied 403 | PASS | status=403 |
| AUTH-068 | Email diagnostics without auth => 401 | PASS | status=401 |
| AUTH-070 | Google callback without code redirects with error | PASS | status=302 loc=http://localhost:5173/oauth/callback?mode=student&error=Google+authentication+was+cancelled. |
| AUTH-071 | Google callback tampered state rejected with redirect error | PASS | status=302 loc=http://localhost:5173/oauth/callback?mode=student&error=Your+sign-in+session+expired.+Please+try+again. |
| AUTH-072 | Google callback cancelled preserves mode in redirect | PASS | status=302 loc=http://localhost:5173/oauth/callback?mode=admin&error=Google+authentication+was+cancelled. |
| AUTH-073 | Google OAuth live redirect | BLOCKED | GOOGLE_CLIENT_ID/SECRET unset in QA server; live OAuth cannot be exercised |
| AUTH-080 | Malformed JSON returns 400 (not 500) | PASS | status=400 body={"message":"Invalid JSON payload."} |
| AUTH-081 | Oversized JSON body returns 413 (not 500) | PASS | status=413 body={"message":"Request payload too large."} |
| AUTH-082 | Unknown API route returns JSON 404 (not HTML stack) | PASS | status=404 ct=application/json; charset=utf-8 |

### 02-admin-platform.js — Admin, RBAC & Platform Settings (74 cases: 73 passed, 0 failed, 1 blocked)

| ID | Test case | Status | Evidence / notes |
|---|---|---|---|
| ADM-001 | Admin fixture logins succeed | PASS | tokens=5/5 |
| ADM-002 | All admin routes reject unauthenticated requests with 401 | PASS | endpoints=15 |
| ADM-003 | All admin routes reject student tokens with 403 | PASS | endpoints=15 |
| ADM-010 | Limited admin GET /me succeeds with effective permissions | PASS | status=200 |
| ADM-011 | Limited admin with viewUsers can read stats | PASS | status=200 |
| ADM-012 | Limited admin with viewUsers can list users | PASS | status=200 total=10 |
| ADM-013 | User list never exposes password hashes | PASS | no bcrypt strings in response |
| ADM-014 | Limited admin can view user detail with learning summary | PASS | status=200 |
| ADM-015 | Admin user detail rejects invalid ObjectId with 400 | PASS | status=400 |
| ADM-016 | Admin user detail unknown id returns 404 | PASS | status=404 |
| ADM-017 | Limited admin denied all permission-gated admin actions (403) | PASS | gates=8 |
| ADM-018 | Manager admin with manageAdmins can list admins | PASS | status=200 count=4 |
| ADM-019 | Manager admin without manageSettings denied settings (403) | PASS | status=403 |
| ADM-020 | User search by literal term works | PASS | status=200 returned=1 |
| ADM-021 | User search with invalid regex returns 400/200, never 500 | PASS | status=200 body={"users":[],"pagination":{"page":1,"limit":20,"total":0,"pages":0}} |
| ADM-022 | User role filter returns only admins | PASS | status=200 count=3 |
| ADM-023 | Pagination clamps limit to 50 and page to >=1 | PASS | limit=50 page=1 |
| ADM-030 | Admin without manageAdmins cannot promote user (403) | PASS | status=403 |
| ADM-031 | Manager cannot grant permission it lacks (403) | PASS | status=403 msg=You cannot grant permissions you do not have. |
| ADM-032 | Unknown permission key rejected (400) | PASS | status=400 |
| ADM-033 | Non-boolean permission value rejected (400) | PASS | status=400 |
| ADM-034 | Manager can promote student with permissions it holds | PASS | status=200 body={"message":"QA Promote is now an admin.","user":{"id":"6b237947bab7f09c914c547c","name":"QA Promote","email":"qa.promote |
| ADM-035 | Manager cannot escalate target admin permissions (403) | PASS | status=403 |
| ADM-036 | Manager can update target permissions within its own set | PASS | status=200 |
| ADM-037 | Super admin permissions cannot be modified even by another super admin (403) | PASS | status=403 |
| ADM-038 | Permissions cannot be edited for non-admin student (400) | PASS | status=400 |
| ADM-039 | Super admin cannot be demoted via role route (403) | PASS | status=403 |
| ADM-040 | Other super admin target protected from role change (403) | PASS | status=403 |
| ADM-041 | Cannot assign super_admin via role route (400) | PASS | status=400 |
| ADM-042 | Admin cannot change own role (400/403) | PASS | status=400 |
| ADM-043 | Admin cannot change own permissions (400) | PASS | status=400 |
| ADM-044 | Promoted user admin token accesses /api/admin/me | PASS | status=200 |
| ADM-045 | Manager can demote target admin to student | PASS | status=200 |
| ADM-046 | Demoted admin token immediately loses admin access (403) | PASS | status=403 |
| ADM-047 | Role route invalid ObjectId => 400 | PASS | status=400 |
| ADM-048 | Role route unknown user => 404 | PASS | status=404 |
| ADM-050 | Admin profile rejects empty name (400) | PASS | status=400 |
| ADM-051 | Admin profile rejects 1-char name (400) | PASS | status=400 |
| ADM-052 | Admin profile rejects >50-char name (400) | PASS | status=400 |
| ADM-053 | Admin profile updates valid name | PASS | status=200 |
| ADM-054 | Admin password rejects <8 chars (400) | PASS | status=400 |
| ADM-055 | Admin password rejects mismatch (400) | PASS | status=400 |
| ADM-056 | Admin password rejects wrong current password (401) | PASS | status=401 |
| ADM-057 | Admin password change succeeds (200) | PASS | status=200 |
| ADM-058 | Old admin password rejected after change | PASS | status=401 |
| ADM-059 | New admin password works | PASS | status=200 |
| ADM-060 | Admin password can be restored | PASS | status=200 |
| ADM-070 | Super admin reads platform settings | PASS | status=200 |
| ADM-071 | Settings patch with no keys => 400 | PASS | status=400 |
| ADM-072 | Settings patch rejects unknown keys (400) | PASS | status=400 |
| ADM-073 | Settings patch rejects wrong type (400) | PASS | status=400 |
| ADM-074 | Settings patch rejects non-string defaultAIModel (400) | PASS | status=400 |
| ADM-075 | Settings patch disables registration | PASS | status=200 |
| ADM-076 | Public platform status reflects allowRegistration=false | PASS | body={"allowRegistration":false,"maintenanceMode":false,"aiTeacherEnabled":true,"voiceAIEnabled":true} |
| ADM-077 | Registration rejected 403 while allowRegistration=false | PASS | status=403 |
| ADM-078 | Settings patch enables maintenanceMode | PASS | status=200 |
| ADM-079 | Maintenance mode actually blocks student API access (503/403) | PASS | status=503 |
| ADM-080 | Maintenance mode blocks student login or marks status | PASS | status=503 |
| ADM-081 | Settings patch disables aiTeacherEnabled | PASS | status=200 |
| ADM-082 | aiTeacherEnabled=false blocks AI chat (403/503 feature disabled) | PASS | status=503 body={"message":"AI teacher is currently disabled.","code":"AI_TEACHER_DISABLED"} |
| ADM-090 | GET admin AI models returns model list | PASS | status=200 models=0 |
| ADM-091 | POST admin AI models/test handles empty pool gracefully | PASS | status=200 msg=No AI models are configured on the server. |
| ADM-092 | POST admin AI models/reset succeeds | PASS | status=200 msg=Cleared status for 0 model(s). |
| ADM-100 | Admin without deleteUsers cannot delete user (403) | PASS | status=403 |
| ADM-101 | Manager admin without deleteUsers cannot delete user (403) | PASS | status=403 |
| ADM-102 | Admin cannot delete own account (400) | PASS | status=400 |
| ADM-103 | Delete user invalid id => 400 | PASS | status=400 |
| ADM-104 | Delete unknown user => 404 | PASS | status=404 |
| ADM-105 | Super admin deletes disposable user (200) | PASS | status=200 |
| ADM-106 | Deleting user cascades projects, conversations, memory, sessions | PASS | remaining=false,false,false,false,false |
| ADM-107 | Deleted user's token no longer authenticates (401) | PASS | status=401 |
| ADM-108 | Admin with deleteUsers cannot delete super_admin (403) | PASS | status=403 |
| ADM-110 | Admin email diagnostics endpoint responds without crashing | PASS | status=200 keys=appsScriptConfigured,appsScript,smtpHost,from,transports |
| ADM-111 | Live OTP/password-reset email delivery through SMTP/Apps Script | BLOCKED | Email provider credentials intentionally unset in QA environment |

### 03-learning-core.js — Learning Paths, Roadmap & Foundation (106 cases: 106 passed, 0 failed, 0 blocked)

| ID | Test case | Status | Evidence / notes |
|---|---|---|---|
| LRN-001 | Student tokens available for learning tests | PASS | tokens=2/2 |
| LRN-002 | All protected learning routes reject no-token with 401 | PASS | routes=49 |
| LRN-010 | List learning paths returns published paths only | PASS | status=200 count=2 |
| LRN-011 | Get published learning path returns path with courses | PASS | status=200 |
| LRN-012 | Get draft learning path by id returns 404 | PASS | status=404 |
| LRN-013 | Get learning path invalid id returns 400 | PASS | status=400 |
| LRN-020 | Foundation categories returns 7 categories | PASS | status=200 count=7 |
| LRN-021 | Foundation technologies type filter works | PASS | status=200 count=1 |
| LRN-022 | Foundation technology by slug returns record | PASS | status=200 |
| LRN-023 | Foundation unknown technology slug returns 404 | PASS | status=404 |
| LRN-024 | Foundation paths rejects invalid category (400) | PASS | status=400 |
| LRN-025 | Foundation paths category filter returns published QA path with curriculum counts | PASS | status=200 body=[{"_id":"6b237934c17b1443494947e2","title":"QA Inactive Path","slug":"qa-inactive-path","description":"Inactive QA path","difficulty": |
| LRN-026 | Foundation path detail does not expose draft path (404) | PASS | status=404 slug=undefined |
| LRN-027 | Foundation path detail does not expose inactive path (404) | PASS | status=404 active=undefined |
| LRN-028 | Foundation path stages returns 2 published stages | PASS | status=200 count=2 |
| LRN-029 | Foundation stage topics returns 2 published topics | PASS | status=200 count=2 |
| LRN-030 | Foundation stages invalid path id returns 400 | PASS | status=400 |
| LRN-031 | Foundation topics invalid stage id returns 400 | PASS | status=400 |
| LRN-040 | Roadmap for published path returns stages + 3 topics | PASS | status=200 total=3 |
| LRN-041 | Roadmap rejects draft path (404/400) | PASS | status=404 |
| LRN-042 | Roadmap rejects inactive path (404/400) | PASS | status=404 |
| LRN-043 | Roadmap invalid path id => 400 | PASS | status=400 |
| LRN-044 | Roadmap unknown path => 404 | PASS | status=404 |
| LRN-045 | Roadmap next after topic 1 is topic 2 | PASS | status=200 body={"next":{"id":"6b237934c17b1443494947e7","title":"QA Functions","slug":"qa-functions","description":"Functions and scope","order":1,"e |
| LRN-046 | Roadmap previous before topic 2 is topic 1 | PASS | status=200 body={"previous":{"id":"6b237934c17b1443494947e6","title":"QA Variables","slug":"qa-variables","description":"Variables and let/const","ord |
| LRN-047 | Roadmap context for topic 1 returns path/current | PASS | status=200 |
| LRN-048 | Roadmap position works without explicit topic | PASS | status=200 |
| LRN-049 | Roadmap next invalid topic id => 400 | PASS | status=400 |
| LRN-050 | Roadmap/current without active path returns hasActivePath=false | PASS | status=200 body={"hasActivePath":false,"message":"No active learning path"} |
| LRN-060 | GET learning state creates/returns memory | PASS | status=200 |
| LRN-061 | PATCH learning state rejects disallowed field (400) | PASS | status=400 |
| LRN-062 | PATCH learning state rejects invalid path id (400) | PASS | status=400 |
| LRN-063 | PATCH learning state unknown path => 404 | PASS | status=404 |
| LRN-064 | PATCH learning state accepts valid path/stage/topic/lesson/level | PASS | status=200 |
| LRN-065 | PATCH learning state rejects invalid level (400) | PASS | status=400 |
| LRN-066 | PATCH learning state rejects invalid stage id (400) | PASS | status=400 |
| LRN-067 | PATCH learning state unknown topic => 404 | PASS | status=404 |
| LRN-068 | PATCH learning state rejects invalid exercise lesson id (400) | PASS | status=400 |
| LRN-069 | PATCH learning state rejects invalid session status (400) | PASS | status=400 |
| LRN-070 | PATCH learning state rejects >30 weak topics (400) | PASS | status=400 |
| LRN-071 | PATCH weakTopicsDetailed sanitizes invalid entries/severity/count | PASS | status=200 body=[{"topicId":null,"topicName":"QA Variables","topic":"QA Variables","learningPath":null,"reason":"","strength":"weak","severity":"low", |
| LRN-072 | PATCH learning state cannot attach another user's project (404) | PASS | status=404 |
| LRN-073 | PATCH learning state can attach own project | PASS | status=200 |
| LRN-074 | GET learning/current returns compact state with counts | PASS | status=200 |
| LRN-080 | Learner profile GET returns defaults | PASS | status=200 |
| LRN-081 | Learner profile rejects non-array preferredLanguages (400) | PASS | status=400 |
| LRN-082 | Learner profile rejects invalid experience level (400) | PASS | status=400 |
| LRN-083 | Learner profile rejects invalid teaching style (400) | PASS | status=400 |
| LRN-084 | Learner profile accepts valid fields and sanitizes arrays | PASS | status=200 langs=["javascript","react"] |
| LRN-090 | Setup goals returns goal list | PASS | status=200 count=11 |
| LRN-091 | Setup stacks without goal => 400 | PASS | status=400 |
| LRN-092 | Setup stacks by goal returns QA stack or empty list | PASS | status=200 count=1 |
| LRN-093 | Setup technologies returns available tech | PASS | status=200 |
| LRN-094 | Setup stack curriculum resolves QA stack | PASS | status=200 body={"stack":{"_id":"6b237934c17b1443494947de","name":"QA Full Stack","slug":"qa-fullstack","goal":"fullstack","description":"QA stack","t |
| LRN-095 | Setup unknown stack curriculum => 404 | PASS | status=404 |
| LRN-096 | Setup profile GET creates profile | PASS | status=200 |
| LRN-097 | Setup profile POST saves onboarding | PASS | status=200 |
| LRN-098 | Setup start without onboarding => 400 | PASS | status=400 |
| LRN-099 | Setup start unknown stack => 404 or graceful 200 | PASS | status=404 body={"message":"Stack not found"} |
| LRN-110 | GET learning memory returns user's memory | PASS | status=200 |
| LRN-111 | Resume without progress returns hasProgress=false | PASS | status=200 |
| LRN-112 | Memory progress invalid lessonId => 400 | PASS | status=400 |
| LRN-113 | Memory progress invalid status => 400 | PASS | status=400 |
| LRN-114 | Memory progress unknown lesson => 404 | PASS | status=404 |
| LRN-115 | Memory progress completes lesson 1 and derives stage/path | PASS | status=200 |
| LRN-116 | Completing all stage lessons marks stage completed | PASS | status=200 stages=["6b237934c17b1443494947e3"] |
| LRN-117 | Memory progress rejects path that does not contain lesson (400) | PASS | status=400 |
| LRN-118 | Resume after progress returns current lesson and numeric progressPercent | PASS | status=200 lesson=6b237934c17b1443494947eb pct=100 |
| LRN-119 | Add weak topic rejects empty topic (400) | PASS | status=400 |
| LRN-120 | Add weak topic stores string | PASS | status=200 |
| LRN-121 | Add duplicate weak topic does not duplicate | PASS | status=200 |
| LRN-122 | Save exercise appends result | PASS | status=200 |
| LRN-123 | Save exercise rejects non-numeric score with 400 | PASS | status=400 |
| LRN-124 | Save quiz appends result | PASS | status=200 |
| LRN-125 | Save project progress rejects invalid status (400) | PASS | status=400 |
| LRN-126 | Save project progress cannot reference another user's project (400/404) | PASS | status=404 |
| LRN-127 | GET weak topics returns list | PASS | status=200 |
| LRN-130 | Progress event invalid type => 400 | PASS | status=400 |
| LRN-131 | Progress event valid topic_started => 201 | PASS | status=201 |
| LRN-132 | Progress event rejects topic not in path (400) | PASS | status=400 |
| LRN-133 | Progress event invalid pathId => 400 | PASS | status=400 |
| LRN-134 | Progress mistake requires concept (400) | PASS | status=400 |
| LRN-135 | Progress mistake records and returns count | PASS | status=201 body={"mistake":{"concept":"Closures","mistakeCount":1}} |
| LRN-136 | Repeated mistake increments count | PASS | status=201 count=2 |
| LRN-137 | Progress mistake unknown topic => 404 | PASS | status=404 |
| LRN-138 | Progress check returns progression object | PASS | status=200 |
| LRN-139 | Progress check invalid path => 400 | PASS | status=400 |
| LRN-140 | Complete topic without ids => 400 | PASS | status=400 |
| LRN-141 | Complete topic valid => 200 | PASS | status=200 |
| LRN-142 | Review list returns items array | PASS | status=200 |
| LRN-143 | Mark topic reviewed returns reviewed flag | PASS | status=200 |
| LRN-144 | Mark reviewed invalid path => 400 | PASS | status=400 |
| LRN-145 | Progress summary for path returns roadmap counts | PASS | status=200 body={"path":{"id":"6b237934c17b1443494947e0","title":"QA Published Path"},"completed":1,"total":3,"percent":33,"currentTopic":"6b237934c17 |
| LRN-146 | Progress summary invalid path => 400 | PASS | status=400 |
| LRN-150 | Learning dashboard returns aggregate fields | PASS | status=200 |
| LRN-151 | Dashboard onboarding saves profile and active path | PASS | status=200 |
| LRN-152 | Dashboard onboarding rejects invalid activePathId (400) | PASS | status=400 |
| LRN-153 | Calendar returns 7 day entries | PASS | status=200 |
| LRN-154 | Set active path rejects draft path (400/404) | PASS | status=404 |
| LRN-155 | Set active path accepts published path | PASS | status=200 |
| LRN-156 | Analytics dashboard returns overview/topics shape | PASS | status=200 |
| LRN-157 | Analytics rebuild returns totalSessions | PASS | status=200 |
| LRN-158 | Recommendations returns array | PASS | status=200 count=0 |
| LRN-160 | Student2 learning state is independent from student1 | PASS | status=200 |
| LRN-161 | Student2 memory is independent (no student1 weak topics) | PASS | status=200 |
| LRN-162 | Student2 position does not leak student1 current topic | PASS | status=200 current=null |

### 04-projects-files-versions.js — Projects, Files & Versions (74 cases: 74 passed, 0 failed, 0 blocked)

| ID | Test case | Status | Evidence / notes |
|---|---|---|---|
| PRJ-001 | GET projects without token => 401 | PASS | status=401 |
| PRJ-002 | Unknown project route unauthenticated => 401 | PASS | status=401 |
| PRJ-010 | GET templates lists templates with file counts | PASS | status=200 |
| PRJ-011 | Create project empty name => 400 | PASS | status=400 |
| PRJ-012 | Create project name >100 chars => 400 | PASS | status=400 |
| PRJ-013 | Create project from javascript template => 201 | PASS | status=201 body={"message":"Project created successfully","project":{"id":"6b23794b3fc0a654079698cc","name":"QA JS Project"}} |
| PRJ-014 | List projects includes newly created project | PASS | status=200 |
| PRJ-015 | Get own project returns files from template | PASS | status=200 files=2 |
| PRJ-016 | Get project invalid id => 400/404 (not 500) | PASS | status=404 |
| PRJ-020 | Other user cannot GET project (404) | PASS | status=404 |
| PRJ-021 | Other user cannot PATCH project (404) | PASS | status=404 |
| PRJ-022 | Other user cannot DELETE project (404) | PASS | status=404 |
| PRJ-023 | Other user cannot duplicate project (404) | PASS | status=404 |
| PRJ-024 | Other user cannot export project (404) | PASS | status=404 |
| PRJ-025 | Other user cannot run project code (404) | PASS | status=404 |
| PRJ-030 | Update with stale version => 409 | PASS | status=409 |
| PRJ-031 | Update project with matching version => 200 | PASS | status=200 body={"message":"Project saved.","version":2,"updatedAt":"2026-12-17T05:55:23.256Z"} |
| PRJ-032 | Update project rejects traversal file path (400) | PASS | status=400 |
| PRJ-033 | Update project rejects non-array files (400) | PASS | status=400 |
| PRJ-040 | Create folder src => 201 | PASS | status=201 body={"message":"Folder created.","path":"src"} |
| PRJ-041 | Duplicate folder => 400 | PASS | status=400 |
| PRJ-042 | Create folder rejects traversal parentPath (400) | PASS | status=400 |
| PRJ-043 | Create folder rejects traversal name (400) | PASS | status=400 |
| PRJ-044 | Create file in src folder => 201 path src/util.js | PASS | status=201 body={"message":"File created.","path":"src/util.js"} |
| PRJ-045 | Duplicate file path => 400 | PASS | status=400 |
| PRJ-046 | Create file rejects traversal parentPath (400) | PASS | status=400 |
| PRJ-047 | Create file rejects path separator in name (400) | PASS | status=400 |
| PRJ-050 | Rename file in folder keeps folder path | PASS | status=200 body={"message":"Renamed.","oldPath":"src/util.js","newPath":"src/tools.js"} |
| PRJ-051 | Rename rejects slash in newName (400) | PASS | status=400 |
| PRJ-052 | Rename missing file => 404 | PASS | status=404 |
| PRJ-053 | Rename folder updates folder path | PASS | status=200 |
| PRJ-054 | Rename folder updates child file paths | PASS | paths=main.js,package.json,src,src/tools.js,src/core,src/core/a.js |
| PRJ-055 | Move file to destination => 200 | PASS | status=200 body={"message":"Moved.","oldPath":"src/core/a.js","newPath":"src/a.js"} |
| PRJ-056 | Move folder into itself => 400 | PASS | status=400 |
| PRJ-057 | Move rejects traversal destinationPath (400) | PASS | status=400 |
| PRJ-058 | Move file when destination name free => 200 | PASS | status=200 |
| PRJ-059 | Move conflict without overwrite => 400 NAME_CONFLICT | PASS | status=400 body={"message":"A file or folder with that name already exists at the destination.","code":"NAME_CONFLICT"} |
| PRJ-060 | Move conflict with overwrite => 200 | PASS | status=200 |
| PRJ-061 | Delete folder removes folder and children | PASS | status=200 body={"message":"Deleted.","deletedFiles":1,"deletedFolders":1} |
| PRJ-062 | Deleted folder children gone | PASS | paths=main.js,package.json,src,src/tools.js |
| PRJ-063 | Delete missing file => 404 | PASS | status=404 |
| PRJ-070 | Run JS file captures console output | PASS | status=200 body={"output":"hello 2","error":null,"language":"javascript","file":"run.js"} |
| PRJ-071 | Run JS syntax/runtime error returns error field (200) | PASS | status=200 body={"output":"","error":"boom","language":"javascript","file":"err.js"} |
| PRJ-072 | Run JS sandbox blocks host process escape via setTimeout | PASS | status=200 body={"output":"","error":"setTimeout is not defined","language":"javascript","file":"escape1.js"} |
| PRJ-073 | Run JS sandbox blocks Function-constructor process escape | PASS | status=200 body={"output":"","error":"Code generation from strings disallowed for this context","language":"javascript","file":"escape2.js"} |
| PRJ-074 | Run JS infinite loop terminated by timeout | PASS | status=200 ms=2007 error=Script execution timed out after 2000ms |
| PRJ-075 | Run missing file => 404 | PASS | status=404 |
| PRJ-080 | Import uploads text file and skips sensitive/generated files | PASS | status=200 body={"message":"1 file(s) imported, 3 skipped.","imported":["imported.js"],"skipped":[".env","node_modules/pkg/index.js","key.pem"]} |
| PRJ-081 | Import duplicate existing path is skipped | PASS | status=200 body={"message":"No new files imported. 1 file(s) already existed or were unsupported.","imported":[],"skipped":["imported.js"]} |
| PRJ-082 | Import does not store traversal path | PASS | status=200 paths=main.js,package.json,src,src/tools.js,run.js,err.js,escape1.js,escape2.js,loop.js,imported.js |
| PRJ-083 | Import into other user's project => 404 | PASS | status=404 |
| PRJ-084 | Export project returns application/zip with PK magic | PASS | status=200 ct=application/zip bytes=1352 |
| PRJ-085 | Export non-existent folder returns 400 | PASS | status=400 |
| PRJ-090 | Rename project => 200 | PASS | status=200 |
| PRJ-091 | Duplicate project => 201 | PASS | status=201 |
| PRJ-092 | Delete own project => 200 | PASS | status=200 |
| PRJ-093 | Deleted project => 404 | PASS | status=404 |
| PRJ-100 | Create version => 201 with versionNumber 1 | PASS | status=201 body={"message":"Version created successfully","version":{"id":"6b23794d3fc0a654079698cf","versionNumber":1,"message":"Initial snapshot","s |
| PRJ-101 | List versions returns created version | PASS | status=200 |
| PRJ-102 | Get version returns snapshot files | PASS | status=200 |
| PRJ-103 | Version snapshot preserves folder entries (isFolder) | PASS | files=[{"name":"components","path":"components","content":"","language":"plaintext","isFolder":true},{"name":"App.js","path":"components/App.js","cont |
| PRJ-104 | Other user cannot list versions of project (404) | PASS | status=404 |
| PRJ-105 | Other user cannot read version snapshot (404) | PASS | status=404 |
| PRJ-106 | Other user cannot restore version (404) | PASS | status=404 |
| PRJ-107 | Create second version => versionNumber 2 | PASS | status=201 |
| PRJ-108 | Compare versions reports modified/added files | PASS | status=200 diffs=[{"path":"components/App.js","status":"modified","before":"const App = 1;","after":"const App = 2;"},{"path":"main.js","status":"modi |
| PRJ-109 | Compare versions missing to => 400 | PASS | status=400 |
| PRJ-110 | Restore version => 200 with restored content | PASS | status=200 |
| PRJ-111 | Restore version preserves folder entries (isFolder) | PASS | files=[{"name":"components","path":"components","content":"","language":"plaintext","isFolder":true},{"name":"App.js","path":"components/App.js","cont |
| PRJ-112 | Restore creates backup version | PASS | status=200 count=3 |
| PRJ-113 | Restore unknown version => 404 | PASS | status=404 |
| PRJ-114 | Create version invalid source rejected (400 or falls back safely) | PASS | status=400 |
| PRJ-115 | Create AI checkpoint => 201 | PASS | status=201 body={"message":"AI checkpoint created","version":{"id":"6b23794d3fc0a654079698d2","versionNumber":4}} |
| PRJ-116 | AI checkpoint snapshot preserves folder entries (isFolder) | PASS | files=[{"name":"components","path":"components","content":"","language":"plaintext","isFolder":true},{"name":"App.js","path":"components/App.js","cont |

### 05-assessments-practice-quiz-interviews.js — Assessments, Practice, Teaching, Quiz & Interviews (116 cases: 116 passed, 0 failed, 0 blocked)

| ID | Test case | Status | Evidence / notes |
|---|---|---|---|
| ASM-001 | List assessments returns published assessment | PASS | status=200 |
| ASM-002 | Assessments require auth (401) | PASS | status=401 |
| ASM-003 | Get assessment by id => 200 | PASS | status=200 |
| ASM-004 | Get assessment invalid id => 400/404 (not 500) | PASS | status=400 |
| ASM-005 | Get unknown assessment => 404 | PASS | status=404 |
| ASM-006 | Get placement assessment for skill => 200 | PASS | status=200 |
| ASM-007 | My attempts returns array | PASS | status=200 |
| ASM-008 | Weak skills returns weak/strong arrays | PASS | status=200 |
| ASM-010 | Start attempt invalid assessment id => 400/404 (not 500) | PASS | status=400 |
| ASM-011 | Start attempt unknown assessment => 404 (not 500) | PASS | status=404 |
| ASM-012 | Start attempt returns attempt and first safe question | PASS | status=200 body={"attempt":{"user":"6b237934c17b1443494947d8","assessment":"6b237934c17b1443494947ec","score":0,"totalQuestions":2,"percentage":0,"cur |
| ASM-013 | First question omits solution/testCases/correctAnswer | PASS | keys=_id,type,prompt,skill,category,difficulty,options,code,language,tags,createdAt,updatedAt |
| ASM-014 | Starting again resumes existing active attempt | PASS | status=200 |
| ASM-015 | Get own attempt => 200 | PASS | status=200 |
| ASM-016 | Other user cannot get attempt (404) | PASS | status=404 |
| ASM-017 | Get attempt invalid id => 400/404 (not 500) | PASS | status=400 |
| ASM-020 | Other user cannot submit answer to another user's attempt (403/404) | PASS | status=403 body={"message":"Not authorized to access this attempt"} |
| ASM-021 | Submit answer on own attempt succeeds with correct=true | PASS | status=200 body={"correct":true,"score":1,"feedback":"Correct!","explanation":"const declares a block-scoped variable.","correctAnswer":"A variable"," |
| ASM-022 | Second answer submission on same attempt works (or is rejected cleanly) | PASS | status=200 |
| ASM-023 | Submit answer with invalid question id returns 4xx (not 500) | PASS | status=400 |
| ASM-024 | Attempt after answers contains recorded answers | PASS | status=200 answers=2 |
| ASM-025 | Complete own attempt => 200 completed with percentage | PASS | status=200 body={"_id":"6b23794e3fc0a654079698d3","user":"6b237934c17b1443494947d8","assessment":"6b237934c17b1443494947ec","score":1,"totalQuestions" |
| ASM-026 | Own result returns summary and passed boolean | PASS | status=200 |
| ASM-027 | Other user cannot read attempt result (403/404) | PASS | status=404 |
| ASM-028 | Other user cannot complete another user's attempt (403/404) | PASS | status=404 |
| ASM-029 | Complete attempt invalid id => 4xx not 500 | PASS | status=400 |
| ASM-030 | Start review rejects non-array skills (400) | PASS | status=400 |
| ASM-031 | Start review returns assessment or null message | PASS | status=200 body={"title":"Review: qa-javascript","description":"Practice and review concepts you've been struggling with","course":null,"module":null, |
| ASM-032 | My attempts includes completed attempt | PASS | status=200 |
| PRC-001 | Get practice exercise => 200 with instructions/hints and no solution | PASS | status=200 keys=exerciseId,pathId,stageId,topicId,lessonId,technology,language,fileName,title,instructions,difficulty,starterCode,hints,expectedBehavi |
| PRC-002 | Get exercise missing pathId => 400 | PASS | status=400 |
| PRC-003 | Get exercise topic not in path (draft) => 400 | PASS | status=400 |
| PRC-004 | Get exercise invalid ids => 400 | PASS | status=400 |
| PRC-005 | Start practice => 201 with safe exercise | PASS | status=201 body={"exercise":{"exerciseId":"6b237934c17b1443494947ea:fallback","pathId":"6b237934c17b1443494947e0","stageId":"6b237934c17b1443494947e3" |
| PRC-006 | Start practice topic not in path => 400 | PASS | status=400 |
| PRC-007 | Start practice invalid projectId => 400 | PASS | status=400 |
| PRC-008 | Start practice cannot attach another user's project (404) | PASS | status=404 |
| PRC-010 | Practice hint missing ids => 400 | PASS | status=400 |
| PRC-011 | Practice hint without AI config => 503 AI_NOT_CONFIGURED | PASS | status=503 body={"code":"AI_NOT_CONFIGURED","message":"AI not configured"} |
| PRC-012 | Practice review without code => 400 | PASS | status=400 |
| PRC-013 | Practice review without AI config => 503 AI_NOT_CONFIGURED | PASS | status=503 body={"code":"AI_NOT_CONFIGURED","message":"AI not configured"} |
| PRC-014 | Practice solution without AI config => 503 | PASS | status=503 |
| PRC-020 | Complete practice empty code => 400 passed=false | PASS | status=400 body={"message":"Code looks empty — write your solution before submitting.","passed":false} |
| PRC-021 | Complete practice unchanged starter => 400 | PASS | status=400 |
| PRC-022 | Complete practice with substantial code and output => 200 passed=true | PASS | status=200 body={"message":"Exercise completed","passed":true,"exerciseId":"6b237934c17b1443494947ea:fallback"} |
| PRC-023 | Complete practice with runtime error => 400 passed=false | PASS | status=400 |
| PRC-024 | Complete practice cannot record another user's project (400/404) | PASS | status=404 body={"message":"Project not found"} |
| TCH-001 | Start teaching session => 201 active with position | PASS | status=201 body={"session":{"user":"6b237934c17b1443494947d8","learningPath":{"_id":"6b237934c17b1443494947e0","title":"QA Published Path","slug":"qa- |
| TCH-002 | Start teaching invalid path id => 400 | PASS | status=400 |
| TCH-003 | Start teaching topic not in published roadmap => 400/404 | PASS | status=400 |
| TCH-004 | Start teaching rejects draft learning path (400/404) | PASS | status=404 |
| TCH-005 | Get current session returns active session | PASS | status=200 |
| TCH-006 | Get session by id => 200 | PASS | status=200 |
| TCH-007 | Other user cannot get teaching session (404) | PASS | status=404 |
| TCH-008 | Get session invalid id => 400 | PASS | status=400 |
| TCH-010 | Other user cannot message in session (404) | PASS | status=404 |
| TCH-011 | Message empty => 400 | PASS | status=400 |
| TCH-012 | Message without AI config => 503 AI_NOT_CONFIGURED | PASS | status=503 body={"code":"AI_NOT_CONFIGURED","message":"AI not configured"} |
| TCH-013 | Other user cannot complete topic (404) | PASS | status=404 |
| TCH-014 | Complete topic => 200 and returns next | PASS | status=200 body={"message":"Topic completed","session":{"_id":"6b23794e3fc0a654079698d7","user":"6b237934c17b1443494947d8","learningPath":"6b237934c17 |
| TCH-015 | Next topic from session creates/resumes next topic session | PASS | status=200 body={"session":{"user":"6b237934c17b1443494947d8","learningPath":{"_id":"6b237934c17b1443494947e0","title":"QA Published Path","slug":"qa- |
| TCH-016 | Next topic unknown session => 404 | PASS | status=404 |
| QZ-001 | Start quiz uses deterministic bank fallback and returns 201 questions | PASS | status=201 q=4 body={"quiz":{"user":"6b237934c17b1443494947d8","learningPath":"6b237934c17b1443494947e0","stage":"6b237934c17b1443494947e3","topic":"6 |
| QZ-002 | Active quiz response hides expectedAnswer and explanation | PASS | qkeys=["id","type","question","options","code","topic","topicId","technology","difficulty"] |
| QZ-003 | Start quiz again resumes existing active quiz | PASS | status=200 |
| QZ-004 | Start quiz topic not in path => 400 | PASS | status=400 |
| QZ-005 | Start quiz invalid teachingSessionId => 400 | PASS | status=400 |
| QZ-006 | Start quiz unknown teachingSessionId => 404 | PASS | status=404 |
| QZ-010 | Get own quiz => 200 sanitized | PASS | status=200 |
| QZ-011 | Other user cannot get quiz (404) | PASS | status=404 |
| QZ-012 | Get quiz invalid id => 400 | PASS | status=400 |
| QZ-013 | Complete quiz with no answers => 400 | PASS | status=400 |
| QZ-014 | Submit quiz answer missing fields => 400 | PASS | status=400 |
| QZ-015 | Submit quiz answer unknown question => 400 | PASS | status=400 |
| QZ-016 | Submit quiz answer => 200 evaluation and progress | PASS | status=200 body={"evaluation":{"status":"incorrect","score":0,"explanation":"The correct answer is: int count = 5;","missingConcept":"QA Variables"}," |
| QZ-017 | Duplicate quiz answer rejected (400) | PASS | status=400 |
| QZ-018 | Other user cannot answer quiz (404) | PASS | status=404 |
| QZ-019 | Quiz hint returns string hint | PASS | status=200 |
| QZ-020 | Complete quiz after answer => 200 result/percentage | PASS | status=200 body={"quiz":{"_id":"6b23794f3fc0a654079698d9","user":"6b237934c17b1443494947d8","learningPath":"6b237934c17b1443494947e0","stage":"6b23793 |
| QZ-021 | Completed quiz reveals expected answers for review | PASS | status=200 |
| QZ-022 | Answer after quiz completion rejected (400) | PASS | status=400 |
| QZ-023 | Complete already completed quiz rejected (400) | PASS | status=400 |
| QZ-024 | Completed quiz GET reveals expected answers | PASS | status=200 |
| INT-001 | Create interview invalid type => 400 | PASS | status=400 |
| INT-002 | Create interview => 201 active session | PASS | status=201 body={"session":{"id":"6b23794f3fc0a654079698da","type":"frontend","difficulty":"beginner","language":"javascript","focusArea":null,"durati |
| INT-003 | Second active interview rejected (409) | PASS | status=409 |
| INT-004 | List interviews includes new session | PASS | status=200 |
| INT-005 | Active interview returns current session | PASS | status=200 |
| INT-006 | Get own interview => 200 | PASS | status=200 |
| INT-007 | Other user cannot get interview (404) | PASS | status=404 |
| INT-008 | Get interview invalid id => 400/404 (not 500) | PASS | status=400 |
| INT-009 | Other user cannot patch interview (404) | PASS | status=404 |
| INT-010 | Patch interview rejects negative currentQuestionIndex (400) | PASS | status=400 |
| INT-011 | Patch interview rejects non-numeric index/count (400) | PASS | status=400 |
| INT-012 | Patch interview valid difficulty => 200 updated | PASS | status=200 |
| INT-013 | Other user cannot generate question (404) | PASS | status=404 |
| INT-014 | Generate question uses fallback without AI and records it | PASS | status=200 body={"session":{"id":"6b23794f3fc0a654079698da","type":"frontend","difficulty":"beginner","language":"javascript","focusArea":null,"durati |
| INT-015 | Submit answer missing answer => 400 | PASS | status=400 |
| INT-016 | Other user cannot submit answer (404) | PASS | status=404 |
| INT-017 | Answer 'I don't know' evaluated deterministically (score 2, weak, next) | PASS | status=200 body={"session":{"id":"6b23794f3fc0a654079698da","type":"frontend","difficulty":"beginner","language":"javascript","focusArea":null,"durati |
| INT-018 | Long answer evaluated via fallback heuristic | PASS | status=200 body={"session":{"id":"6b23794f3fc0a654079698da","type":"frontend","difficulty":"beginner","language":"javascript","focusArea":null,"durati |
| INT-020 | Other user cannot pause interview (404) | PASS | status=404 |
| INT-021 | Pause active interview => 200 paused | PASS | status=200 |
| INT-022 | Pause already paused interview => 400 | PASS | status=400 |
| INT-023 | Resume paused interview => 200 active | PASS | status=200 |
| INT-024 | Resume active interview => 400 | PASS | status=400 |
| INT-025 | Other user cannot complete interview (404) | PASS | status=404 |
| INT-026 | Complete interview returns fallback final evaluation scores/feedback | PASS | status=200 body={"session":{"id":"6b23794f3fc0a654079698da","type":"frontend","difficulty":"beginner","language":"javascript","focusArea":null,"durati |
| INT-027 | Answer on completed interview rejected (400) | PASS | status=400 |
| INT-028 | Question on completed interview rejected (400) | PASS | status=400 |
| INT-029 | Complete completed interview rejected (400) | PASS | status=400 |
| INT-030 | Create new interview after completion => 201 | PASS | status=201 |
| INT-031 | Abandon interview => 200 abandoned | PASS | status=200 |
| INT-032 | Other user cannot delete interview (404) | PASS | status=404 |
| INT-033 | Delete own interview => 200 | PASS | status=200 |
| INT-034 | Get deleted interview => 404 | PASS | status=404 |

### 06-ai-conversations-tts.js — AI Chat, Conversations & TTS (43 cases: 43 passed, 0 failed, 0 blocked)

| ID | Test case | Status | Evidence / notes |
|---|---|---|---|
| AIT-001 | POST /api/ai/chat without token => 401 | PASS | status=401 |
| AIT-002 | GET /api/ai/conversation without token => 401 | PASS | status=401 |
| AIT-003 | DELETE /api/ai/conversation without token => 401 | PASS | status=401 |
| AIT-004 | GET /api/ai/models without token => 401 | PASS | status=401 |
| AIT-005 | GET /api/voice/tts/status without token => 401 | PASS | status=401 |
| AIT-006 | POST /api/voice/tts without token => 401 | PASS | status=401 |
| AIT-007 | GET /api/conversations without token => 401 | PASS | status=401 |
| AIT-008 | POST /api/conversations without token => 401 | PASS | status=401 |
| AIT-010 | Platform status public safe flags | PASS | status=200 body={"allowRegistration":true,"maintenanceMode":false,"aiTeacherEnabled":true,"voiceAIEnabled":true} |
| AIT-020 | AI chat missing message => 400 | PASS | status=400 |
| AIT-021 | AI chat blank message => 400 | PASS | status=400 |
| AIT-022 | AI chat non-string message => 400 | PASS | status=400 |
| AIT-023 | AI chat without provider config returns 503 AI_NOT_CONFIGURED | PASS | status=503 body={"code":"AI_NOT_CONFIGURED","message":"The AI engine isn't configured on the server yet. Please add your provider API key to the backe |
| AIT-024 | Failed AI chat does not leave empty conversation shell | PASS | before=0 after=0 |
| AIT-025 | AI chat practice generate without config returns clean 502/503 | PASS | status=502 body={"message":"Failed to generate question. Please try again."} |
| AIT-026 | AI chat practice evaluate without config returns clean 502/503 | PASS | status=502 body={"message":"Failed to evaluate answer. Please try again."} |
| AIT-027 | GET AI models returns array and no secrets | PASS | status=200 body={"models":[]} |
| AIT-028 | GET AI conversation with none returns empty history | PASS | status=200 body={"conversationId":null,"messages":[]} |
| CNV-001 | Create conversation => 201 with id/title | PASS | status=201 body={"id":"6b2379503fc0a654079698ef","title":"QA Conversation One","createdAt":"2026-12-17T05:55:28.391Z","updatedAt":"2026-12-17T05:55:28 |
| CNV-002 | Create conversation default title | PASS | status=201 body={"id":"6b2379503fc0a654079698f0","title":"New Conversation","createdAt":"2026-12-17T05:55:28.396Z","updatedAt":"2026-12-17T05:55:28.39 |
| CNV-003 | List conversations returns own with messageCount | PASS | status=200 |
| CNV-004 | Get own conversation => 200 | PASS | status=200 |
| CNV-005 | Other user cannot get conversation (404) | PASS | status=404 |
| CNV-006 | Get conversation invalid id => 400/404 not 500 | PASS | status=400 |
| CNV-007 | Update conversation blank title => 400 | PASS | status=400 |
| CNV-008 | Update conversation non-string title => 400 | PASS | status=400 |
| CNV-009 | Update own conversation title => 200 trimmed | PASS | status=200 |
| CNV-010 | Other user cannot update conversation (404) | PASS | status=404 |
| CNV-011 | Update conversation invalid id => 400/404 not 500 | PASS | status=400 |
| CNV-012 | Other user cannot delete conversation (404) | PASS | status=404 |
| CNV-013 | Delete own conversation => 200 | PASS | status=200 |
| CNV-014 | Get deleted conversation => 404 | PASS | status=404 |
| CNV-015 | Delete conversation invalid id => 400/404 not 500 | PASS | status=400 |
| CNV-016 | Clear AI conversation for user1 => 200 | PASS | status=200 |
| CNV-017 | Clear removed only user1 conversations | PASS | status=200 count=0 |
| CNV-018 | Other user's conversation preserved after clear | PASS | status=200 |
| TTS-001 | TTS status returns safe config status | PASS | status=200 body={"configured":false,"provider":"browser","voice":"alloy","speed":1,"model":"tts-1","cacheSize":0} |
| TTS-002 | TTS missing text => 400 | PASS | status=400 |
| TTS-003 | TTS blank text => 400 | PASS | status=400 |
| TTS-004 | TTS non-string text => 400 | PASS | status=400 |
| TTS-005 | TTS text over max length => 400 | PASS | status=400 |
| TTS-006 | TTS with unconfigured provider => 503 TTS_NOT_CONFIGURED | PASS | status=503 body={"code":"TTS_NOT_CONFIGURED","message":"AI TTS is not configured. Using browser speech synthesis."} |
| TTS-007 | TTS status contains no secret fields | PASS | keys=configured,provider,voice,speed,model,cacheSize |

---

*Report generated from isolated QA test runs executed on 2026-12-17. All final counts are derived directly from the persisted suite result files; no test case was counted as passed unless its status was PASS.*
