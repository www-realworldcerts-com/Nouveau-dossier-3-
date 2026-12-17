# Changelog

## 2026-12-17

- `scripts/prepare-live-deploy.mjs` rebuilds `out/live-deploy` from the files committed in `HEAD` and checks that every copied overlay file matches `HEAD`. Run `node scripts/prepare-live-deploy.mjs` to rebuild the overlay, manifest and archive; add `--check` to check an existing overlay without writing. It keeps the server under `live-server/` so the other repo's `src/` files stay untouched. The merged `vercel.json` now keeps the committed `excludeFiles` value, so it no longer excludes `node_modules/**` from the function bundle.
- The three authored courses (SOLIDWORKS, ANAB food handler and Sitecore) now have real public descriptions in `config/course-catalog.json`, taken from their study guide topics and exam advice. Product pages and buy links now have course details instead of an empty description.
- The Vercel deploy now ships `content/authored-courses.json` and `content/courses/*.html`. `.vercelignore` includes both the sellable list and the course guides, and `vercel.json` lists `content/**` in the function's `includeFiles`, so the sellable list and the `/access/<token>` page work from the deployed function. `test/vercel-handler.test.mjs` copies only the files the deploy rules include into a temporary bundle, then checks that discovery lists the three authored courses, a generated course stays closed with `409 COURSE_NOT_SELLABLE`, and the signed access page serves the bundled guide.
- Real authored course content can now be accepted by slug with `npm run content:authored -- add <slug> <source-file>`. `src/sales/authored-content.mjs` checks the format (only `p`, `br`, `ul`, `ol`, `li`, `strong` and `em` tags with no attributes, scripts, comments or links, at least 400 characters of text, and no copy of the public catalog description) and the language (the content must match the course language detected from its title and description). An accepted file is written to `content/courses/<slug>.html` and its slug is added to `content/authored-courses.json`, which is now the sellable list read by `isCourseSellable()`. `npm run content:authored -- report` lists every sellable course and which ones lack valid content (`missing` and `invalid`); `check` exits 1 when any sellable course lacks valid content. `scripts/build-course-content.mjs` now keeps the file of every slug in that list instead of overwriting it, so a later `npm run content:build` does not replace authored content.

## 2026-12-16

- Checkout is open only for courses with a hand-authored guide. `isCourseSellable()` in `src/sales/course-content.mjs` allows the three authored slugs (SOLIDWORKS, ANAB food handler, Sitecore) when their file exists. The `/acp/v1/discovery` list shows only those courses. `/acp/v1/price-quote` and `POST /acp/v1/transactions` refuse every other course with `409 COURSE_NOT_SELLABLE` before PayPal is called. Capture and fulfillment still work for existing paid orders.
- Each of the 298 catalog courses now has a paid study guide at `content/courses/<slug>.html`, written in the language of the course. `scripts/build-course-content.mjs` detects the language (English, French, Spanish or Turkish) from the course text and writes the labels and study steps in that language. Three courses have no catalog description (SOLIDWORKS, ANAB food handler, Sitecore); their guides are authored by hand with real subject content and the builder keeps them as they are. `src/sales/course-content.mjs` loads the file for a course, and `courseMaterialFor()` in `src/financial/fulfillment-service.mjs` uses it when the file exists. The pass and the `/access/<token>` page carry this guide through the same sanitizer. Build the files with `npm run content:build`.
- The signed access pass and the `/access/<token>` page now carry the paid course material from `config/course-catalog.json` instead of a link to the public catalog page. `courseMaterialFor()` in `src/financial/fulfillment-service.mjs` reads the course description, and `sanitizeCourseMaterial()` keeps only text tags with no attributes, so the pass keeps no links, images or scripts. When a product has no material, the page says so and gives the support email.

## 2026-12-12

- The checkout can now record an order in Postgres before PayPal is called. `db/schema.sql` defines one table, `orders`, with a unique `quote_id` and a unique `provider_order_id`, so a retried request cannot write a second order. `src/data/postgres-store.mjs` loads the `pg` driver only when `DATABASE_URL` is set. `src/sales/checkout-order-store.mjs` connects and applies the schema once. `POST /acp/v1/transactions` writes the order with `beginOrder()` before `createPayPalCheckoutOrder()` and attaches the provider order id with `markOrderCreated()` after; if a database is configured and cannot take the order, the checkout is refused with `503 ORDER_STORE_UNAVAILABLE` instead of creating a PayPal order with no local record. A host without `DATABASE_URL` keeps the JSON path unchanged. Apply the schema with `npm run db:migrate`.

## 2026-12-11

- A failing swarm step now fails the job without hiding the steps after it. Each step in `swarm-tick.yml` keeps `continue-on-error: true`, so a failed preflight no longer skips the tick, the liveness check or the sentinel, which is when their output matters most. A final step reads every step's outcome and fails the run if any did not succeed, so a red run means a broken loop and names the broken step.
- `env.production.template` no longer carries the owner's real payout identifiers as defaults. It shipped the Payoneer ID, the account number and the Moroccan RIB as ordinary values, so any copy of the template was a copy of the payout details, and a deployment that set nothing still looked configured. The live values are now `YOUR_PAYONEER_ID`, `YOUR_ACCOUNT_NUMBER` and `YOUR_RIB`, which the doctor already reads as placeholders; the real values belong in the deployment's environment only.

## 2026-12-08

- The storefront price audit now checks the prices the shop actually renders, not only the catalog. `src/sales/storefront-price-audit.mjs` compares each rendered price with the catalog entry for the same product and flags a price derived from the product slug, and `scripts/audit-storefront-pricing.mjs` reports both as `rendered_price_matches_catalog` and `slug_derived_price`; a slug-derived price is a guess that survives review because it looks like a price. `test/storefront-price-audit.test.mjs` covers a match, a mismatch and a slug-derived figure.
- `scripts/audit-live-domain.mjs` probes the live domain with read-only requests and records checkout, price and readiness status in `audits/live-domain-2026-12-08.json`, so a shop that answers but cannot take money is visible without a purchase. `test/audit-live-domain.test.mjs` covers the recorded statuses. `npm run doctor:money` now prints an ordered `Credentials to set` list, naming for each missing variable the file that reads it and the template that documents it, in both the text and JSON output, so a half-configured host names what to add instead of only what failed.
- `npm run doctor:money`'s credential list no longer lists a variable twice or under a name no environment file uses. `SETTLEMENT_LEDGER_PATH` was in `CREDENTIAL_META` twice with identical metadata, and the owner-rail entry was keyed by the compound string `OWNER_PAYPAL_EMAIL (or OWNER_PAYONEER_ID / OWNER_BANK_ACCOUNT)`, which no lookup could match; the entry is now keyed `OWNER_PAYPAL_EMAIL`, the duplicate is gone, and `credentialKey()` reads the leading identifier of each raw variable with one match and one nullish lookup with a default instead of the two-level fallback.

## 2026-12-07

- The payout claim audit and `npm run doctor:money` now check the last-known-good copy itself, because a recovery copy nobody reads is only discovered when the store is already the only record of a payout. `assessPayoutClaimStoreBackup()` reports `missing` (the store holds claims but no `<store>.bak` exists), `stale` (the copy predates claims the store already recorded when the copy was written, so a restore would drop them), `malformed`/`unreadable` (the copy cannot restore or be compared), and `absent` (no store yet, so nothing is expected). Age alone is not a fault: a copy written just before a rewrite is always older than the store it left behind. The audit publishes the assessment as `evidence.payout_claims.backup` and raises `PAYOUT_CLAIM_STORE_BACKUP_MISSING` (low), `PAYOUT_CLAIM_STORE_BACKUP_STALE` (medium) and `PAYOUT_CLAIM_STORE_BACKUP_MALFORMED` (high), all non-escalating because the next successful rewrite replaces the copy; `doctor:money` adds a `payout_claim_store_backup` step (warn for missing/stale, fail for an unusable copy). `test/payout-claim-audit.test.mjs` covers each state plus a usable copy; `test/doctor-money.test.mjs` covers the failing and warning steps.
- Every malformed payout claim store refusal now names the store's last-known-good copy, so the message an operator reads points at the file to compare or restore instead of only at the problem. `claimStoreBackupText()` phrases it once, and the daemon's totals, claim-reconciliation, ledger-reconciliation, claim preflight, released-attempt, confirm and resolve refusals all use it; `openSettlementCycle()` does the same in the claim module. `npm run doctor:money`'s `payout_claim_store_integrity` step reports the copy in its detail and fix for an unreadable or malformed store, and in its passing detail, saying when no copy has been written yet. `test/auto-settlement-daemon.test.mjs` asserts the path in each refusal, and `test/doctor-money.test.mjs` in the step.
- `node auto_settlement_daemon.js --claim-store-backup` shows how the payout claim store differs from its last-known-good copy: which claims only the copy still holds, which the store recorded since, and which are recorded in both but differ, with each file's claim count, read errors and integrity problems. It writes nothing on its own; `--claim-store-backup --restore` puts the copy back, first keeping the store it replaces byte for byte beside it as `<store>.replaced-<timestamp>` so a malformed store's unreadable claims are not traded away for the restore. A copy that is itself malformed or unreadable is refused rather than installed, the restore runs under the store's write lock, and `--restore` without `--claim-store-backup` is an error rather than a daemon start. `comparePayoutClaimStoreBackup()` and `restorePayoutClaimStoreBackup()` expose both steps. `test/payout-claims.test.mjs` covers the comparison, the restore and the refused copy; `test/auto-settlement-daemon.test.mjs` covers the command, a malformed store left untouched without `--restore`, the confirmed restore and the bare `--restore`.
- Each successful rewrite of the payout claim store now keeps the store it replaced as a last-known-good copy beside it (`<store>.bak`, named by `payoutClaimStoreBackupPath()`). `savePayoutClaims()` copies the current store under the write lock, through a temp file and flushed rename, before the new store lands, so the copy is always one rewrite behind the live file. Only a store that reads cleanly is copied: a malformed store is never written to the backup, so damage cannot replace the claims that still read correctly. Because the writers still refuse a malformed store, the backup is what an operator can compare a damaged store with, or restore from, without losing the claims the damaged file holds — and a backup that cannot be written stops the rewrite rather than overwrite the only copy without a safety copy. `test/payout-claims.test.mjs` covers the copy a rewrite leaves and a refused malformed write leaving it untouched.
- Every remaining reader of the payout claim store now treats a malformed store as unknown, not empty. `readAutoApprovedTotals()` throws instead of counting the claims that parsed (an under-counted budget approves past the cap); `reconcilePayoutClaims()` blocks the cycle with `PAYOUT_CLAIM_STORE_MALFORMED` instead of reconciling records it cannot trust; `reconcileReturnedPayouts()` and `reconcileSettlementLedger()` report `SETTLEMENT_LEDGER_RECONCILE_MALFORMED` (or skip the provider read) instead of checking a misread claim list; `confirmExportedBatch()` and `resolveExportedBatch()` throw `PAYOUT_CLAIM_STORE_MALFORMED`; and `openSettlementCycle()` refuses to rebuild a cycle budget from a malformed store. `test/auto-settlement-daemon.test.mjs` covers each reader.
- The remaining payout claim readers now treat a malformed store as unknown, not empty, the way the writers refuse it. `releasedPayoutAttempts()` returns `null` instead of 0 for a store it cannot read and for one that parsed but is malformed, so the daemon stops with `PAYOUT_CLAIM_STORE_UNWRITABLE` rather than rebuilding attempt 0 under a batch id the store may already name. `applyManualExportReturn()` refuses a malformed store with `claim_store_malformed` (with the listed problems) instead of reading it as "no matching export" and rewriting it, so a statement import records that reason as an issue and no revenue row moves. `test/payout-claims.test.mjs` and `test/manual-export-returns.test.mjs` cover both readers.
- The daemon now asks whether the claim store can be written before it builds and approves a batch. `preflightPayoutClaimStore()` reads the store and takes and releases its write lock, so the same three refusals the writers give — unreadable, malformed, locked — are known before anything exists to record. A refused rail batch stops with `PAYOUT_CLAIM_STORE_UNWRITABLE` and is recorded as a batch failure, so no batch is built, no approval is spent and no CSV export names a transfer with no claim; the check runs again before a re-plan rebuilds and re-approves a batch. A malformed store is published through the existing refusal snapshot with `phase: preflight` and no batch id, and the audit's malformed-store and `PAYOUT_CLAIM_STORE_WRITE_REFUSED` messages say the batch was stopped rather than recorded. `test/auto-settlement-daemon.test.mjs` covers the refused malformed-store cycle (no claim, no export, refusal published) and a held lock (no batch, then a normal payout once the lock is released).
- A claim write the daemon is refused for a malformed store is now visible without its stderr. `getDaemonHealth().payout_claims` publishes the store's `integrity`, whether it is `writable`, and the `last_write_refusal` (reason, phase, batch, rail, path, problems), and every cycle publishes the refusal in `daemon-health.json` as `payout_claim_write_refusal`. The refusal clears once the store is writable again, so a repair closes the signal instead of leaving a stale one. `src/resilience/silent-failure.mjs` reads that snapshot and raises the new critical `PAYOUT_CLAIM_STORE_WRITE_REFUSED` when the daemon is stopped but this host reads a clean or unreadable file; when the audit can see the malformed store itself, the same refusal is folded into `PAYOUT_CLAIM_STORE_MALFORMED` so one cause is one finding. Refusals from the post-execution and reconciliation writers are recorded the same way, because they leave a claim open.
- The payout claim writers now refuse to write a store that parsed but is malformed. `claimPayoutBatch()`, `recordPayoutOutcome()`, `confirmPayoutBatch()`, `recordPayoutReturnCheck()`, `recordPayoutReturn()` and `resolvePayoutClaim()` check `readPayoutClaims().integrity` after locking the store and return `claim_store_malformed` (with the problems) instead of patching and rewriting it. A malformed store can no longer be silently repaired by overwriting it: the claims the reader could not interpret — a duplicated batch id, a status no lifecycle writes, a claim with no amount — may be money still in flight, and the rewrite would drop them. A store the daemon already holds two records for now refuses every confirmation outright instead of picking the paid one, because rewriting it would erase the duplicate.
- The human-readable audit summary now prints the measured payout claim store class (`Payout claim store (measured): … at …`), with its `warning` text when the class is unknown, instead of leaving it to `--json` and the evidence. `payoutClaimStoreStorageReport()` also carries `warning`, so `evidence.payout_claims.storage` and `published_storage` say payouts continue when the class is unknown.
- The payout claim store is now checked for integrity, not just readability. `readPayoutClaims()` runs `inspectPayoutClaimStore()` on every parse and returns the problems as `integrity`: the store must be an object with a version and a claims array, and every claim needs a `batch_id`, `rail`, `revenue_event_ids` array, finite `amount`, three-letter `currency`, a status the lifecycle writes (`in_flight`, `executed`, `closed`) and a parseable `claimed_at`, with no batch id recorded twice. Every reader filters claims on `status` and trusts their fields, so a record outside that shape was skipped and the queue read as "no open claims" while money may have been in flight. The audit raises `PAYOUT_CLAIM_STORE_MALFORMED` (critical, with the listed problems in `evidence.payout_claims.integrity`), and `npm run doctor:money` fails a new `payout_claim_store_integrity` step for a malformed store or one it cannot read.
- A finding catalog entry can now opt out of the 24-hour critical escalation with `escalates: false`, and its drifts inherit the opt-out, so a tolerated condition is reported as an advisory instead of forcing a choice between silence and a permanently red host. `findingEscalates()` gates both the finding and its drifts, and the redress plan carries `escalates` beside `escalated`. The unclassifiable payout claim store — which the daemon and `doctor:money` both pay from after a warning, and which a host that cannot measure its filesystem will measure the same way on every run — is now reported as `PAYOUT_CLAIM_STORE_UNCLASSIFIABLE` (low, no escalation) rather than evidence only; the provable instance-local store stays a critical finding.
- The payout claim store's storage class is now published, so a refused or unmeasurable store is visible without reading the daemon's stderr. Every cycle that writes `daemon-health.json` adds `payout_claim_store` (`path`, `storage`, `filesystem`, `runtime`, `production`, `blocked`, `reason`) from the same `assessPayoutClaimStoreStorage()` the cycle's gate refuses on, `getDaemonHealth().payout_claims.storage` reports it in-process, and `src/resilience/silent-failure.mjs` raises `PAYOUT_CLAIM_STORE_INSTANCE_LOCAL` (critical) from it, so the refusal that only reached the daemon's console — which a serverless host discards — is an audit finding. An unclassifiable store is not a finding: the daemon and `doctor:money` both tolerate it, and any finding escalates to critical after the 24-hour silence budget, which would leave such a host permanently red with no way to clear it. Its class stays visible in `evidence.payout_claims.storage` (and in the published snapshot) instead. The audit now also compares the daemon's published store with its own measurement: a different `PAYOUT_CLAIM_STORE` path, or a storage class that changed under one host, is recorded in `evidence.payout_claims.storage_disagreement` and printed as a warning by the sentinel — claims written by one host may be invisible to the other — but it is not a finding, so a harmless mismatch between two differently-provisioned hosts can still be read on the same host that cannot classify the store. Classes are compared only when both sides proved one: a host that measures `unknown` (an unmeasurable filesystem) gets no warning against a daemon that published a real class, because that is a class this host cannot confirm rather than one that changed — the unconfirmed class stays in the evidence beside the published one, and a differing path still warns with the class comparison marked as not made. The audit measures the class itself rather than trusting the file: a cycle the gate refuses writes no snapshot, so the published class would be the last one that got that far; both are recorded in the evidence, and the check runs where a claim store exists or `PAYOUT_CLAIM_STORE` names one — so a plain CI checkout reports nothing, while a production host whose store directory is still empty (a blocked daemon never writes the file) is assessed from that directory instead of being reported only as a stale snapshot. `test/payout-claim-audit.test.mjs` covers a refused store, an unmeasurable one, a shared one and a host with no store; `test/auto-settlement-daemon.test.mjs` pins the snapshot's class to the one `getDaemonHealth()` reports.
- The settlement daemon refuses a payout claim store it can prove is instance-local. Before a cycle writes any claim or its payout-run key, `assessPayoutClaimStoreStorage()` measures the directory holding `PAYOUT_CLAIM_STORE` and a production host refuses with `PAYOUT_CLAIM_STORE_INSTANCE_LOCAL` and a critical finding, because a claim lost to a restart is a second payment waiting to happen. A store the host cannot classify is paid with one warning per process (`PAYOUT_CLAIM_STORE_UNMEASURED`), since a plain local volume on one long-lived host still survives restarts. Recovery runs first, so a claim a crash left in the local store is reconciled — closing one cannot move money twice, and nothing else would notice it — and `npm run doctor:money` reports the same assessment before a cycle needs it.

## 2026-12-06
- A 9p checkout attempt store is no longer reported as shared storage. 9p is a transport as much as a filesystem: a gVisor or Docker sandbox mounts its own root, `/tmp` and bind mounts over 9p on a socketpair to the supervisor (`trans=fd`), which no other instance can reach, while the same `f_type` also covers a real export from another host, so `classifyCheckoutAttemptStorage()` cannot call it proved-shared from the type alone. It now falls through to `unknown` like any other mount whose sharing the path cannot prove, and a serverless runtime still classifies it `instance_local` through the runtime marker. This is what made `test/checkout-attempt-store-warning.test.mjs` fail on a host whose `/tmp` is 9p: the store directory was reported shared, so the serverless warning and the "not durable" health report never appeared. `test/checkout-attempt-store-warning.test.mjs` pins 9p as `unknown` on a plain host and `instance_local` under a serverless runtime.
- The cycle-budget test no longer depends on which fixture happens to be a millisecond newer: `test/auto-settlement-daemon.test.mjs`'s "a second batch in one cycle is held once the first spends the cycle budget" built both rows at `hoursAgo(48)`, and the daemon reads the ledger newest first, so when the 2500 bank row crossed a millisecond past the 19 payoneer row it took the cycle budget and the assertions inverted — about one full run in five. The older row is now stamped `hoursAgo(49)`, so the order the case describes is the order that runs; its assertions are unchanged.
- `--resolve-claim` no longer races a settlement cycle of its own: the CLI handled the flag by scheduling the command and then fell through to the `else` branch that starts the standalone daemon, whose first cycle reconciles a claim whose rows look accounted for and closes it — so the command failed as `claim_already_closed` whenever that write landed between its own read and the locked re-read, and passed whenever it did not. `--write-off-row` had the same fall-through. Both now stop the startup flow before the standalone daemon, which is what made `test/auto-settlement-daemon.test.mjs`'s "the unresolved-claim remedy…" case order- and timing-dependent: on the previous commit it failed in roughly one full run in six and passed alone.
- The settlement-cycle payout-run key is now written to one field, `payout_run_key`, by the claim and by the completion, instead of being stamped under the twenty-odd names a reader might guess (`idempotency_key`, `completion_key`, `run_key`, …). Reads still accept every one of those names, so the record already on disk keeps its meaning, and `releaseSettlementCyclePayouts()` clears the canonical field plus whichever legacy name the record it holds actually carries, so a released key cannot still be found under an old alias. `test/payout-claims.test.mjs` (19/19) pins the single-field write, the tolerant read, and the release of a record written before the collapse.
- A cycle that fails after its payout-run key was recorded no longer skips its own retry. `claimSettlementCyclePayouts()` is one-way, so a failed cycle left a key on the still-open record and the next run that joined it was refused as `already_claimed` — the batches the failure kept from being built stayed withheld for the rest of the window. The new `releaseSettlementCyclePayouts()` clears the key (under the cycle lock, checking the cycle id and epoch, and keeping `payout_run_released_key`/`payout_run_released_at`/`payout_run_release_reason` on the record) without touching the claims of batches that did reach the rail, so no money that already left can be paid again; `performSettlementCycle()` calls it when the cycle failed with a key it owned, and a failed cycle no longer marks its record complete at all: closing it opened a new cycle — and a fresh per-cycle budget — for the retry, which made the release a no-op. The record is left open with the key cleared, so the next run inside the window joins it, keeps the budget it has already spent, and pays the batches the failure kept from being built. `performSettlementCycle({ completeCycle })` is the seam the "completion cannot be written" case is tested through: that path leaves the record open *with* its key, so a later run still skips payouts that were already made. A cycle record that is merely locked is no longer read as "already claimed": `performSettlementCycle()` retries the claim (`PAYOUT_RUN_KEY_ATTEMPTS`, 250ms apart, each waiting the record's own lock timeout) and only a lock that stays held fails the cycle — reported as `SETTLEMENT_DAEMON_ERROR` and leaving the record open for the next run — instead of skipping a whole cycle's payouts over a lock a retry would have taken. `test/payout-claims.test.mjs` covers the release, its aliases, a record another run owns, and a completed record; `test/auto-settlement-daemon.test.mjs` covers a failed batch clearing the key.

## 2026-11-25
- Settlement-cycle idempotency now prevents duplicate payouts before any payout runs: `claimSettlementCyclePayouts()` (and `beginSettlementCyclePayouts`/`startSettlementCyclePayouts`/`recordSettlementCycleCompletionKey`/`recordSettlementCyclePayoutKey`/`claimSettlementCycleCompletion`/`acquireSettlementCyclePayouts`/`settlementCycleClaimPayouts`) records and checks a completion key in the cycle record before the payout phase, so a crash-loop or a second process joining an open window skips payouts instead of paying twice; epoch fencing and daily-cap behavior are unchanged. `performSettlementCycle()` calls it before processing batches and closes the cycle idempotently when it declines. `test/auto-settlement-daemon.test.mjs` (83/83) and `test/payout-claims.test.mjs` (13/13) still pass.
- Periodic reconciliation now documents and optionally covers bank-wire settlements: `reconcileSettlementLedger()` stays scoped to the PayPal provider payout ledger (bank-wire settlements are operator-confirmed manual CSV exports), and a new `reconcileBankWireSettlements()` (plus `reconcileBankWireLedger`, `reconcileBankSettlements`, `reconcileBankWireLedgerDrift`, `reconcileBankLedger`, `reconcileBankWireStatement`) compares recorded bank-wire settlements against an imported bank statement or CSV when one is supplied (`statement`/`csv`/`statementFile`/`file`/`transactions`), raising the same `SETTLEMENT_LEDGER_DRIFT` finding on amount/count/status drift; with no statement available it reports `bankWire: 'unavailable'` and raises nothing, keeping the daemon's periodic pass PayPal-only. `BANK_STATEMENT_FILE`/`SETTLEMENT_BANK_STATEMENT_FILE`/`BANK_STATEMENT_CSV_FILE`/`BANK_STATEMENT_CSV`/`BANK_STATEMENT` can feed it at runtime. `test/auto-settlement-daemon.test.mjs` and `test/payout-claims.test.mjs` still pass.
- The settlement cycle record now carries a monotonic epoch, so a process that was paused (freeze, GC) cannot overwrite a newer cycle's record after its lock was superseded: `openSettlementCycle()` re-reads the record before writing and refuses when its epoch has advanced, and `completeSettlementCycle()` refuses to stamp `completed_at` when the caller's epoch no longer matches (`record_superseded`); the file lock stays the liveness signal. `test/payout-claims.test.mjs` and `test/auto-settlement-daemon.test.mjs` still pass.
- The settlement cycle record is now written under an exclusive lock. `openSettlementCycle()` and `completeSettlementCycle()` previously read-modified-wrote `settlement-cycle.json` without any mutual exclusion, so two daemon processes (a supervisor restart landing on top of a still-running predecessor, or an operator running the CLI against the same store) could both read the same record, both decide to open or complete a cycle, and clobber each other's `cycle_id` and `completed_at` — one process's budget decision overwriting the other's. Both now acquire a `<record>.lock` (created with `wx`, stale after `SETTLEMENT_CYCLE_LOCK_STALE_MS`, default 60s, waited up to `SETTLEMENT_CYCLE_LOCK_TIMEOUT_MS`, default 5s) before reading the record and hold it through the write, so a second writer either waits or, on timeout, refuses (`record_locked` for a completion) rather than overwriting. A lock left by a killed process is taken over once stale, matching the claim store's discipline. `test/auto-settlement-daemon.test.mjs` (83/83) and `test/payout-claims.test.mjs` (13/13) still pass.
- A missing or unreadable cycle record no longer stalls settlement or resets the per-cycle cap. The record is the only memory that a cycle's budget was already spent, so a deleted record (a cleanup job, a replaced state directory) read as a fresh run and granted a full new budget, while a corrupt one failed every cycle closed. `openSettlementCycle()` now treats either as unknown and rebuilds the window from the earliest auto-approved claim in the last interval: `rebuilt_at` and `rebuilt_because` are persisted with the record and published in the health snapshot (`cycle_rebuilt_at`, `cycle_rebuilt_because`, beside `cycle_started_at`), and the audit raises the new `SETTLEMENT_CYCLE_REBUILT` (medium) naming the repair. `autoApprovedTotals()` counts a cycle's claims by `cycle_id` or by `claimed_at >= since`, and both the daemon and the audit pass the cycle's published start, so a rebuilt cycle owns the approvals written before its id existed. `recordAutoApproval()` now adds only to the run counter — on a joined cycle with a baseline it stored the baseline-inclusive total back into the run map, so every later approval counted the baseline again. Only a rebuild whose claim store cannot be read, or a record that cannot be written, still fails the cycle closed. `test/auto-settlement-daemon.test.mjs` covers a deleted record rebuilt around a recent approval (held at the store-derived cap, with the repair in the record and the snapshot), a corrupt one, and a normal new window once the interval has passed; `test/silent-failure.test.mjs` covers the finding and an unstamped claim counted by the window with no budget mismatch.
- The per-cycle budget no longer throttles cycles that finished. The cycle record's window could not tell a restart from the next scheduled cycle: a second cycle started inside `SETTLEMENT_CHECK_INTERVAL_MS` joined the first one's budget even after it had completed cleanly. A cycle that reaches the end of its pass now marks its record `completed_at` (`completeSettlementCycle()`, written after the budget snapshot and before the holds close), and `openSettlementCycle()` opens a new cycle whenever the record is complete — only a record left open by a run that died mid-cycle is joined. A crash-loop therefore keeps spending one cycle's budget across restarts, while normal back-to-back cycles each keep their own; a marker that cannot be written is reported and only makes the next run more conservative. `test/auto-settlement-daemon.test.mjs` covers a completed record not being joined, a completion naming another cycle being refused, and two cycles in one window publishing different cycle ids with the second's budget at zero.
- The auto-approval budget is now spent by the amount actually claimed, and checked against the claim store. `recordAutoApproval()` ran with the batch's pre-re-plan total, and the re-check before the claim can re-price or drop rows, so the published budget counted money no claim agreed with — a batch scanned at 44 and claimed at 37 spent 44 of the cycle's budget. The approval is now recorded once the claim exists, against the amount the claim covers, so a refused claim or a dropped row spends nothing. The snapshot publishes its `cycle_id` and the UTC day its day figures count (the daemon's own day total counts only claims dated that day, so a cycle across midnight publishes the same key the audit rebuilds), and the audit rebuilds both totals from the payout claims as of the snapshot's own time (the claim counting moved to one shared `autoApprovedTotals()`, so the daemon and the audit cannot disagree on how a claim is counted) and raises the new `SETTLEMENT_BUDGET_MISMATCH` (high) when a fresh snapshot's cycle or UTC-day total differs from what the store supports, naming both figures. `test/auto-settlement-daemon.test.mjs` asserts the budget follows the re-planned claim and runs a cycle whose own `daemon-health.json` the audit then reads — with no injected claim store or snapshot — finding no disagreement, then re-writes that file with an unsupported figure and finding it reported; `test/silent-failure.test.mjs` covers a published total above the store, agreement (including a claim written after the snapshot), and a cycle id the claims do not belong to.
- The per-cycle auto-approval cap now survives a restart. `cycleApproved` lived only in the daemon process and `beginHoldCycle()` cleared it, so a crash-loop or a supervisor restart began a fresh per-cycle budget each time and the cap bounded nothing. Every cycle now opens a record beside the claim store (`SETTLEMENT_CYCLE_FILE`, default `settlement-cycle.json`) naming a `cycle_id` and the window it stays open for; a run that starts inside a window left open by an interrupted cycle joins it, and the budget it has already spent is rebuilt from the payout claims stamped with the same `cycle_id` (`autoApprovedTotals()`), while the day total still comes from the claims as before. The in-memory counter only adds what this process approved, so a restart continues the cycle instead of resetting it, and the next run after the window — or after the cycle is marked complete — starts a new cycle with a fresh budget. A record that cannot be read is now rebuilt from the claims (see the entry above) rather than replaced with a fresh budget; a record that cannot be written, or a rebuild whose claim store cannot be read, still fails the cycle closed. `test/auto-settlement-daemon.test.mjs` covers a restart joining a cycle and holding on the store-derived budget, the claim's `cycle_id`, and the record being joined inside its window and rotated after it.
- The aggregate auto-approval caps are validated instead of silently defaulted. `AUTO_APPROVE_CYCLE_CAP` and `AUTO_APPROVE_DAY_CAP` (and their `_<CCY>` forms, which now honour `_USD` too) were read and only a positive figure used, so a value that did not parse — and `0`, which an operator writes to disable auto-approval — quietly became the derived default (one batch ceiling per cycle, five per day): setting 0 gave the opposite of what was asked. A configured value is now taken as written: `0` approves nothing by itself, and a value that is not a non-negative number grants no budget either rather than the default. `reportAggregateApprovalCapConfig()` runs at daemon startup and writes `FINDING SETTLEMENT_APPROVAL_CAP_INVALID [high]` or `FINDING SETTLEMENT_AUTO_APPROVAL_DISABLED [medium]`; the health snapshot publishes the same issues and the audit raises both findings from it, so a misconfigured cap is visible where nobody reads the daemon's console. `test/auto-settlement-daemon.test.mjs` covers zero and unparseable values, `test/silent-failure.test.mjs` a snapshot that publishes them.
- The payout sentinel's published-budget review was simplified: `settlementHealthSummary()` is the single authority for status, age and budget, so the job summary and the `SETTLEMENT_DAEMON_STALE` / `SETTLEMENT_AUTO_APPROVAL_EXHAUSTED` findings cannot disagree on what is stale; the health read runs only where the payout claim store exists (CI ticks stay clean) and records `settlement_health: null` when it does not look; the stale-age `New Date` normalization and an unused `cycle_approved` evidence field were dropped. `SETTLEMENT_HEALTH_FILE` is read by both the audit step and the new `Publish the daemon budget` step, so a daemon publishing elsewhere is not judged against the default path.
- The payout sentinel job summary now shows the daemon's budget. The exhausted-day finding is medium and the audit fails only at high, so a currency with no room left never failed a run; the new `Publish the daemon budget` step runs `scripts/settlement-health-summary.mjs` and appends the snapshot's age and a per-currency day table (approved today, day cap, remaining today, with `**0 — no room**` for a spent day) to `$GITHUB_STEP_SUMMARY`, so an exhausted day is visible without reading the audit log. `settlementHealthSummary()` in `src/financial/payout-claims.mjs` is now the single authority for status, age and budget, shared by the audit and the summary script, so the summary cannot call a budget current that the audit reports as stale. The audit's health read moved inside the claim-store gate, so it only looks where a daemon is expected to publish (CI ticks stay clean) and records `settlement_health: null` when it did not look; the dead `Array.isArray` and `|| error` guards were dropped. `scripts/settlement-health-summary.test.mjs` covers the printed age, a spent day, a currency with no ceiling, and a stale or missing snapshot. The audit step now passes `SETTLEMENT_HEALTH_FILE` too, so a daemon publishing elsewhere is not judged against the default path.
- The payout sentinel now reads the daemon's published budget. `daemon-health.json`
  was written but nothing consumed it, so a daemon that stopped after a clean
  cycle stayed invisible: `SETTLEMENT_DAEMON_ERROR` needs a failing cycle to
  record anything, and the audit only ever saw a readable claim store and a
  quiet log. The audit now reads the snapshot (the same default location, or
  `SETTLEMENT_HEALTH_FILE`) and raises `SETTLEMENT_DAEMON_STALE` (high) when it
  is missing, unreadable, dated in the future, or older than the
  `stale_after_ms` the daemon now records (six check intervals, at least an
  hour); it raises `SETTLEMENT_AUTO_APPROVAL_EXHAUSTED` (medium) when a fresh
  snapshot shows a currency whose UTC-day cap is spent, so the warning arrives
  before the next batch is held rather than after. A currency with no ceiling
  (cap 0) is not reported, and the check only runs where the payout claim store
  exists, so a CI checkout that never runs settlement is not accused of an
  unwatched daemon. `test/silent-failure.test.mjs` writes snapshots to a temp
  root and covers a fresh budget, a stale one, an exhausted currency and a
  missing file.
- The auto-approval budget is now readable from outside the daemon's process.
  `getDaemonHealth()` was the only place those figures existed, so an operator
  — or the payout sentinel, which runs on the settlement host but not inside
  the daemon — could not watch the room left until a batch was already held.
  Every cycle that got as far as reading the day's claims now writes the same
  per-currency figures (approved, cap and remaining for the cycle and the UTC
  day, from the same functions the cap compares) to `SETTLEMENT_HEALTH_FILE`,
  by default `daemon-health.json` beside the payout claim store, together with
  the time and pid that took the snapshot. A cycle that failed before it read
  the claims writes nothing, so an old `at` is the reader's signal that the
  figures are stale rather than clean; a file that cannot be written is
  reported to stderr and to daemon health and never fails a cycle that may
  already have paid. `test/auto-settlement-daemon.test.mjs` reads the file back
  offline, compares it with `getDaemonHealth()`, and covers an idle cycle that
  republishes it and an explicit path.
- The settlement daemon now bounds the money it approves by itself in
  aggregate, not only per batch. On top of the per-batch ceiling, one cycle may
  not auto-approve more than `AUTO_APPROVE_CYCLE_CAP` in a currency (default:
  that currency's own per-batch ceiling) and one UTC day may not exceed
  `AUTO_APPROVE_DAY_CAP` (default: five times that ceiling); `_<CCY>` forms set
  the figures for another currency. A batch that would cross either limit is
  not approved: it is left unclaimed and unexported, and the settlement log
  records a `held` line naming the reason — `CYCLE_PAYOUT_CAP_REACHED` or
  `DAILY_PAYOUT_CAP_REACHED`, with the cap it hit and the amount already
  approved against it — so a corrupt ledger or a duplicated queue cannot turn
  many individually-approved batches into one payout run; the audit's
  `REVENUE_SETTLEMENT_HELD` finding carries those numbers and its remedy now
  explains both reasons. A day total that cannot be read fails the cycle as a
  daemon error instead of approving against a budget nobody can check. The
  day's total is rebuilt each cycle from the claims the daemon itself wrote (a
  claim counts from the moment it is written, before the rail is called), so a
  restart or a second process counts against the same day. A claim with no
  `approval` marker counts as auto-approved: the daemon is the only writer, so
  claims written before that field existed still spend the day's budget instead
  of letting the first day after the change exceed the cap, while a transfer a
  human approved is marked as such and does not spend the daemon's budget.
  `getDaemonHealth().auto_approval_budget` reports, per currency, what the
  cycle and the UTC day have approved so far, the cap each is held to and the
  remaining room, so an operator can see the budget before a batch is held for
  crossing it. The figures are the ones the cap itself compares, so the day
  total health reports is the same "already approved" a hold line carries.
  The caps apply in emergency mode too: a cap emergency mode bypassed would
  not be a cap. `test/auto-settlement-daemon.test.mjs` covers the per-cycle and per-day
  holds offline, a marked and an unmarked earlier claim counted against the day,
  and that a manually approved claim is not counted.
- The capture verifier now shares `paypal-api.mjs`'s request path instead of
  keeping its own copy of the timeout, retry and backoff. It calls
  `paypalRequest`, so there is one retry policy (`PAYPAL_HTTP_TIMEOUT_MS`,
  `PAYPAL_HTTP_RETRY_ATTEMPTS`, `PAYPAL_HTTP_RETRY_BASE_DELAY_MS` and
  `retry-after` on 429/500/502/503/504) for every PayPal call, and the capture
  check also gets that path's token refresh on a 401 and the circuit breaker
  in front of a failing provider. The capture check bounds itself to two
  attempts of a five-second timeout (`CAPTURE_VERIFY_TIMEOUT_MS`,
  `CAPTURE_VERIFY_ATTEMPTS`), so a hung PayPal call is reported in about ten
  seconds — roughly 5s, the backoff, then 5s — instead of the shared policy's
  thirty; lowering `PAYPAL_HTTP_TIMEOUT_MS` or `PAYPAL_HTTP_RETRY_ATTEMPTS`
  lowers it further, because the capture values are ceilings. A request the
  policy gives up on is still reported as `paypal_capture_unreachable` (the
  gate refuses with `MONEY_GATE_FAIL: psp_capture_unreachable`), while a status
  that is an answer about the capture — a 404 — stays the `capture_not_found`
  refusal. The
  request layer now exposes the provider status on its error so the verifier
  can tell those two apart without parsing the message.
  `test/paypal-api.test.mjs` covers the hung call and the transient failure
  where the policy lives; `test/money-moved-gate.test.mjs` covers the
  verifier's own mapping of an unreachable provider, a missing capture and a
  provider that keeps failing, with the request injected offline.
- The money-moved gate now compares the refund PayPal reports for a capture
  with the refunds the ledger records for it, so a capture PayPal already
  refunded cannot pass as a full sale. A refunded capture still reads
  `COMPLETED` at its full amount, and its refund only reaches the ledger
  through the refund webhook; the verifier now returns
  `seller_receivable_breakdown.total_refunded_amount` (a `REFUNDED` capture
  refunded in full, a `PARTIALLY_REFUNDED` one without an amount refused
  rather than guessed), and the gate settles only when that total equals the
  ledger's reversal rows for the same capture. A verifier that reports no
  refunded amount cannot be compared and is left out; the verifier in this
  repository always reports one, 0 included. A disagreement — a refund PayPal
  took back that the ledger has not recorded, or a ledger refund the provider
  never sent — is refused as
  `MONEY_GATE_FAIL: psp_refund_mismatch`, so the webhook records it as a
  blocked settlement instead of paying out the full capture.
  `test/money-moved-gate.test.mjs` covers both directions offline.
- The money-moved gate no longer passes a capture it never checked. The
  PSP-backed verifier returned `ok: true` when `PAYPAL_CLIENT_ID` or
  `PAYPAL_CLIENT_SECRET` was absent, so a deployment that lost its credentials
  silently stopped verifying and every capture settled on stored proof. Missing
  credentials now refuse the capture
  (`MONEY_GATE_FAIL: psp_verification_unavailable`), and skipping is a
  deliberate, recorded decision: with `MONEY_GATE_ALLOW_UNVERIFIED_PSP=1` the
  gate pays the row but appends a `psp_unverified` line to the settlement block
  log and the audit raises it as `REVENUE_PSP_VERIFICATION_SKIPPED` until the
  row settles with the check on. `test/money-moved-gate.test.mjs` covers the
  refusal and the reported skip offline, and `test/silent-failure.test.mjs`
  covers the finding.
- The manual payout instruction (CSV export) is written through a temp file,
  fsynced and renamed, so a crash mid-write leaves either the previous file
  or the complete new one instead of a truncated instruction; an offline test
  verifies a completed export leaves no temp file behind and is complete.
- The money-moved gate now confirms a capture against PayPal before it can be
  marked `paid_out`. `MoneyMovedGate.assertMoneyMoved` calls a PSP-backed
  verifier (`MoneyMovedGate.verifyCapture`, overridable for tests) that asks
  the provider whether the capture exists with the recorded amount and currency;
  a capture PayPal does not confirm (missing, non-completed, amount or currency
  mismatch, or unreachable provider) is refused as
  `MONEY_GATE_FAIL: psp_capture_not_confirmed` / `psp_capture_unreachable`
  instead of being approved on stored proof alone. The default verifier
  (`src/real/psp/paypal-capture-verifier.mjs`) contacts PayPal only when
  credentials are present and skips otherwise, so offline and unconfigured
  hosts keep working; `test/money-moved-gate.test.mjs` covers the pass and
  refusal paths with a stubbed provider.
- A capture whose refunds exceed it is now reported as its own finding. The
  money-moved gate already refused such a capture (`reversals_exceed_capture`)
  and returned it as `REVENUE_REVERSALS_EXCEED_CAPTURE`, but nothing persisted
  or surfaced it, so the excess stayed unaccounted for. The webhook now records
  the capture id, gross, reversed amount and exposure on the settlement block,
  and `silent-failure.mjs` raises `REVENUE_REVERSALS_EXCEED_CAPTURE` from those
  blocks instead of folding them into the generic blocked-payout finding.
  `test/silent-failure.test.mjs` covers the new finding and its exposure.
- `node auto_settlement_daemon.js --dry-run` now prints the rows, nets and rail
  each cycle would pay, without claiming, exporting or paying anything. It
  reuses the same ready-event scan and rail grouping as a real cycle, so the
  preview matches what would be paid, but returns before any claim, transfer
  or hold write. `test/auto-settlement-daemon.test.mjs` adds an offline case
  asserting the row is listed with its net and that no claim or export file is
  created.
- The scheduled audit's findings now become tracked work instead of lines in a
  CI log. `scripts/raise-findings.mjs` runs `runSilentFailureAudit({ write: false })`,
  lists existing GitHub issues titled `[finding] <code>`, creates one issue per
  current finding (title `[finding] <code>`, body carrying severity, domain,
  detail, owner action, remedy and SLA), updates an issue in place when its
  finding is still open, and closes the issue for any finding that has cleared.
  It is idempotent: a second run updates rather than duplicates, and `--dry-run`
  reports the plan without mutating. Flags `--root`, `--repo`, `--api-base`,
  `--dry-run` and `--json` make it usable from CI and from a local stub.
  `test/raise-findings.test.mjs` mocks the GitHub API and a held settlement
  block, and asserts one issue is created, none on the rerun, and the issue is
  closed once the hold is removed.
- A row whose refunds cover its capture can now be recorded as returned, so it
  stops being dropped and held on every cycle. The pre-transfer re-check drops
  such a row (`REVERSALS_COVER_CAPTURE`) and leaves it `VERIFIED` for the next
  cycle, which drops it again: there is nothing left to pay, the row never
  leaves the queue, its hold never closes and every audit lists it forever.
  `node auto_settlement_daemon.js --write-off-row <event_id> [--note …]`
  re-reads the capture's reversals from the ledger and writes the row
  `refunded`, with the capture, the returned total, who recorded it and the
  note, only when those reversals cover the whole capture. It refuses a row
  the daemon would not pay (already paid, exported, claimed, settled or a
  non-positive amount), a row that names no capture, a failed reversal read
  (a failed read is never "fully returned"), a partly returned row (the next
  cycle pays the net its refunds leave) and reversals in another currency; a
  refused row is left exactly as it was, and a row already recorded this way
  is not rewritten. `settled` and `paid_out` stay false, because a return is
  not income. The `REVENUE_SETTLEMENT_HELD` remedy now names the command
  instead of saying no command exists. An offline test drops and holds a
  fully returned row, records it, and asserts the hold closes on the next
  cycle while the other row in the batch is still exported; a second covers
  the partial-refund, unknown-row and missing-id refusals.
- `REVENUE_SETTLEMENT_HELD` now explains a row held for a missing currency.
  `groupEventsByRail` holds a row with no usable currency code as
  `CURRENCY_MISSING`, and the entry's impact, containment and obligation
  named every other cause, so an operator was told the revenue was held and
  nothing about this one. The entry now names it, forbids filling the
  currency from another row, from the amount or from a default, and says to
  re-record the row with the currency its provider capture states. Two
  offline tests cover it: one holds a `CURRENCY_MISSING` row in the
  settlement log and asserts the finding lists it with no currency and the
  remedy names the reason, and the test that reads every hold reason out of
  the daemon fails on a reason the remedy does not explain, so a reason
  added there fails here until it is explained.
- A row the pre-transfer re-check dropped as `REVERSALS_CHANGED` is now
  explained by the catalog entry it is reported under, not only listed. The
  entry's impact, containment and obligation described three causes — no owner
  account for the currency, a currency that disagrees with its proof, and a
  batch awaiting approval — and its remedy gave instructions for exactly
  those three, so an operator holding a row a late refund dropped was told
  nothing about it. The entry now describes that fourth cause, forbids making
  the row payable again by deleting its refund rows, and tells the operator to
  compare the hold's `authorized_net` and `fresh_total` with the capture's
  refunds, naming both halves the daemon writes: `REVERSALS_UNREADABLE` (fix
  the read, never take a failure as "no refund") and
  `REVERSALS_COVER_CAPTURE` (nothing is left to pay; the row has to be
  recorded as not payable, and no command in this repository does that yet,
  so it stays held and listed). An offline test puts a `REVERSALS_CHANGED`
  row in the settlement log, asserts the finding names it with its reason,
  and asserts the entry says what happened and what to do about it.
- The batch a pre-transfer re-check rebuilds is now checked against the owner
  directive before it is claimed. Step 4 validated the batch the re-plan
  discards, and the rebuilt one went straight to its claim, so the gate that
  carries the directive's rules — and the one a later change would follow —
  never saw the batch that is paid. (`createPayoutBatch` re-applied the same
  allowlist to the rebuilt batch, so no destination could slip through; what
  was missing was the named gate on the batch that is actually sent.) The
  rebuilt batch now goes through `preExecutionOwnerCheck` after its approval
  and before its claim, and a refusal there throws while no claim and no
  export exist, so a refused destination is never recorded as paid.
  `performSettlementCycle` takes the check as `ownerCheck`, defaulting to the
  real gate, so the path can be tested offline. The test fails the second
  check and asserts two different batch ids were checked, that no claim was
  written and that nothing was exported.
- A dispute that covers two transactions now has an offline Base44 test on the
  production write path: it asserts one reversal row per capture, each with its
  own capture's amount and capture id rather than the dispute total, and that a
  replay of each reversal is refused as `already_reversed` with no second
  negative row — so the same money is never netted twice.
- A refund that lands after a batch scanned the ledger no longer refuses the
  whole batch and leaves every other row unpaid. The re-check before the claim
  found one changed capture and threw (`REVERSALS_CHANGED`), so untouched rows
  waited for an operator although nothing about them had changed. The changed row
  is re-planned instead: a partly returned capture is paid the net its refunds
  leave, and one whose total could not be re-read or whose refunds now cover it
  is dropped from the batch and left unsettled, named in a hold and an error.
  The batch is rebuilt from the rows that can still be paid (its id names each
  row's amount, so it is a different transfer) and the claim — written after the
  re-check, still before the rail — records only those rows and their amount. A
  changed capture no row of the batch names still refuses it, because that row
  would be paid gross among the others. Offline tests re-price and drop a late
  refund while the other capture is still paid, and the re-plan helper is tested
  on its own.
- A dispute covering several transactions now reverses every one of them, not
  only the first. The mapper read `disputed_transactions[0]` and produced a
  single capture-keyed reversal, so the other transactions stayed counted as
  revenue the buyer had taken back, and a won dispute restored only the first
  return. Each disputed transaction now gets its own reversal, keyed and named
  by its own capture, with the transaction's own amount (the dispute total is
  not one transaction's); a multi-transaction dispute also keys its unmatched
  line and production dedupe by capture, since one dispute id covers them all.
  A single-transaction dispute keeps its old event id and amount, so a replay
  still finds the row it wrote. An offline test opens a three-transaction
  dispute against three captures and asserts three negative rows net revenue
  to zero, then resolves it in the seller's favour and asserts all three
  captures are whole again.
- A refund the production ledger applies now closes its pending unmatched line
  instead of leaving it open forever. The webhook's close passed the capture,
  event id, type and amount but not the provider refund or dispute id, while
  the line had been stored under `refund:<id>`/`dispute:<id>`; the close then
  derived the event id, found no line, and `REVENUE_REVERSAL_WITHOUT_CAPTURE`
  kept raising a refund that was already netted. The provider id now travels
  with the closing record (a won dispute closes its dispute line the same way)
  and the closing line reuses the open line's key. An offline test stores a
  refund and a dispute line under their provider ids and closes each through
  the production result, asserting the audit finding is gone.
- A provider-stated zero or negative refund amount now reaches the ledger's
  refusal instead of being read as "no amount stated". The PayPal mapper
  converted any non-positive value to null, and null reverses the whole
  capture, so a broken refund notification still cancelled a payout that was
  never returned. The mapper keeps the stated number (and a non-numeric stated
  value as-is) so `invalid_amount` and the critical
  `REVENUE_REVERSAL_AMOUNT_INVALID` finding fire; an amount PayPal does not
  state is still null and still reverses the capture. An offline test maps a
  `0.00` and a `-75.00` refund and asserts both are refused with no ledger row
  written.
- A refund PayPal denies or fails, and a dispute resolved in the seller's
  favour, now writes a positive row that cancels the return it had subtracted.
  The negative row written at refund or dispute time stayed in the ledger
  forever, so a won dispute kept reducing payouts for money the owner still
  held. The correction is keyed to the same provider refund or dispute id (the
  direction is part of the dedupe identity, so a return and its compensation
  are two rows, not one), restores exactly the cancelled return's amount and
  never the notification's, and is refused when the return is not in the ledger
  or when a correction already exists. The mapper recognises
  `PAYMENT.CAPTURE.REFUND.DENIED`/`.FAILED` and
  `CUSTOMER.DISPUTE.RESOLVED` with `RESOLVED_SELLER_FAVOURS`; the silent-failure
  audit continues to read returns only. Tests cover the mapper, a local
  dispute that is opened and won (the capture is whole again and a replay does
  not credit twice), a denied refund with nothing recorded, the production
  write and its replay, and the gate paying a capture whose dispute was won
  instead of keeping it netted.
- A refund, reversal or dispute that declares a zero or negative amount is now
  refused with `invalid_amount` and a critical `REVENUE_REVERSAL_AMOUNT_INVALID`
  finding instead of being reversed for the whole capture. The amount fallback
  was meant for a notification that states no amount (a fresh dispute), but it
  also caught a stated zero or negative one: that netted a return nobody made
  and cancelled the payout. Both the local ledger and the Base44 write refuse
  it and write nothing, naming the capture, the declared amount and the ledger.
  An offline test declares 0 and -75 against a 75 capture and asserts the
  refusals, the findings and that the capture is still whole; the Base44 path
  asserts no row is created.
- The settlement daemon now re-reads a claimed capture's reversals right
  before the transfer and refuses the batch when they changed. It read every
  capture's returned money once, before claiming the rows, so a refund that
  landed between that scan and the rail was still paid out gross. The fresh
  read is bounded like the first one; a capture whose approved net no longer
  matches what it has returned refuses the whole batch, the claim stays open
  with `reversals_changed`, and a re-read that fails is refused the same way
  instead of paying an unknown amount. An offline test settles a capture with
  no reversal, then with a full and a partial refund after the scan, and
  asserts the refusal, the numbers and the failed-read case.
- The silent-failure audit no longer reads a partly-seen ledger as clean. Its
  revenue evidence read stops at a 300-file budget and used to drop a file it
  could not parse, so a large or corrupt ledger produced "no findings". It now
  returns `capped` and every unparsable file it met, and the audit raises
  `AUDIT_BLINDSPOT` naming the spent budget and the file(s) instead of
  narrowing what it claims to know. Only files left unread are named: a ledger
  that fits the budget is still clean. An offline test fills a ledger past the
  budget and one corrupt evidence file and asserts both findings, the cap and
  the named file.
- A reversal no ledger could net is now one durable open line keyed by the
  provider's refund or dispute id, not by the notification's event id. A retried
  webhook and a later import carry two event ids for one refund, so the second
  record no longer opens a second line and the retry now closes the line the
  webhook opened instead of applying the return again; a line written before
  this change, under its event id, is still found and closed. Records with no
  provider identity still fall back to their event id. An offline test records
  one refund under two event ids and asserts a single line, a single open
  record and a close that leaves nothing open, and keys a dispute by its
  dispute id.
- A capture whose reversal rows return more than the capture itself is now
  refused with `reversals_exceed_capture` and raised as a critical
  `REVENUE_REVERSALS_EXCEED_CAPTURE` finding, instead of being netted into a
  negative payout that paid money in the wrong direction. This is a broken
  record (one refund written twice, or a partial refund larger than the sale),
  not a fully refunded capture: that still reads `refunded_before_settlement`.
  The finding names the capture, its gross and reversed amounts and nothing is
  written. An offline test over-refunds a 19 USD capture by 25 USD and asserts
  the refusal, the finding and an empty ledger.
- When the local and production ledgers hold the same provider refund or dispute
  with different amounts or currencies, the audit now raises
  `REVENUE_REVERSAL_SOURCE_MISMATCH` (critical) instead of silently keeping
  whichever copy was read first. The merge still keeps one row so a reversal is
  not counted twice, but it compares every duplicate's amount and currency and
  reports the difference, naming both copies and the provider id. A field that
  only one copy states is unknown, not a disagreement. An offline test merges a
  refund with two amounts and a dispute with two currencies and asserts both
  conflicts and the finding.
- The negative reversal write is now idempotent by the provider's refund or
  dispute id, not only by the reversal event id. The webhook, an import and a
  retry can each see one refund under their own event id; the local ledger and
  the Base44 ledger now keep the first row and refuse the rest, naming the row
  that was kept. Settlement already netted these copies once, but the ledger
  itself, its reports and the reconciliation read were counting the same refund
  twice. Tests write one refund under two event ids in both ledgers and assert a
  single negative row remains.
- Production refund and dispute rows are now netted only by the provider's
  refund or dispute id: the event id on a production row no longer merges two
  distinct returns that happen to share one, so two real refunds stay two
  subtractions. A local copy is still matched against the production event ids,
  so one refund read from both ledgers is still counted once, and the batch
  totals fixture again records three separate refunds and asserts they total 15.
- A refund or a dispute the PayPal ledgers recorded under two event ids is now
+  netted once, by the provider's refund or dispute id, so one returned payment
+  can no longer be subtracted twice and make the settlement gate refuse the rest
+  of a legitimate payout. The settlement gate, its batch totals and the
+  silent-failure merge all key the same way; a row with no provider identity
+  still falls back to its event id. Tests write one refund and one dispute in
+  both ledgers under different event ids and assert each is counted once, in
+  the settlement gate and in the one-scan batch totals read.
- A revenue row settled by the PayPal batch sync now records when it became
  paid, in the same `settled_at` field the daemon and the payout webhook write,
  along with the batch that paid it. The sync was the last writer of `paid_out`
  that stamped neither, so a refund arriving after it could not be ordered
  against the payout and the after-settlement audit counted it as unplaceable
  instead of raising `REVENUE_REVERSED_AFTER_SETTLEMENT`. The stamp is written
  in the same update as the status and the proof metadata, and the sync's
  reported `updates.revenues` carries both values. The sync also now uses the
  parsed batch `paypalRequest` returns instead of calling `json()` on it again,
  which made every sync end in `paypal_api_error` and left this write path
  unreachable. Tests settle a batch through the real sync function with stubbed
  PayPal and Base44 responses and assert the row and the report.
- A reversal whose capture no ledger holds is no longer a stderr line that
  disappears. The webhook persists every unmatched refund, reversal or dispute
  to `data/resilience/unmatched-reversals.ndjson`, keyed by the reversal event
  so the local and production failures of one refund are one open record. The
  audit now reads that log and raises `REVENUE_REVERSAL_WITHOUT_CAPTURE` for
  each open reversal, naming the capture, amount, currency and how long it has
  been unmatched; the audit retries the whole log whenever Base44
  credentials exist, and the webhook retries it on each reversal notification,
  applying the reversal to both ledgers once the capture appears and closing
  the line only after production accepts it. A reversal that has still found no
  capture stays open and stays a finding. Tests cover the durable record and its
  deduplication, the audit finding opening and closing, the retry applying only
  once the capture exists, and the live webhook persisting an unmatched refund.
- Settlement now nets a refund the production ledger never received. The
  webhook writes a reversal to the local ledger first and to Base44 second; when
  the Base44 write failed, the settlement gate read only Base44, so the capture
  still looked unrefunded and could be paid out gross. The gate and the batch
  totals now read the local reversal rows as well, deduplicating by the reversal
  event id so the normal case — the same refund present in both ledgers — is
  still netted once. A local-only refund reduces what may be paid, and a fully
  returned capture is refused exactly as a production reversal would be. Tests
  cover a local-only refund through the gate, the same refund in both ledgers,
  and the batch totals path.
- A successful PayPal payout item can no longer settle a revenue row it does
  not prove. The webhook wrote `paid_out` whenever an item reported `success`,
  without comparing the item with the settlement the gate authorised: a partial
  item, one in another currency, or one from a different batch still settled the
  full row. The gate now returns the batch the row records, and the webhook
  refuses with `payout_amount_mismatch`, `payout_currency_mismatch` or
  `payout_batch_mismatch` — recorded in the settlement block log like every
  other refusal — unless the item's amount equals the net the gate authorised,
  its currency is the authorised one, and a row that records a batch is
  completed by that batch. A row with no batch is not contradicted; the item's
  batch is what the webhook records on it. Tests cover each mismatch and the
  matching transfer.
- A revenue row the PayPal payout webhook marks `paid_out` now records when,
  in the same `settled_at` field the daemon writes. The after-settlement audit
  orders a refund against that stamp, so a row settled by the webhook used to
  carry no time at all: a refund arriving after it could not be placed and was
  only counted as unplaceable instead of raising
  `REVENUE_REVERSED_AFTER_SETTLEMENT`. The row is stamped in the same update
  that writes the status and batch id, so there is no window where it is paid
  without a time. Tests assert the webhook's patch carries a real timestamp and
  that the audit reads the row back with it and still sees a later refund.
- One provider capture can no longer be settled twice. Two ledger rows can name
  the same capture — a webhook replay recorded under another event id, a manual
  import beside the webhook row — and the settlement gate authorised each row
  on its own, so both entered the batch and the same money went out twice. The
  gate now refuses a capture another row was already paid out for
  (`capture_already_settled`), reading the paid captures from the batch's
  single ledger pass, or from the same scan that totals the reversals when a
  row is settled on its own. The daemon also refuses a second row for a capture
  it has already taken into the current batch
  (`duplicate_capture_in_batch`), which the settled set cannot see because it
  is read before the payout. An `export_ready` row counts as committed for
  this check, since its file may already have been uploaded. Only one row is
  paid; the duplicate stays unsettled and its refusal is recorded. Tests cover the batch facts, the
  sibling already paid in the ledger, and a daemon cycle whose two rows name
  one capture exporting one payout and refusing it again next cycle.
- The settlement and audit reversal scans no longer read the whole ledger. A
  reversal row cannot be written before the capture it names, and the ledger is
  ordered by `created_date`, so the settlement cycle bounds its totals scan at
  the oldest capture in the batch, the gate's per-capture fallback at its own
  row, and the hourly audit at its reversal window, each less a two-day margin
  for clock skew and a webhook retried days later. The scan stops at the first
  page whose newest row is older than the bound instead of walking to the end,
  and a row written late for an older capture stays inside the bound because
  its own date is recent. Tests read a 1,202-row ledger in two pages for both
  the batch and the audit, and assert a reversal written today for a
  forty-day-old capture is still counted. The post-settlement join sees payouts
  recorded inside the scanned range, so a refund of a payout far older than the
  reversal window is no longer joined to it.
- A capture refunded, reversed or disputed after it was paid out is now an audit
  finding. The audit joined reversals only to the fulfilment queue, so a
  reversal naming a settled row with no delivered line — or one that arrived
  long after delivery — was invisible: the owner had sent the payout, the buyer
  had the money back, and the only trace was a smaller ledger total. The Base44
  reversal read now also collects paid-out captures from the same pass, with
  the batch that paid them and when it was stamped, and the audit raises
  `REVENUE_REVERSED_AFTER_SETTLEMENT` (high) for a reversal recorded after that
  settlement inside the reversal window, naming the capture, payout batch,
  amount and currency. A reversal recorded before the payout was authorised was
  netted against it and is not reported; a row settled with neither `settled_at`
  nor `exported_at` cannot be ordered and is counted in the evidence instead of
  guessed at. Tests cover a refund after the payout naming its batch, a refund
  the payout already netted staying quiet, and a refund after a manual CSV
  export.
- Net settlement now refuses a reversal recorded in a different currency from
  its capture instead of subtracting it as if it were the capture's currency.
  `reversalOf` dropped the reversal row's currency, so a €20 refund of a $30
  capture was netted as $10 payable when roughly $22 had come back — and the
  reverse case under-refused and blocked a legitimate payout. The totals now
  carry the currency of every reversal row (both the once-per-cycle map and the
  single-capture fallback), and the gate refuses
  `reversal_currency_mismatch` before any net amount is computed when a row
  naming the capture is in another currency; nothing is written. A reversal
  recorded before its currency was stored carries none and cannot contradict
  the row. Tests cover a euro refund refused with no write, a batch map carrying
  the foreign currency to the gate, and a same-currency dispute still netted.
- `scripts/backfill-settlement-evidence.mjs` now reads the whole ledger instead
  of stopping at 5,000 rows. The evidence backfill exists to bind blocks for
  rows the settlement gate refuses as `settlement_evidence_missing`, and its
  cap meant the oldest rows — the ones most likely to predate ingest-time
  binding — were never examined, so re-running with a larger `--limit` was the
  only way to reach them. The scan now pages to its end like the settlement
  scan, de-duplicates rows by id so a row served again after a page shift is
  examined once, and stops if the entity replays a page instead of advancing.
  The `--limit` option and the `truncated` report go with the cap they served.
  A test puts the only eligible row at 5,201 behind reversal rows and asserts it
  is examined after several pages, and another asserts a row served twice is
  counted once.
- The silent-failure audit now reads every reversal in the Base44 ledger, not
  just the newest 5,000 rows. `readBase44RevenueReversals` paged through the
  capped `listRevenueRows` read, so on a larger ledger every older reversal was
  invisible: `REVENUE_REVERSED_AFTER_FULFILLMENT` went quiet for exactly the
  refunds most likely to be old enough to matter, and its silence looked like a
  clean audit. The reader now pages the ledger to its end like the settlement
  scan, de-duplicating by id so rows arriving mid-scan cannot make it skip one,
  and returns the rows it scanned. The `truncated` flag is gone with the cap it
  reported — a read can no longer end early except by failing, which the CLI
  already records as `status: error` — and the audit evidence keeps
  `base44.scanned`. A test puts a reversal at row 5,201 behind 5,200 capture
  rows and asserts it is returned and the reader paged.
- Recording a refund no longer gives up on a ledger past 5,000 rows. The
  reversal creator looked for the capture it reverses through a capped
  `listRevenueRows` read, so on a larger ledger a real refund found nothing and
  came back `capture_search_truncated`: the reversal was never written and the
  capture it should have reduced stayed payable in full. The lookup now pages
  the ledger to its end like the settlement scan, de-duplicating by id so rows
  arriving mid-scan cannot make it skip one, and stops as soon as it has the
  capture. `capture_search_truncated` is gone; a capture that really is absent
  is `capture_not_found`. A test puts the capture at row 5,201 and asserts the
  reversal is written, and a missing capture on a ledger that large is still
  reported as not found rather than truncated.
- A settlement cycle now reads the ledger's reversal totals once
  (`readReversalTotals`) and passes the map to the gate for each row, instead of
  the gate scanning the whole ledger once per approved claim — a hundred-row
  batch used to read the ledger a hundred times every cycle. The gate keeps its
  single-capture read as the fallback when no map is supplied, and a failed
  batch read leaves the map unset so each row refuses rather than paying gross.
  A daemon test settles two rows (one refunded) and asserts the ledger is read
  exactly once.
- The reversal scan behind net settlement now pages the ledger to its end
  instead of stopping at 5,000 rows. The old cap only counted as “unprovable”
  above its limit, which would have refused every settlement — freezing payouts
  entirely — as soon as the ledger outgrew it. Rows are de-duplicated by id
  because rows arriving mid-scan shift later pages; only a failed read now
  refuses with `reversals_unreadable`. The gate test covers a 5,200-row ledger
  whose capture reversal sits past the old cap.
- Settlement now pays net of reversals. A refund, reversal or dispute is a
  separate negative revenue row naming the capture, so the capture itself stays
  `VERIFIED` and was paid in full — the buyer had the money back and the owner
  was paid money nobody received. The settlement gate now sums the reversal rows
  that name the capture (`metadata.reversal_of`, kind `refunded`/`reversed`/
  `disputed`) and authorises only the remainder: a fully returned capture is
  refused with `refunded_before_settlement`, a partly refunded one is approved
  for its net amount, and a ledger too large to prove which rows name the
  capture is refused rather than assumed clean. The daemon pays the approved
  net in its batch items and batch id while the ledger row keeps its gross
  amount and its reversal rows, recording `gross_amount`/`net_amount` on the
  settlement details. Tests cover a fully refunded capture being refused with no
  write, a partially refunded one authorised for the remainder with another
  capture's refund ignored, and a daemon cycle exporting 12 of a 19 capture
  refunded by 7.
- Revenue the daemon refuses to settle is now a settlement finding and daemon
  health, not a console line. A row with no payable owner account, a missing or
  mismatched currency, and a batch waiting for manual approval reached only
  `console.error` and the in-memory error list, which the payout sentinel never
  reads — and an unapproved batch was not persisted anywhere at all (no claim is
  written until it is approved), so stranded revenue looked exactly like an idle
  daemon. Every cycle now writes the holds it decided on to
  `data/resilience/settlement-blocks.ndjson` as a `held` line, keyed by revenue
  row or `batch:<key>`, and closes the ones it no longer holds; the audit reads
  those lines as `REVENUE_SETTLEMENT_HELD` (never as a blocked payout) and
  `getDaemonHealth().held_revenue` lists the same rows with their reason,
  amount, currency and detail. Tests cover a euro row held for want of a payable
  account (finding line, health entry, and the hold closing once the row leaves
  the queue) and a batch above its ceiling held for approval with its batch id,
  amount and rows, writing no export and no claim.
- A BANK_WIRE or PAYONEER export that bounces after it was confirmed now has a
  return path. Those rails end at a CSV a human uploads, and once
  `--confirm-payout` marked the rows `paid_out` nothing looked at them again: a
  returned wire left the revenue counted as received while the money was back
  with the owner, the manual-rail counterpart of the provider return gap. The
  bounce can now be recorded from either place that can know it. A statement
  import whose returned line names a confirmed export's revenue id or batch id
  holds those rows at `payout_returned` (a returned credit is evidence the
  transfer came back, not that a second one will land), and an operator can run
  `--return-payout <batch_id>` to record it and put the rows back at `VERIFIED`
  for a new attempt. Either way the return is stamped on the row and the claim,
  the batch stops counting as a paid export and the next attempt gets a new
  batch id, while a batch that keeps bouncing is held rather than retried in a
  loop. Tests cover an operator return reopening a confirmed export, a statement
  return holding its rows, refusals for an unconfirmed, provider-paid or unknown
  batch, an all-or-nothing refusal when a row belongs to another batch, and a
  dry run changing nothing.
- Return reconciliation no longer reads every closed payout batch on every
  cycle, and a batch whose provider state cannot be read no longer keeps the
  settlement cycle red. The previous pass asked the provider about every closed,
  provider-paid claim every five minutes — one request per settled batch per
  cycle — and a batch the provider can never answer for (a deleted or foreign
  payout id) reported a failure every time, so the daemon's health log stayed
  open forever while nothing was wrong with the money it was holding. Each check
  is now stamped on the claim (`return_checked_at`, `return_check_outcome`,
  `return_check_count`), and a batch checked within the new
  `PAYOUT_RETURN_RECHECK_HOURS` interval (default 24) is skipped, so a late
  return is still found when the interval expires. A provider read that fails is
  reported separately as `unreadable` and is logged without failing the cycle;
  only a batch that really came back, or a return that could not be written to
  the ledger, is a settlement failure. Tests cover an unreadable provider state
  leaving the row and claim untouched, being stamped, and not being re-read in
  the same interval, plus a claim re-read once its check is older than the
  interval and reopening its row.
- A payout the provider returns after it was recorded as paid now reopens the
  revenue it settled instead of staying `paid_out` forever. The daemon marked a
  row paid as soon as the rail accepted the batch and never read the payout
  again, so a PayPal transfer that later came back as RETURNED (a closed
  recipient account, a wrong address) left the revenue counted as received and
  the owner unpaid, invisible to `fetchReadyForSettlement`. Every cycle now
  reads each closed provider-paid batch back from the provider and, only when
  every item came back, clears the marks the payout wrote, records the return on
  the row and the claim, and puts the row back at `VERIFIED` so the same gate,
  proof and currency checks authorise any second transfer. A batch with one
  successful item is left paid (part of the money arrived), a pending item is
  not a return, and a row that has already been returned once is held at
  `payout_returned` and reported as `PAYOUT_RETURNED_UNRESOLVED` instead of
  re-paying a destination that keeps bouncing. A returned claim also counts as
  an attempt, so the retry travels under a new batch id rather than reusing the
  `sender_batch_id` PayPal refuses. Tests cover a full return reopening its row
  and stamping its claim, a partly returned batch staying paid, a second return
  holding the row for a human, and an unreadable provider state leaving every
  row untouched.
- Offset paging in `fetchReadyForSettlement` no longer lets one revenue row
  enter a batch twice. The daemon pages the ledger 100 rows at a time, and a
  ledger that changes between page reads can shift the window so the last row
  of one page is the first row of the next; that row was then counted twice
  against the settlement ceiling and could be paid twice. Page reads are now
  de-duplicated by row id, so a row appears at most once no matter how the
  pages overlap. A test pages a 100-row first page whose final row is repeated
  as the only row of the second page and asserts 100 unique rows are queued,
  with the repeated one present exactly once.
- The settlement daemon now queues rows whose proof lives only in metadata.
  `fetchReadyForSettlement` required a non-empty top-level `verification_proof`,
  but ingest writes the proof into `metadata`, so a row carrying only
  `metadata.verification_proof` was never selected — while the settlement gate,
  which resolves the proof through the shared `revenueVerificationProof`, would
  have approved and paid it. Those rows sat unsettled indefinitely with no
  finding. The ready filter now uses the same resolver, so metadata and legacy
  top-level proofs both make a row settleable and only a row with no proof at
  all is skipped. A test feeds the fetch a metadata-only row, a proofless row
  and a legacy top-level row, and asserts the first and third are queued while
  the second is not.
- The settlement daemon now pays exactly the amount and currency the gate
  approved, not the numbers in its earlier snapshot. `performSettlementCycle`
  lists the ready events once, then `processRailBatch` asks
  `authorizeRevenueSettlement` about each row, which re-reads it; a row edited
  in between — a corrected amount, a changed currency — had the gate approve
  one transfer while the batch was built from the other, so the payout moved
  money nobody authorised against evidence that never covered it. An approval
  now returns the `amount` and `currency` it verified, and a batch item that
  disagrees with either is refused (`STALE_SNAPSHOT`) and left unsettled
  instead of entering the batch. Tests run a cycle whose listed snapshot says
  19 against a row and bound evidence of 25, and assert nothing is exported or
  marked while the refusal names both numbers, plus that an approval reports
  what it verified.
- Every path that reads a revenue row's verification proof now uses one
  precedence, defined in `revenueVerificationProof`: `metadata.verification_proof`
  wins and the top-level `verification_proof` is the fallback for older rows.
  Ingest writes the proof into metadata, but a row can carry both — a replay, a
  repaired row — with different psps, amounts or currencies. `verificationProofCurrency`
  (the daemon's batch check) and `settlementEvidenceProof` read the top-level
  field first while the settlement gate read metadata first, so the same row
  could be refused by one and paid by the other. The gate, the currency check,
  the settlement-evidence block, the money-moved gate, `classifyRevenueEvent`,
  the evidence backfill and the amount-reconciliation script now resolve the
  proof through the shared helper, so a disagreement can no longer be judged
  two ways. Tests cover a row carrying both with opposite currencies: the gate
  approves on the metadata proof and refuses on it, the daemon's currency check
  reports the metadata currency, and a row with only the legacy top-level proof
  still resolves.
- Cycle and rail-batch failures in the settlement daemon are now incidents, not
  only log lines. `performSettlementCycle` and its interval recorded errors in
  `console.error` and the in-memory `state.errors` array, which the payout
  sentinel never reads, so a daemon failing every cycle was indistinguishable
  from one with nothing due: health stayed green and no audit finding was
  raised. Every cycle failure, rail-batch failure and blocked claim-store read
  now appends a `daemon_error` line to the same append-only
  `data/resilience/settlement-blocks.ndjson` the blocked-settlement findings
  use, keyed on `daemon:cycle` rather than a revenue row so repeated failures
  collapse into one open line. The silent-failure audit raises
  `SETTLEMENT_DAEMON_ERROR` (high) with the phase, rail, error and age, and
  deliberately does not report it as `REVENUE_SETTLEMENT_BLOCKED`, since no
  payout is implied. A later cycle that completes without a cycle or batch
  failure appends the closing line, so the finding clears on recovery instead
  of staying red; the close is written only when a line is still open, so a
  healthy host keeps no log. If the append itself fails, the daemon writes a
  critical `SETTLEMENT_DAEMON_ERROR_UNLOGGED` line to stderr rather than losing
  the failure. Tests cover the written line, the audit finding, its clearing,
  the one-line-per-daemon collapse, and a failing rail batch naming its rail.
- A ledger read failure is now a reported cycle error instead of an empty
  settlement queue. `fetchReadyForSettlement` caught every error from the
  paged `list` calls and returned `[]`, so a Base44 outage, an expired service
  token or a malformed response printed "✅ No events ready for settlement" and
  left health green while no revenue was settled for as long as the problem
  lasted. The failure now throws `REVENUE_EVENTS_UNREADABLE`, naming the
  underlying error, and `performSettlementCycle` records it as a cycle error so
  health shows it and nothing is settled from a ledger that could not be read;
  an empty list still means an empty queue. `fetchReadyForSettlement` takes an
  injectable entity so the distinction is tested offline, including that an
  unreadable ledger is never logged as empty.
- The shared settlement gate now refuses a row whose own `verification_proof`
  names a different currency from the row. `authorizeRevenueSettlement` built
  its proof currency from the row's `currency` and never read the proof's, so
  the webhook/marking path could write `paid_out` for a row recorded as USD
  whose provider evidence verified a EUR capture — the daemon's batch checks
  caught that disagreement, the gate every other settlement path runs did not.
  A row whose proof names another currency is now refused
  (`provider_currency_mismatch`) before its bound evidence is read, and nothing
  is written for it. A proof with no currency is treated as an older record, not
  a disagreement, so rows bound before this field existed still settle. Tests
  cover the refusal, the matching-currency approval and the missing-currency
  case.
- A payout now refuses a row whose two records disagree about its currency, and
  a per-currency auto-approve ceiling above the dollar tier is ignored unless it
  is acknowledged. The batch currency comes from the row's `currency`, while
  `verification_proof` names what the provider actually verified: a row recorded
  as USD whose proof verified a EUR capture was grouped, counted and paid as
  dollars, and nothing compared the two. `groupEventsByRail` now leaves such a
  row unsettled (`CURRENCY_MISMATCH`), and `createPayoutBatch` refuses any batch
  containing one, along with a row whose ledger currency is not the batch
  currency. Separately, `getCurrentAutoApproveThreshold` no longer trusts an
  `AUTO_APPROVE_THRESHOLD_<CCY>` value above the USD tier for the current
  deployment week: an extra zero in that variable would have raised the auto-
  approval limit silently, so a figure above the dollar ceiling waits for
  manual approval unless `<CCY>` is deliberately allowed with
  `AUTO_APPROVE_THRESHOLD_<CCY>_ABOVE_USD=1`. The comparison is nominal because
  no conversion happens here, which is why the acknowledgement is required.
  Tests cover the proof/ledger disagreement at grouping and at batch creation,
  and a euro ceiling under, above, and above-but-acknowledged.
- Which currencies an owner account can be paid in is now declared on the
  account itself, not as one `OWNER_PAYABLE_CURRENCIES` list shared by every
  account. The list could only say that a euro payout was allowed, not which
  account could receive it: once `EUR` was declared, selection could hand a euro
  transfer to a dollar-only account, and enabling it for the Payoneer account
  enabled the bank with it. Each payable `OWNER_ACCOUNTS` entry now carries
  `currencies` (default `['USD']` when absent), and `selectOptimalOwnerAccount`
  checks the currency on the account it is about to pay. When the account
  preferred by the amount band does not receive the currency, selection falls
  through to the other account instead of returning it, and when neither does,
  nothing is selected — as before. The crypto entries declare no fiat currency
  and stay unpayable by this daemon. Tests cover a euro row refused by the
  dollar defaults, a currency declared per account, and the large-amount band
  falling through from a dollar-only bank to a euro-capable Payoneer account.
- Settlement batches are now one rail and one currency. `groupEventsByRail`
  keyed batches on the rail alone, `createPayoutBatch` summed every event's
  amount and then labelled the total with the first row's currency, and the
  auto-approve ceiling — a dollar figure — was compared with that mixed total,
  so a EUR row could be paid as part of a USD batch at an amount nobody chose.
  Grouping now keys on rail and currency, a row with no three-letter currency
  is left for a human (`CURRENCY_MISSING`), and `createPayoutBatch` refuses any
  batch that still reaches it with more than one currency
  (`MIXED_CURRENCY_BATCH`); its items are priced in the batch currency rather
  than each row's own string. The ceiling is per currency: the tier figures stay
  the dollar ceilings, another currency is auto-approved only up to its own
  `AUTO_APPROVE_THRESHOLD_<CCY>` (or per-tier `..._WEEK1`/`_WEEK2`/`_WEEK3`/
  `_DEFAULT`) and otherwise waits for manual approval. `selectOptimalOwnerAccount`
  now uses the currency it was given: it selects nothing for a currency the
  owner accounts are not declared to receive, instead of routing it to the
  dollar account (the declaration is per account; see the entry above). Tests
  cover a euro row left unpaid beside a dollar row, the two
  currencies exporting as two batches once both a payable currency and its own
  ceiling are declared, the mixed-currency refusal, and the currency-aware
  account selection.
- A batch id now names the transfer, not just its rows, and is never reused.
  `computeBatchId` hashed only the rail and the sorted row ids, so a batch that
  was released as never sent recomputed the same id on the next cycle — and
  `claimPayoutBatch` replaced the closed record it found there, dropping the
  released attempt's resolution. The old export file and the new transfer then
  shared one id, and a confirmation could not say which of them it paid. The id
  now digests each row's amount and currency as well as its id, plus an attempt
  number, so the same rows with a changed total or a new attempt are a different
  batch; `releasedPayoutAttempts` counts the attempts already released for the
  rows and the daemon builds the next one under that number. A recorded batch id
  is never claimed again: an open one still refuses `already_claimed`, and a
  closed one refuses `batch_already_closed` with the old record — and its
  resolution — left intact, so a retried cycle with a lost row mark re-exports
  nothing and waits for the operator's confirmation instead. A paid
  confirmation already recorded under an id also refuses a second one
  (`already_confirmed`) no matter which record holds it. Tests cover the
  amount/currency/attempt id, a closed id refusing a re-claim without replacing
  the record, the second paid confirmation, the released-attempt counter, a
  released batch re-exporting under a new id, and a retried cycle no longer
  exporting a second file.
- The payout claim store is now written under an exclusive lock and flushed to
  disk. Every writer (`claimPayoutBatch`, `recordPayoutOutcome`,
  `confirmPayoutBatch`, `resolvePayoutClaim`) read-modify-wrote the whole JSON
  with no coordination, so the daemon claiming a batch and an operator running
  `--confirm-payout` at the same time could each save a version based on the
  file before the other's change — losing the in-flight claim that is the only
  record money may already have left, and opening the way to paying it again.
  Writes now take `<store>.lock` with `wx`, hold it across the read, the change
  and the rename, and release it after; a writer that cannot get it within
  `PAYOUT_CLAIM_LOCK_TIMEOUT_MS` (5000) is refused as `claim_store_locked`
  rather than writing blind, and a lock left by a killed process is taken over
  once it is older than `PAYOUT_CLAIM_LOCK_STALE_MS` (60000). The atomic writer
  now also `fsync`s the temp file before the rename and the directory after it,
  so a power loss cannot keep the rename and lose the bytes. Tests cover a held
  lock refusing all four writers without touching the store, the stale takeover,
  and the fsyncs.
- An exported batch that was never uploaded can now be released from its
  waiting claim. A CSV export closes its own claim as soon as the file is
  written, so the state an operator resolves is normally `closed` with no
  resolution — and `--resolve-claim` refused it as
  `PAYOUT_BATCH_NOT_RELEASABLE`, leaving a batch everyone knew was never sent
  with no way out: no payment to confirm and no rows back in the queue. That
  state is now releasable under the same evidence a confirmation uses: the
  claim must record a `manual_csv` export whose `export_filename` still exists
  in `exports/`, otherwise the batch is refused as
  `PAYOUT_BATCH_EXPORT_MISSING` with the path. The not-sent resolution is
  stamped on the closed claim, so the batch leaves daemon health's
  awaiting-confirmation queue and the audit's `PAYOUT_EXPORT_UNCONFIRMED`
  finding, cannot later be confirmed as paid (`PAYOUT_BATCH_NEVER_SENT`), and
  its rows go back to `VERIFIED` exactly as the open-claim release does. Tests
  cover the CLI release from the waiting state (claim resolved, rows released,
  queue empty, confirmation refused) and the missing export file (nothing
  written, claim still waiting).
- Closing a claim as never sent now returns its rows to the settlement queue.
  `--resolve-claim` recorded the resolution and left the rows at `export_ready`,
  which the settlement selector never takes, so the revenue it said was payable
  again could never be paid. `resolveExportedBatch` now releases the batch's
  rows: `VERIFIED`, with `settled`, `paid_out`, `payout_batch_id` and
  `exported_at` cleared and the releasing batch stamped on the row. The claim is
  closed first and the rows written second, so reconciliation — which reads only
  open claims and counts `export_ready`/settled rows as accounted for via
  `revenueRowAccountedFor` — can never mistake the batch for paid or re-close
  it; a released row is `VERIFIED` and therefore unaccounted for by design.
  Every row is validated before any is written: a paid row or a row another
  batch owns refuses the whole release (`PAYOUT_ROWS_NOT_RELEASED`) and leaves
  the claim open, and running the command again on an already-closed batch
  finishes an interrupted release instead of failing. Tests cover the CLI path
  (claim closed, rows released, second run idempotent), the next cycle exporting
  the released row again under a new claim, and the refusal leaving the claim
  and every row untouched.
- An exported CSV batch a crash left open can now be recorded as paid.
  `confirmExportedBatch` refused every open claim before reading its rail, so a
  batch whose export ran and was recorded but whose claim never closed — the
  rows sit at `export_ready`, the file is on disk, the operator uploaded it —
  could never become `paid_out`, and the remedy that names `--confirm-payout`
  for it always exited 1. That one state is now accepted: the claim must be
  `executed` with `execution.method: manual_csv` **and** its `export_filename`
  must exist in `exports/`, otherwise the batch is refused as before
  (`PAYOUT_BATCH_UNRESOLVED`) or, when only the file is missing, as
  `PAYOUT_BATCH_EXPORT_MISSING` with the path. The rows are still validated
  whole before any write, then marked paid_out, then the claim is closed with
  the execution it recorded and stamped paid. Two tests cover the accepted state
  (rows, confirmation note, claim closed as paid) and the missing file (nothing
  written, claim left open).
- An exported payout batch nobody confirms now becomes an audit finding, not just
  a field in daemon health. `PAYOUT_EXPORT_UNCONFIRMED` (high) reports every
  closed manual-CSV claim still waiting past the confirmation window (3 days,
  `--export-confirm-days`), with its batch, rail, amount, export file and age,
  and `evidence.payout_claims.awaiting_confirmation` counts the queue. A batch
  confirmed paid, closed as never sent, or inside the window is not a finding,
  and an export whose age cannot be read is reported rather than assumed young.
  Daemon health and the audit share one predicate
  (`exportedClaimsAwaitingConfirmation`), so they cannot disagree about which
  batches are waiting.
- The payout findings now have a schedule where their evidence lives.
  `PAYOUT_CLAIM_UNRESOLVED`, `PAYOUT_EXPORT_UNCONFIRMED` and
  `REVENUE_SETTLEMENT_BLOCKED` read the payout claim store and the
  blocked-settlement log, which exist only on the settlement host; the
  `Swarm Tick` audit runs on a clean GitHub runner, where a missing store reads
  as an empty one, so those three could never fire there.
  `.github/workflows/payout-sentinel.yml` runs
  `scripts/silent-failure.mjs audit --fail-on high` hourly against a
  configurable root and fails the job on high or critical findings. Its
  preflight refuses to run the audit at all unless the claim store is readable,
  because a green run that read no store is a false clearance; the
  blocked-settlement log is only reported as present or absent, since absence
  is the normal state of a host that never refused a settlement. It is pointed
  at the settlement host with the `PAYOUT_SENTINEL_RUNNER` repository variable,
  and fails on purpose until that variable exists.
- The `PAYOUT_CLAIM_UNRESOLVED` remedy now says what it can actually do. The
  finding has two states — a claim store that could not be read, and open
  batches — and the old text only addressed the second: it now asks for the
  store to be restored first when no batch is listed, and no longer claims
  `--resolve-claim` makes an exported batch's rows payable again, which it does
  not (they stay `export_ready` and the settlement selector takes only
  `VERIFIED`). The daemon's own success line made the same promise and no longer
  does, and the `resolvePayoutClaim` docstring says what closing a claim does to
  its rows. The test that only grepped the flag names is replaced by one that
  runs the remedy's command against the offline claim store and asserts the
  resulting claim (`closed`, `not_sent`, note, no longer open in health) and row
  (`paid_out: false`, `settled: false`, batch retained).

## 2026-11-24
- An exported payout batch can now be confirmed paid. A CSV rail stops at
  `export_ready` — correct, because the file is an instruction to a human — but
  nothing moved a row past that state, so uploaded batches never became
  `paid_out` and the ledger held revenue paid forever as "exported". The
  operator who uploads the file now records it: `confirmExportedBatch(batchId)`
  in the daemon and `node auto_settlement_daemon.js --confirm-payout <batch_id>`
  mark the batch's rows `paid_out`/`settled` with the confirmer, time and note,
  and stamp the batch as paid in the claim store so a second confirmation is a
  no-op. It refuses an unknown batch, a claim still open (its money may be on
  its way), a batch closed as never sent (there is no payment to confirm), a
  batch another rail paid (only an export waits for a human), and any row it
  cannot prove belongs to this batch — and it checks every row before writing
  any, so a refused batch is left whole, not half marked. `getDaemonHealth()`
  now lists `payout_claims.awaiting_confirmation`, the exported batches still
  waiting.
- Two payout-rail bugs that could send an instruction nowhere are fixed. The
  Payoneer rail wrote `exports/…` without creating the directory, so on a fresh
  checkout it threw `ENOENT` after its payout claim was written, withholding the
  rows until an operator intervened; both rails now write through one helper
  that creates the directory. And `selectOptimalOwnerAccount` chose an account
  while each CSV wrote a hardcoded registry constant as the payee, so the rail
  and the destination could disagree, and an account without the identifier its
  rail needs could be selected and then never paid. Selection now proves the
  destination (`ownerAccountDestination`: enabled, a type a rail pays, and the
  identifier that rail needs), the generated payout item carries it, the CSVs
  pay the item's destination, and the primary Payoneer account id they write is
  in `ALLOWED_BENEFICIARIES`. An event with no payable owner account is left
  unsettled and reported instead of being routed.
- The settlement daemon's emergency stop survives a restart. The latch was
  in-memory only while startup runs a settlement cycle immediately, so a restart
  — including the one an operator performs because money is misbehaving —
  cleared the stop and the next cycle paid. `emergencyStop()` now writes
  `data/financial/settlement-emergency-stop.json` (override with
  `SETTLEMENT_EMERGENCY_STOP_FILE`), and startup, `--once` and manual triggers
  refuse while it exists, reading the file rather than trusting process memory.
  A latch that cannot be read counts as stopped, and a stop that cannot be
  persisted is reported as a critical finding instead of quietly protecting only
  this process. Clearing is explicit: `--clear-emergency-stop`.
- The settlement daemon claims a payout before it sends it. A crash between
  paying a batch and marking its rows left no record that money may have moved:
  the rows were still VERIFIED, so the next cycle selected them again and sent a
  second payout. `processRailBatch` now writes a claim
  (`data/financial/payout-claims.json`, override with `PAYOUT_CLAIM_STORE`)
  before the rail is called and closes it only once every row it paid is marked.
  Every cycle reconciles the open claims first: a claim whose rows are already
  accounted for is closed, a recorded payout finishes the marks it was
  interrupted before (recording money that moved cannot move it twice), and a
  claim with no recorded outcome is checked against the payout items PayPal's
  webhook left for its rows — success marks the rows settled, while a failure
  recorded against the claim's own batch frees them. Anything that cannot be
  checked is reported (`FINDING PAYOUT_CLAIM_UNRESOLVED`, critical), exposed in
  daemon health and in a `PAYOUT_CLAIM_UNRESOLVED` audit finding with the batch,
  rows, amount and age, and its rows are withheld from every later batch. An
  unreadable claim store refuses to pay at all. `--resolve-claim <batch_id>`
  closes a claim an owner has confirmed never arrived — the only state besides
  provider evidence in which its rows may be paid again.
- The amount PayPal verified is kept and compared on the money path.
  `recordVerifiedWebhook` stored only the psp/event/transmission ids, so a
  settlement block was built from the revenue row's own numbers and a row could
  claim any amount for a real capture id. A receipt now records the
  `resource.amount` and currency the provider stated; `findVerifiedWebhook`
  returns that receipt and `agreesWithVerifiedAmount` compares a proof against
  it, and the ingest-time bind, `authorizeRevenueSettlement` and the one-off
  backfill all refuse a row whose numbers disagree with it
  (`provider_amount_mismatch`). Receipts written before this carry no amount and
  are treated as unable to contradict a row, so legacy captures still bind.
- A capture whose amount the verified webhook contradicts is now an incident.
  The ingest-time bind and the one-off backfill refused such a row
  (`provider_amount_mismatch`) with no `FINDING` line and no settlement-block
  entry, so the row sat unsettleable and no audit saw it. Both now write
  `FINDING SETTLEMENT_EVIDENCE_AMOUNT_MISMATCH [critical]` and append an
  `evidence_amount_mismatch` line to the settlement block log, and the
  silent-failure audit raises `SETTLEMENT_EVIDENCE_AMOUNT_MISMATCH` (critical)
  for every row still open, with the difference between the recorded and the
  verified amount. It is reported apart from `SETTLEMENT_EVIDENCE_UNBOUND`
  because no block is missing: the row's own number is wrong, so the remedy is
  to reconcile the row, not to repair the chain volume. A later settlement of
  the row closes the finding.
- Evidence chain appends are serialised. `EvidenceIntegrityChain.addBlock` is
  read-modify-write: two captures recorded at the same moment both read the same
  last block, each appended its own and the second write removed the first, so
  the chain forked and a later settlement checked a branch that no longer held
  its block. An append now holds a lock file beside the chain
  (`<chain>.lock`, so it also excludes another process on the same volume),
  waits up to 10 s for it, and steals it only after 30 s, which is how a writer
  that died mid-append stops wedging the chain. The chain is written to a
  staging file and renamed, so a reader never sees a half written chain.
- The settlement daemon authorises each payout through
  `authorizeRevenueSettlement` instead of `MoneyMovedGate` alone. The gate's
  `assertEventBound` only proves that *a* block exists, so a block that
  disagreed with the row — an amount or capture the row never carried — was
  paid by the daemon while the applied webhook path refused it. The daemon now
  refuses `settlement_evidence_missing` and `settlement_evidence_mismatch` for
  the same reason the webhook path does, and records the refusal as a gate
  error in its health state.
- `scripts/backfill-settlement-evidence.mjs` now reports a truncated scan. The
  walk is newest first and bounded at 5000 rows, so a full ledger used to produce
  a report that looked complete while the oldest rows — the ones most likely to
  predate ingest-time binding — were never examined. The report and the printed
  summary say `truncated` and point at `--limit`.

## 2026-11-23
- `scripts/backfill-settlement-evidence.mjs` (`npm run evidence:backfill`) binds
  settlement-evidence blocks for revenue rows recorded before capture ingest
  wrote them, which the settlement gate now refuses as
  `settlement_evidence_missing`. It is a one-off, report-only unless `--apply` is
  passed, and it only ever writes evidence: no status change, no settlement, no
  overwrite. A row whose psp id no verified webhook named is refused, a row whose
  existing block disagrees is refused rather than replaced, and rows that are
  already `paid_out` or non-positive (reversals) are skipped. The canonical
  "evidence for this row" and "does the block agree" rules moved into
  `settlementEvidenceProof` / `settlementEvidenceAgrees` so ingest, the gate and
  the backfill cannot drift apart.

## 2026-11-23
- A capture whose settlement-evidence block could not be written is now an
  incident instead of stderr. `bindSettlementEvidence` appends an
  `evidence_unbound` line to the settlement block log
  (`data/resilience/settlement-blocks.ndjson`, override with
  `SETTLEMENT_BLOCK_LOG`), and the silent-failure audit raises
  `SETTLEMENT_EVIDENCE_UNBOUND` (critical) for every row still open, naming the
  revenue row, the capture id, the write error and its age. It is reported
  separately from `REVENUE_SETTLEMENT_BLOCKED` because no payout went out: the
  row is unsettleable rather than misaccounted. A later settlement of the same
  row appends a closing line, so a replayed capture clears the finding.

## 2026-11-23
- The settlement-evidence block is now written when a capture is recorded, not
  reconstructed when the money is about to move. Every capture ingest path funnels
  through `createBase44RevenueEvent(Idempotent)`, which binds an
  `EvidenceIntegrityChain` block naming the row's own provider transaction id,
  amount and currency from the proof it verified at creation. `authorizeRevenueSettlement`
  no longer creates the block it could not find: a row with no bound evidence is
  refused as `settlement_evidence_missing`, and bound evidence that disagrees
  with the row's current psp id, amount or currency is refused as
  `settlement_evidence_mismatch`, so a row can no longer authorise its own payout
  from whatever it says today. A capture whose block cannot be written is still
  recorded (the money did move) but reported as
  `FINDING SETTLEMENT_EVIDENCE_NOT_BOUND [high]` and left unsettleable. The chain
  path is also configurable with `EVIDENCE_CHAIN_PATH` and its directory is
  created on first write, so a deployment can put it on a durable volume and a
  test keeps it out of the repository.

## 2026-11-23
- Settlement daemon: the batching window was inverted. `MAX_SETTLEMENT_DELAY_HOURS`
  is a lower bound on age, but the filter kept events *younger* than it
  (`ageHours < 24`), so revenue that had waited past the window was never
  settled while fresh events were paid immediately. Aged events are now the
  ones picked up and a fresher one waits for a later cycle; an event with no
  parseable date is still never assumed due. Covered by a test against the
  offline store that settles a 25-hour-old event and leaves a new one alone.

## 2026-11-23
- `/health` now reports `money_readiness`: whether this deployment can quote,
  create, capture and deliver a paid order, field by field
  (`quote_key`, `order_create`, `capture`, `fulfillment`, `resend`) plus the
  `missing` variable names and a single `can_take_paid_order` verdict. The
  deployed probe reads it from the same response as the checkout gate, and the
  silent-failure audit raises a `MONEY_READINESS_UNCONFIGURED` critical finding
  when a deployment reports it cannot complete a paid order, so a store that
  accepts a checkout it can never finish is an incident instead of a clean
  audit. A deployment that does not report the block is treated as unreported,
  not as unready, so an older build is not accused of something it never
  claimed. The tick's `--deployed-checkout-gate` check fails the same way. It
  is a presence check: only a live order proves PayPal accepts the credentials,
  and no probe places one.

## 2026-11-23
- The paid-order path is now proven end to end on every pull request without
  secrets or live money. `test/checkout-end-to-end.test.mjs` drives the real
  serverless handler through quote, PayPal order create, capture, access email
  and the `/access` link against two loopback stubs (`scripts/lib/http-stub.mjs`)
  with fake credentials, and fails if anything fetches a host that is not the
  stub, so a regression that reaches the real PayPal or sends real mail fails
  the build instead of charging a card. Delivery is exercised by redirecting
  Resend with `RESEND_API_BASE_URL` (defaults to the public endpoint), the same
  way `PAYPAL_API_BASE_URL` already redirects PayPal.

## 2026-11-23
- Settlement daemon: the emergency stop now latches. It used to set a flag that
  nothing read, so the interval kept cycling and `--once`/manual runs still paid;
  a stopped process now refuses every later cycle, manual trigger and payout,
  and only a restart clears it. Reversal rows (`amount <= 0`) are refused before
  a batch is built instead of being paid as revenue. A CSV rail is an
  instruction to a human, not money: events exported to the bank-wire/Payoneer
  files are now `export_ready` with `settled: false` (previously `settled: true`
  for rows that may never be uploaded), they no longer count toward the
  settled total, and a provider settlement without a provider batch id leaves
  the events unsettled. The batch id is now a hash of the sorted event ids
  rather than `Date.now()`, so PayPal's 30-day `sender_batch_id` reuse rule
  refuses a retry instead of the daemon paying the same revenue twice. Marking
  an event also used a client method that does not exist
  (`asServiceRole.update`), so every mark failed silently; it now uses
  `entity.update`, the same call the rest of the codebase uses.

## 2026-11-23
- The paid-order path is now gated in CI. `doctor:money` knew that this
  deployment cannot quote, create an order, capture or deliver a paid order
  (no `PRICE_QUOTE_SECRET`, no PayPal order-create or capture credentials, no
  `FULFILLMENT_ACCESS_SECRET`/`RESEND_API_KEY`), but nothing called it before
  shipping, so the four failures were only ever visible to whoever ran it by
  hand. The new `money-readiness` job runs `npm run money:readiness`, which
  calls the doctor offline and separates a money path that is broken in the
  configuration it was given (catalog unreadable, checkout gate blocking, an
  attempt store that cannot be written, a dead access route — always a
  failure) from steps that only lack deployment credentials. Missing
  credentials fail the build, because a deploy in that state takes money it
  cannot deliver; on pull requests from forks, which never receive Actions
  secrets, they are reported as `NOT VERIFIED` warnings so an outside
  contributor is not blocked by a configuration only the owner can change. The
  gate is tested with the same stripped-environment harness as the preflight.

## 2026-11-20
- Fulfilment no longer depends on the app server being deployed. The paid-order
  email used to carry only `/access/<token>`, a route the live domain answers
  with 404, so a real buyer got a dead link; the email now carries the signed
  token, order, amount and entitlement in a self-contained `access-<order>.html`
  pass attached through Resend. The pass has no scripts, images or external
  references, so it opens offline and stays verifiable: support can check the
  HMAC against `FULFILLMENT_ACCESS_SECRET` with no server. The online copy is
  included only when `FULFILLMENT_ACCESS_LINK_ENABLED=true`, and the queue
  records the attachment's `filename`/`sha256` under `access_pass` so a
  delivery can be proven. `doctor:money` reports the access-link step as `ok`
  while delivery is the pass, and still fails on a 404 once the email carries
  the URL.
- A psp id now confirms money only if it names a webhook PayPal actually
  verified. `assertPSPWebhookExists` accepted any id longer than five
  characters, so a forged capture id passed as `psp_confirmation_missing`-free
  proof; it now checks a registry in which the webhook server and
  `handlePayPalWebhook` write a receipt after PayPal returns
  `verification_status: SUCCESS`, keyed by capture/transaction id, webhook event
  id and transmission id. Receipts are idempotent, a receipt without a provider
  transaction id is refused, and a corrupted registry reads as no confirmation.
  The registry is a file (`PSP_WEBHOOK_REGISTRY_FILE`, default
  `data/psp/verified-webhooks.ndjson`) or an append-only HTTP sink
  (`PSP_WEBHOOK_REGISTRY_URL`/`PSP_WEBHOOK_REGISTRY_TOKEN`) because a serverless
  instance cannot keep a file; `/health` reports it as `psp_webhook_registry`
  with `durable` and the reason, so a store that dies with the instance is not
  mistaken for an empty audit trail. `handlePayPalWebhook` also treated any
  answer from the verify call as success; only `SUCCESS` counts now, so a
  `FAILURE` response can neither record a receipt nor reach the proof.
- Revenue and earnings are now refused at creation, not demoted at the ledger
  write, when no payment-provider transaction id backs them
  (`REVENUE_NOT_PROVIDER_VERIFIED`). The guard sits in `buildRevenueData`,
  `buildEarningData`, `RevenueManager.ingestRawRevenue` and the autonomous
  engine's `ingestRevenue`, so a fake record never exists for a payout batch to
  pick up. `revenue/swarm-runner.mjs` no longer books a fixed $150 per trade:
  without a provider transaction it returns `REFUSED`/`NO_PROVIDER_TRANSACTION_ID`.
  `quick-crypto-stimulus`, `execute-live-settlement` and
  `simulate-external-payout` refuse to write a batch or receipt without
  `PROVIDER_TRANSACTION_ID`. `paypal_capture_id` counts as evidence, so real
  captures are unaffected. A shadowed `ingestRevenue` that wrote earnings with
  no proof at all was removed.
- Added `npm run doctor:money`, a preflight that walks the checkout in buyer
  order (catalog, signed quote, order creation, capture, attempt store,
  fulfilment, the emailed access link, the funnel log, the PayPal webhook) and
  names the exact env var behind each step that cannot work. The access-link
  step fetches `${APP_ORIGIN}/access/<invalid token>` and fails on 404, so a
  deploy that can take orders but cannot deliver is caught before traffic
  rather than discovered by a buyer holding a dead link. `--json` for machines,
  `--offline` to skip the network probe, exit 1 on any failure.
- Revenue ledger refuses self-verification. Money is recorded as `VERIFIED` only
  when a payment-provider transaction id (PayPal, Stripe, Payoneer/bank, on-chain
  hash) backs it; a local `LIVE_*` id, a settlement batch or a proof the system
  issued about itself (`autonomous_execution`, `PROOF_*`) now records the event
  as `UNVERIFIED` with the reason and the evidence it lacked, and leaves the
  event's `metadata.verification` for the audit trail. `ProofValidator` refuses
  the same self-issued proofs, `monitor-revenue-health` reports verified and
  unverified money separately, and `npm run audit:revenue-proofs` classifies the
  local ledger on disk so its totals cannot be inflated by the system's output.
- Instrumented the checkout funnel. `/buy` now records a `checkout_intent`
  when it renders a named course (`?product_id=`), and a settled capture records
  one `paid_order`, both through the existing intent tracker so
  `funnelSummary()` reports real counts instead of zeros caused by missing data.
  The two events share a checkout session cookie (`rwc_sid`), a reload or a
  replayed capture is not counted twice, and the reported `price_mad`/`price_eur`
  come from the catalog FX table rather than a guess; the charged amount is
  carried in `amount_cents`/`currency`. Recording is best effort: a write
  failure is logged and never fails a checkout. The log path is
  `CHECKOUT_INTENTS_FILE`, falling back to `$SALES_DATA_DIR/course-intents.ndjson`,
  or an append-only HTTP sink when `CHECKOUT_INTENTS_URL` is set — a serverless
  instance has no shared filesystem, so a file log would reset the funnel on
  every cold start. `/health` reports `checkout_intents` with `durable`, `target`
  and the reason it is not durable, and the sales-agent reports read the same
  store. Events keep the intent tracker schema, so `funnelSummary()` is unchanged.
- Reported post-capture reconciliation. The signed checkout attempt record now
  stores the facts of the quote it was created from (amount in cents, currency,
  catalog version and catalog digest) under the record's HMAC, and
  `POST /acp/v1/transactions/:id/capture` returns a `reconciliation` object that
  compares the captured amount and currency with them and with the current
  catalog revision. A capture that does not match the quote is reported as
  `mismatch` with machine reasons and a cent delta; a missing or unverifiable
  record, ambiguous quote metadata, a capture that has not settled or a missing
  capture amount is `unchecked`, never `ok`. Only `COMPLETED` captures count as
  captured, so pending or authorized money is not compared as if it settled. Older records that predate the extra signed field still verify, so
  an in-flight checkout stays replayable across the upgrade. The check is
  read-only: it changes no price, capture, order or catalog entry.

## 2026-11-19
- Signed stored checkout attempt records. When `CHECKOUT_ATTEMPT_SIGNING_SECRET`
  (or the configured price quote key) is set, every record in
  `CHECKOUT_ATTEMPT_STORE_DIR` carries an HMAC over its quote id, key, order and
  expiry. A record that does not verify — swapped order id, stripped signature
  or a signature from another key — is treated as absent, so a replay creates a
  fresh PayPal order instead of trusting it. The signing key is derived and never
  written to the store. The config check and `/health` now report whether that
  protection is real as `config.checkout_attempts.signed`, and a configured
  `CHECKOUT_ATTEMPT_STORE_DIR` with neither signing secret raises a
  `checkout_attempt_store_unsigned` warning instead of leaving an operator to
  assume the records are signed.
- Limited checkout order creation per client. `POST /acp/v1/transactions` now
  accepts 60 attempts per 10 minutes from one client address and answers
  `429 CHECKOUT_RATE_LIMITED` with `retryable: true`, `retry_after_ms` and a
  `Retry-After` header beyond that, before any quote check or PayPal call. The
  default is deliberately generous because the key is a network address and
  buyers behind one NAT share it; `CHECKOUT_RATE_LIMIT_MAX` and
  `CHECKOUT_RATE_LIMIT_WINDOW_MS` tune it and `0` disables it. Forwarding
  headers are read only when the request already arrived through a local proxy,
  so a direct caller cannot mint a fresh bucket per request. The counter is per
  process, so it bounds what one source can make one instance do.
- Swept stale `CHECKOUT_ATTEMPT_STORE_DIR` artifacts at startup: expired order
  records, abandoned claim locks, truncated temp files and unreadable records
  older than the stale window are removed, so a crashed creator cannot leave
  files behind forever. Live claims and fresh temp files are left alone.
- Kept checkout attempts keyed by the quote id rather than by the cart. A quote
  carries no buyer identity — product, amount, currency and redirect URLs are
  the same for every customer buying that course — so a cart key would replay
  one buyer's PayPal order and approval link to the next buyer. A second quote
  for the same cart is a separate attempt; a reload that keeps its quote still
  replays it, and `PayPal-Request-Id` still deduplicates retries of one attempt.

## 2026-11-18
- Checked that `CHECKOUT_ATTEMPT_STORE_DIR` is on shared storage. The config
  check, the startup log and `/health` now report
  `config.checkout_attempts.storage` (`shared`, `instance_local` or `unknown`)
  and `filesystem`, and a serverless runtime or a memory-backed filesystem makes
  `durable: false` with a `checkout_attempt_store_instance_local` warning, so a
  Vercel deployment can no longer report per-instance replay protection as
  durable. A network mount is the only positive proof of sharing.
- Probed `CHECKOUT_ATTEMPT_STORE_DIR` instead of trusting it. The directory is
  now created, written to and cleaned up by the config check, the startup log
  and `/health`; when that probe fails the server raises a
  `checkout_attempt_store_unwritable` warning, reports
  `config.checkout_attempts.durable: false` with the failing path and error, and
  still exits `0`, so a read-only or misconfigured volume can no longer look
  restart-safe until the first checkout fails.
- Warned operators when checkout replay protection silently degrades to per
  process memory. If `CHECKOUT_ATTEMPT_STORE_DIR` is unset the server now writes
  a `checkout_attempt_store_not_durable` warning to stderr at startup, lists it
  in `--check` output and `/health` (`config.warnings`,
  `config.checkout_attempts.durable`), so a restart can no longer quietly lose
  duplicate-order protection. The warning does not fail the config check.
- Made `/buy` retry the retryable `409 CHECKOUT_IN_PROGRESS` itself: it waits
  `retry_after_ms` and resends the identical request with the same signed quote
  instead of showing the buyer a generic failure.
- Returned a retryable `409 CHECKOUT_IN_PROGRESS` when another instance is still
  creating the order for a quote instead of letting the attempt registry's
  conflict surface as an unhandled `500`. The response carries `retryable`,
  `retry_after_ms`, `quote_id`, `request_id` and a `Retry-After` header, and the
  failed request still creates no order. `CHECKOUT_ATTEMPT_CLAIM_TIMEOUT_MS`
  tunes how long a request waits for the competing creator first.
- Made quote-to-order attempt idempotency durable and shared. With
  `CHECKOUT_ATTEMPT_STORE_DIR` set, a checkout attempt is claimed through an
  exclusive lock file and its order is published with an atomic rename, so a
  replay after a restart or on another instance returns the stored order instead
  of creating a second PayPal order. A crashed claim goes stale after 60 seconds
  and a failed creation releases the claim for retry. Without the directory the
  registry stays in process memory.
- Checked both quote currencies, top-level `currency` and `amount.currency`,
  against the catalog instead of letting a correct one hide a wrong one; each
  mismatch is reported with the field that is wrong.
- Pinned both buyer-facing price-audit reads (edge and cache-busted edge) to the
  DNS-verified CDN address through the HTTPS request, and reject every 3xx
  instead of following it. A rebinding DNS answer or a redirect to a private
  address now leaves the read unchecked and is never fetched. The CDN host is
  resolved once per audit and that snapshot also feeds the origin-distinctness
  check, so the two proofs cannot disagree.

## 2026-11-17
- Required the cache-busted edge read to prove it was a cache miss. The audit
  accepts explicit `MISS`/`BYPASS`/`DYNAMIC` cache status with no non-zero
  `Age`; a `HIT`/`STALE`/`REVALIDATED` status, a positive `Age`, or missing
  cache-miss evidence marks edge freshness unchecked instead of clean.
- Added a synthetic, read-only quote audit to `shopify:price-audit`. It requests
  a quote for every catalog product and checks the quoted amount, currency,
  catalog digest, expiry, product and bound return/cancel URLs. A wrong quoted
  amount is reported as price drift; an unavailable or contract-breaking quote
  path makes the audit unchecked, so quote regressions cannot leave it green.
- Added key IDs to signed price quotes. `PRICE_QUOTE_KEY_ID` names the current
  signing key, and `PRICE_QUOTE_PREVIOUS_KEY_ID`/`PRICE_QUOTE_PREVIOUS_SECRET`
  let quotes signed before a rotation continue to verify for their short TTL.
  Legacy quotes without a key ID are tried against both keys. The fulfillment
  access secret is no longer a quote-secret fallback outside
  `NODE_ENV=development`.
- Pinned the DNS-verified origin address through the HTTPS origin request, so a
  DNS change between verification and fetch cannot redirect the audit to another
  host. Origins or buyer-facing CDN hosts resolving to private IPv4/IPv6
  addresses (including loopback and IPv4-mapped forms) are reported as unchecked
  and are never fetched.
- Bound PayPal return and cancel URLs into signed price quotes. `/acp/v1/price-quote` accepts optional `return_url`/`cancel_url`, requires HTTPS and the exact `/buy/success` and `/buy/cancel` paths, and only allows configured checkout origins (`STOREFRONT_URL`, `CHECKOUT_PRICE_ORIGIN_URL`, or the PayPal URL origins). `/acp/v1/transactions` uses the signed URLs and rejects a replayed quote whose body redirects differ with `409 QUOTE_REDIRECT_MISMATCH` before PayPal is called. Quotes without redirect binding are rejected; `/buy` now includes its success and cancel URLs in the quote request.
- Made each price quote idempotent per checkout attempt. Replaying a quote now
  returns the PayPal order created by the first request instead of creating a
  second one, concurrent replays share one in-flight creation, and a deterministic
  `PayPal-Request-Id` deduplicates retries handled by another serverless instance.
  Failed creations release the attempt for retry, while `/buy` reuses its quote
  after a lost response and refreshes only after expiry or catalog rejection.
- Strengthened the price audit's origin proof with DNS. The configured origin
  must not resolve through the buyer-facing CDN host, share its CNAME target, or
  share its A/AAAA address. DNS failures, unresolvable hosts and shared
  infrastructure are reported as unchecked, and the unverified origin is never
  fetched.
- Hardened the price audit's direct-origin check. `CHECKOUT_PRICE_ORIGIN_URL`
  must now be a public HTTPS URL for `/data/store-prices.json` on a host distinct
  from the buyer-facing CDN; non-HTTPS or malformed URLs, credentials, queries,
  fragments, private hosts, CDN/`www` aliases and unexpected paths are rejected
  before fetching. The origin request is made without following redirects and
  rejects protection/SSO responses (401/403/407/511, auth headers/cookies, login
  pages), HTML, redirects and CDN cache hits. Any unverifiable origin keeps the
  audit `unavailable` (`SHOPIFY_PRICE_DRIFT_UNCHECKED`) instead of allowing a
  clean result from the edge alone.
- Added signed, short-lived checkout price quotes. `/acp/v1/price-quote` binds
  the product, amount, currency, catalog version and content-addressed catalog
  digest into a signed, expiring token; `/acp/v1/transactions` now requires that
  token and rejects a missing, expired, tampered or catalog-mismatched quote
  with `409 PRICE_CHANGED` before calling PayPal. `/buy` fetches a fresh quote
  immediately before ordering. The quote ID and catalog version are stored in
  the PayPal order's `custom_id`, and the catalog digest is stored in
  `invoice_id`; reconciliation reports catalog revision matches, mismatches and
  unchecked legacy orders. Reconciliation also reports missing, malformed and
  stale quote metadata without changing prices; genuine pre-quote orders can be
  allowlisted by id or by `PAYPAL_QUOTE_REQUIRED_AFTER`, and the silent-failure
  audit raises `PAYPAL_QUOTE_METADATA_DRIFT` for the rest. The endpoint fails closed when
  `PRICE_QUOTE_SECRET` is not configured; `FULFILLMENT_ACCESS_SECRET` is only a
  fallback in development.
- Added a read-only Shopify price-drift audit (`shopify:price-audit`) that
  compares the canonical catalog, the public checkout payload and live Shopify
  variant/presentment prices. It raises `SHOPIFY_PRICE_DRIFT` through the
  silent-failure protocol when they diverge and
  `SHOPIFY_PRICE_DRIFT_UNCHECKED` when a source cannot be read; it never writes
  to Shopify or changes a price. High-severity drift now requires a comparable
  amount to differ and is grouped by affected course instead of per variant or
  presentment row; missing FX, missing listings, currency gaps and unreadable
  sources are unchecked. The audit now reads the exact buyer-facing edge route
  without a cache buster, the same edge route with a cache-busting nonce, and a
  direct origin route configured by `CHECKOUT_PRICE_ORIGIN_URL`; the report
  includes the canonical `catalog_digest`, and it marks
  `edge.stale_vs_fresh`, `edge.differs_from_origin` and
  `origin.differs_from_fresh`, and fails closed when the origin is missing or
  unreadable. The post-tick silent-failure run enables it
  automatically when a Shopify store domain and Admin token are configured,
  including the scheduled GitHub Actions audit. Silent-failure state now keeps a
  stable fingerprint per drift with independent first-seen/escalation state,
  reports newly added drifts separately, and records resolved drifts only after
  a complete audit; an unavailable audit leaves prior drifts open.
- Added a purchase-time price invariant: the checkout posts the amount and
  currency it displayed, and `/acp/v1/transactions` rejects a stale value with
  `409 PRICE_CHANGED` before creating a PayPal order. It still charges only the
  canonical catalog price.
- PayPal reconciliation now compares every captured order amount with the
  canonical catalog and raises `PAYPAL_ORDER_PRICE_DRIFT` for a mismatch. It is
  read-only and never changes catalog, Shopify or PayPal prices.
- Added `checkout:browser-audit`: a Playwright probe that loads the exact `/buy`
  page on the buyer edge, a cache-busted edge and the direct origin, reads the
  displayed price, intercepts the checkout POST before PayPal, and verifies the
  POSTed amount and currency. A stale page or missing POSTed amount is drift;
  the probe never creates an order or moves money.

## 2026-11-16
- `shopify:publish` now fails closed before any write when a selected active
  product's price differs from the canonical catalog. `--dry-run` evaluates the
  same guard, lists each current → target price and exits non-zero when a real
  publish would be blocked; without Admin credentials it marks the check
  skipped instead of implying the guard passed.
- Added `shopify:reprice` for active prices: it takes the shared catalog
  mutation lock, snapshots every prior variant price, updates only active
  single-variant products, verifies the result and restores the whole snapshot
  on failure. `--rollback <run-id|latest>` restores a completed run, and
  refuses to overwrite a price changed outside that run. After rollback it
  re-reads every snapshotted variant and reports `rollback_price_mismatch` if
  any price did not return to its original value.
- The Shopify launch gate now resolves the primary market for country,
  currency and tax mode, requires a complete canary delivery address, and
  validates canary availability, shipping, tax and totals against that market.
  Added the `read_markets` scope and the canary address variables.
- Updated production dependencies within their existing ranges to clear six
  audit advisories, including critical `proxy-addr` IP spoofing and high
  `body-parser`, `path-to-regexp` and `ws` issues.

## 2026-11-14
- Added AES-256-GCM encryption at rest for financial JSON fields (IBANs, RIBs,
  bank/account numbers, recipient identities, emails, phones) and encrypted
  backup directories/manifests. Keys come only from
  `DATA_ENCRYPTION_KEY`/`DATA_ENCRYPTION_KEY_FILE`; rotation is supported with
  a previous-key ring.
- Payout and settlement ledgers now encrypt on write and decrypt on read. A
  missing/wrong key on encrypted history fails closed instead of making payout
  history look empty.
- Added dry-run-first migration, rollback and rotation commands in
  `scripts/encrypt-sensitive-data.mjs`, plus encrypted backup/restore tooling.
  Existing committed plaintext still requires an operator-run migration and
  rotation of exposed account details; see `docs/DATA_AT_REST.md`.

## 2026-11-13
- JARVIS chat is now local-first: set `JARVIS_LOCAL_BASE_URL` to use a Strata or
  other OpenAI-compatible endpoint. Cloud use is an explicit opt-in fallback, not
  a silent one, and search/image tools still use ZAI when available.
- Added per-request privacy masking for secrets, tokens, private keys, emails,
  IBANs, Luhn-valid cards, long bank account numbers and Moroccan phone numbers.
  Values get stable placeholders before leaving the server and are restored only
  in the reply; the map is never logged or persisted.
- JARVIS now follows evidence guardrails inspired by Bonsai: prompts distinguish
  observed/search/user-supplied/unknown data, generated documents are marked
  `DRAFT` with no authorization or payment-confirmation codes, and the chat no
  longer claims actions that no tool performed.
- `/api/jarvis/status` derives real runtime state from heartbeat, findings,
  contentieux, procurement and payout files instead of reporting hardcoded
  "online"; missing or stale evidence is `unknown`/`blocked`. The status bar
  consumes it.
- Fixed the standalone build root so `bun run build` and `bun run start` produce
  and serve `.next/standalone/server.js` (Docker also expects this path).
- Added a dry-run-first procurement bootstrap importer for existing orders and
  AMANA scan files (`npm run procurement:import`). It backdates creation and
  placement, matches evidence by PO/tracking, and leaves invalid or missing
  PODs on hold instead of fabricating delivery proof.
- Wired procurement contentieux into the tick audit: every written audit raises
  `PROCUREMENT_CONTENTIEUX` with case IDs, amount at stake, oldest aging and hold
  codes, and persists `data/resilience/contentieux.json` for JARVIS.
- JARVIS now serves the contentieux report at `/api/jarvis/contentieux` and shows
  case IDs, amounts, aging, severity and holds above the swarm agents.
- Added a persistent payout ledger: every CSV export reserves both `earning_id`
  and `item_id`, checks the ledger plus all historical payout batches, and
  refuses a duplicate export. Payouts move through submitted/credited/failed/
  returned, with `--mark-credited` for manual settlement.
- Added Attijari/Payoneer statement import (`npm run import:payout-statement`)
  with reference-first matching, amount/date fallback only when unique,
  idempotent fingerprints, and fee, net amount, FX rate and FX difference
  recorded per settlement.
- Added procurement contentieux case files (`npm run contentieux`): late or held
  POs become `CTX-<po_ref>` cases with amount at stake, hold meanings, an
  evidence checklist and a next action. The report is read-only and never
  fabricates a POD, receipt or invoice.
- Attijari bank-wire export no longer hardcodes Windows paths or the owner's
  account: batch/account come from flags or environment, the account is masked,
  and amounts, currency and references are validated. `--dry-run` validates
  without writing. `docs/ATTIJARI_CONTENTIEUX.md` records that bulk CSV upload
  needs Attijari Entreprise, so a personal account must use unit transfers.
- Storefront capability probe now runs against `https://www.realworldcerts.com` by default
  (`STOREFRONT_URL` / `--storefront-url` override) and raises
  `STOREFRONT_NOT_TRANSACTIONAL` only when an origin 200 proves a static build
  with no application runtime or API route.
- Probe recognises `/api/healthz`, `/health` and the webhook route, so a deployed
  plain-HTML app is no longer misreported as static; transient 5xx on health
  stays a warning.
- Transport failures (DNS, timeout, 502/503/504 after bounded retries) downgraded to
  `STOREFRONT_UNREACHABLE` warnings; unexpected origin status is
  `STOREFRONT_HTTP_ERROR`; a `warning` severity rank was added.
- Local supervisor (`scripts/auto-restart-loop.js`) runs the silent-failure audit
  after every tick, matching the CI sentinel; `SWARM_TICK_AUDIT=false` disables it.
- PayPal reconciliation dry run runs from the tick audit and raises
  `PAYPAL_UNFULFILLED_ORDERS` for captured-but-unfulfilled orders;
  `PAYPAL_RECONCILIATION_UNAVAILABLE` covers missing credentials.
- PayPal API calls cache access tokens with early refresh, force one refresh and
  replay on 401, and include the error `name` and `debug_id` in thrown errors.
- Webhook server can run as a Vercel function: handler export, no port binding
  under `VERCEL`, `api/index.mjs` entry point and path-scoped rewrites that keep
  the static storefront intact.
- Webhook raw-body reader prefers streamed bytes, falls back only to exact
  buffered bytes, and fails closed on a pre-parsed body, preserving signature
  verification input.
- Added `docs/PAYPAL_PERMANENT_SOLUTIONS.md`, `docs/VERCEL_NODE_DEPLOY.md`, and
  tests for the storefront probe, tick audit, deployment wrapper and PayPal API
  controls (`npm run test:deploy`, `npm run test:reconcile`).

## 2026-01-05
- Added on-chain verification support in ProofValidator via ChainVerifier (USDT on BSC).
- Integrated 72h Settlement SLA auto-fail pre-check in OwnerSettlementEnforcer.
- Enhanced owner settlement enforcement to queue on Bunker Mode or missing credentials and approve only after proof validation.
- Added Payoneer primary bank destinations:
  - UK: Barclays (Sort code 231486, Account 15924956)
  - Japan: MUFG (Bank code 0005, Branch 869, Account 4671926)
  - EU: Banking Circle (IBAN LU774080000041265646, BIC BCIRLULL)
- Updated owner allowlist to include Payoneer bank references.
- Tests added for SLA enforcement and owner settlement verification paths.
- Added consolidated Control Panel script to chain validation, billing, audit, reconcile, auto/run, emergency payout, and repair actions with console-format status prints.
- Enforced global owner lock guard in orchestrator; added hard-binding toggles and directive validation.
- Live configuration helpers:
  - .env.example with secure keys (no secrets committed)
  - set-live-modes script to toggle SWARM_LIVE and payout modes
  - PayPal payout+sync script to produce provider proof and mark paid_out when credentials are present
- Updated Owner Revenue Directive mapping sequence:
  - Redirected PayPal and Stripe settlements to Bank (Attijari) due to country restrictions.
  - Added comprehensive crypto (Trust Wallet, Bybit ERC20/TON) and secondary Payoneer accounts to owner policy.
  - Consolidated OWNER_ALLOWLIST with all active destinations.
- Implemented PSP webhook handler skeletons and unified proof validators:
  - PayPal signature verification and event mapping
  - Stripe endpoint signature validation
  - Payoneer HMAC verification
  - Bank Wire reference normalization
- Added append-only HMAC-signed audit logger with chain verification and integrated it into SystemAuditLogger.
- Exposed External Payment Gateway Integration for agents:
  - Programmatic API: requestAutoSettlement, requestPayPalPayout, updatePayoutStatus, getGatewayBalance
  - Internal HTTP service with secured endpoints for agent access
- Wet-run deployment validated locally; audit entries are written via append-only logger; endpoints started under AGENT_API_PORT.
