# Changelog

## 0.1.28 - 2026-12-04

- Updated a stale report instead of rewriting the whole day when `reportPipeline` is `facts`. Regenerating a date asked the model to rewrite every task while keeping hundreds of prior lines verbatim; a local model (Qwen) dropped or reworded lines, cut long outputs short with a normal finish, or copied catalog URLs into prose, so dates such as 2026-08-01, 08-10, 08-12, 08-13, 08-27, and 09-03 kept failing with `report must preserve prior report content` or a reduce `map summary omits evidence ID`. Now only the events the report's basis does not cover go through the facts pipeline; each resulting task is merged into the stored report by a short decision (continue a task or append one, and optionally rewrite a prior pending line of that task that the new evidence resolved, keeping its identifiers), new lines are spliced under the matching sections, and only the summary is rewritten. If the update fails, the job falls back to full regeneration.
- Replaced the exact prior-line check with a change budget. Of the prior body lines (summary section, headings, empty-section placeholders, and link-only lines excluded; quotes and whitespace normalized), at most 5% may disappear and at most 15% (at least one line) may be missing or reworded, and no prior URL, commit hash, issue number, or version may be lost. Duplicate link lines in older reports no longer make the contract impossible to meet.
- Told the model, when regenerating, to keep task titles and order, add new evidence under the related section or as a new task after the last, change only lines new evidence contradicts, and rewrite a resolved pending line as "…했으나 (resolved state)가 됨" instead of deleting it.
- Rewrote catalog URLs the model copies into new prose or link lines into the reference form instead of rejecting the report; an invented URL is still rejected.
- Read `null` list fields in a map summary as empty lists, and retried an API request without `response_format` when the server rejects structured output, so the schema constraint from 0.1.27 does not depend on one server's support.

## 0.1.27 - 2026-12-03

- Constrained chunk map and intermediate reduce requests with a JSON schema when reports use an API backend. A local model (Qwen) regenerating older reports kept failing with `map summary decisions must be a string array` (an empty field written as `null`), `invalid JSON` (output cut mid-string), `unknown evidence ID`, `unsupported reference`, or `contract mismatch`. Each request now sends `response_format` with the chunk ID and schema version pinned, evidence IDs and reference URLs limited to the chunk's own, and every list field typed as a string array, so a server that enforces structured output cannot emit those shapes. Agent backends and the final Markdown call are unchanged, and the existing validation still runs.
- Rejected a streamed API response that ends without a finish reason or `[DONE]`, or stops at the token limit, instead of returning the truncated text.

## 0.1.26 - 2026-12-02

- Fixed a 0.1.25 regression: reusing a valid stored report whose reference section still has bare `- URL` lines failed with `report must preserve prior report content`, because the stored report was checked against its normalized form. A reused report is now checked against itself, and only newly generated text is held to the normalized prior content. Jobs that failed this way (for example a date whose report had already been pushed) pass on the next retry.

## 0.1.25 - 2026-12-02

- Stopped regenerating an older report from failing the prior-content check over its reference lines. Reports written before the reference-ID contract keep bare `- URL` lines, while the prompt told the model to write references only as catalog IDs and also to preserve every prior line verbatim; the model followed the ID rule, every bare line went missing, and the retry could still drop one. Before generating and before validating, the prior report is now normalized: a bare URL line that is in the reference catalog becomes the rendered `- [title](url)` line, and a bare URL line the URL policy rejects (placeholder or single-label hosts such as `http://llama:8080/v1`) or the catalog no longer contains is dropped, so it is neither shown to the model nor required in the result. The regenerated report therefore loses those policy-rejected lines. Body lines the model rewrites are still caught by the existing retry.

## 0.1.24 - 2026-12-02

- Judged a report stale by what a turn produced, not by which user message heads it. A new event, or an event whose assistant response or status changed, makes a report stale; a prompt that a parser fix re-picked, a removed event, or key order does not. Basis sidecars written by 0.1.23 (version 1 hashed the prompt too) are ignored and rebuilt from the raw committed with the report.
- Read raw files over one MiB when comparing a report with its committed raw. `git show` output was cut at the default 1 MiB buffer, so every event of a large day looked new and the report was queued for regeneration.

## 0.1.23 - 2026-12-02

- Regenerated a report whose raw gained evidence after it was written. A valid report was reused whenever its references still validated, so events another device published later (or this device had spooled) never reached the report. Each report now records the events it was built from (`state/report-basis/<date>.json`; reports written earlier fall back to the raw committed with them), and a job reuses the report only while that basis still covers the raw. A new event, or an event whose conversation text changed, makes the report stale; removed events and formatting-only rewrites do not.
- Claimed a report date on the remote before generating it. A device pushes a create-only `refs/locks/report/<date>` ref (a blob naming the device), so two devices no longer spend hours generating the same date; the loser defers its job, and a claim older than six hours is taken over by compare-and-swap. A repo without an upstream skips the claim.
- Stopped the report repo from getting stuck mid-rebase. `git pull --rebase` conflicts abort the rebase, back up unpushed commits on `onmhj/recovery-<time>`, and realign with upstream; a rejected push is retried on top of upstream, and a commit that loses a conflict raises a superseded error so the job re-evaluates. A rebase or merge left by an earlier crash is aborted before the clean-index check.
- Added a macOS notification and a `report_job_stuck` log entry once a job has failed five times, and `reportRepo` and `reportJobsStuck` lines to `onmhj status`.

## 0.1.22 - 2026-12-01

- Ran the Windows `catchup` scheduled task through `conhost.exe --headless` so the hourly run no longer opens a console window. Run `onmhj schedule install` again after updating to re-register the task.

## 0.1.21 - 2026-11-29

- Dropped placeholder hosts from collected references: empty labels such as `http://.../`, single-label service names, RFC 2606 example domains (`example.com`, `*.example.com`, `.example`), and `your-domain`-style labels. IP addresses and public domains are unchanged.
- Stopped scheduling a rewrite for an existing report that only fails newer validation rules; such a date is queued again only when its report is missing or this device has spooled events that change the stored raw.

## 0.1.20 - 2026-11-28

- Recovered human prompts stored only in Codex `item_completed.UserMessage` records, including image-only requests, while keeping canonical user messages authoritative.
- Bumped the session parser to version 13 so upgrading replays older cursors and clears successfully recovered quarantine entries, including compressed rollouts.

## 0.1.19 - 2026-11-25

- Ran `/ejmhj` through `bin/onmhj-node` like `/onmhj`, so it no longer fails when `node` is not on `PATH`.
- Split `bin/onmhj.js` into responsibility modules under `bin/cli/`; the entry path, exports, outputs, and behavior are unchanged.
- Rewrote the README around what the plugin does and moved implementation details to `docs/internals.md` (Korean: `docs/internals.ko.md`); the Korean README now uses a polite formal style.

## 0.1.18 - 2026-11-25

- Escaped `~` as `\~` in every validated report (outside code and URLs) so range marks such as `1~2` no longer render as GitHub strikethrough; the prior-report preservation check compares escaped lines.

## 0.1.17 - 2026-11-24

- Added `--report-pipeline=facts`, an opt-in fact-first pipeline for smaller local models (default stays `summary`): per-chunk fact extraction with kind, epistemic status, importance, and exact values, chained per session; goal planning with five voted turn assignments; model-decided reassignment of off-topic facts; one-call review that also drops superseded facts; cited task writing sized to the work actually done; kind-based section placement; line-level verification; and one grounded summary sentence per task. On the test days it reached Claude-level scores on a local Qwen model; with Claude it costs 2.5-3.7x the tokens without a quality gain, so keep `summary` for Claude and Codex.
- Added `--report-api-light-effort` to run short judgments (review, verification, polishing, summary sentences) at a lighter reasoning effort; extraction, grouping, reassignment, and writing keep `--report-api-effort`. On Basalt, `none` disables thinking for those steps.
- Cached fact extraction per chunk and added `--report-prefetch` to extract today's facts on every `catchup`.
- Logged per-stage call counts and timing in `report_facts`, and `report_revise_ignored` when `--report-revise` is set with the fact pipeline.
- Added `--report-api-key-file` so API mode can read its key from a file when the environment variable is absent, as in scheduled `catchup` runs.
- Added `--report-api-effort` to send `reasoning_effort` with API report requests.
- Streamed API report responses so long reasoning no longer hits proxy idle timeouts such as Cloudflare 524.
- Added `--report-segment-agent`: a model plans topic boundaries for sessions larger than one chunk from a compact turn index; code validates the plan, splits oversized segments by bytes, caches it per session, and falls back to byte packing.
- Added `--report-revise` for the summary pipeline: each validated task is rewritten from its source turns (including later turns of the same sessions) with checks for values missing from the evidence, untranslated English phrases, glued hashes, and foreign scripts; a broken revision keeps the validated draft.
- Split the fact pipeline into stage modules under `bin/report-facts/` with shared helpers in `bin/report-util.js`.

## 0.1.16 - 2026-11-17

- Captured DeepSeek Harness (DSH) sessions from `$DSH_HOME/sessions` as `dsh` turns, skipping subagent sessions and parent history copied into forked sessions, and extending the last human turn with answers from prompt-less continuation turns.
- Decoded multi-frame zstd transcripts frame by frame, because Node's zstd stream stops after the first frame, and left a frame that is still being appended for the next scan.
- Added `onmhj catchup` to scan transcripts and run due report jobs without a lifecycle hook, and `onmhj schedule install|uninstall|status` to run it hourly through launchd, a systemd user timer, or Windows Task Scheduler.

## 0.1.15 - 2026-10-19

- Dropped stale cursors of vanished transcripts. Cursors at the current parser version and quarantined ones are kept, because publish scopes and moved-quarantine recovery still read them.
- Read human prompts from legacy Codex rollouts (CLI before 0.142.3) that store them only as metadata-less user messages.
- Discovered compressed `.jsonl.zst` and `archived_sessions` Codex rollouts, followed known rollouts when Codex moves them, and skipped unchanged compressed files.
- Kept completed turns when a truncated copy of the same turn arrives as pending.
- Asked intermediate reductions for 60% of each size limit and accepted outputs that overshoot the limit but still shrink their input, because the model tracks byte budgets only loosely.
- Checked intermediate output size after evidence and reference validation so other violations are still retried.
- Gave each intermediate reduction group an equal share of the target so reduction converges even when the model compresses only to the requested budget.
- Failed fast when evidence IDs alone exceed the reduction target and bounded reduction rounds.
- Recorded Codex cross-thread delegation turns with the delegated input as the prompt.
- Linked prompt-less Codex retries after an errored turn to the original human turn.
- Replayed quarantined Codex transcripts from their `.jsonl.zst` or `archived_sessions` successor once per file change.
- Reported remaining quarantine entries as `sessions` failures.
- Limited Codex parser replay replacement to the turns a transcript emits again, so spawned threads that share a session id no longer erase turns recorded from other threads.
- Bounded final report reduction with validated intermediate summaries when map output exceeds the final-input limit.
- Preserved every evidence ID through intermediate reduction and rejected oversized intermediate output.
- Prevented live long-running workers from being replaced solely because their lock timestamp is older than six hours.
- Pinned agent reports to Claude `sonnet` or Codex `gpt-5.6-terra` with medium effort by default, added model and timeout overrides, and increased the per-call timeout to 15 minutes.
- Preserved explicit timeout errors instead of replacing them with generic native-agent output.
- Reduced intermediate agent input to 64 KiB and accepted a single outer JSON fence for reliable schema validation.
- Added one validation-guided retry for intermittent malformed map-summary output.
- Re-compressed oversized atomic summaries instead of failing before a reduction attempt.
- Enforced a shrinking byte limit on each intermediate summary and fed violations back into retries.

## 0.1.14 - 2026-07-15

- Added deterministic Codex, Claude, and OpenAI-compatible session-turn normalization with final assistant evidence.
- Added incremental transcript cursors, metadata-only quarantine, retry, and affected-date confirmation blocking.
- Skipped known Codex internal/context-only, compaction-only, and empty no-op turns, and replayed stale file cursors after parser upgrades.
- Prevented final-report regeneration from removing prior report content.
- Hid Windows worker, report-agent, and git subprocess windows during background report generation.
- Added an `autoReport` gate and one-commit raw-only multi-date session publishing.
- Removed deterministic daily artifacts so raw JSONL is the only report evidence source.
- Added session-preserving 20 KiB map generation with bounded concurrency, resumable part caching, and one final reducer call.
- Retried transient invalid map output once without discarding valid parts.
- Rejected map references not present in the corresponding raw evidence chunk.
- Required map summaries to cover every supplied evidence record and hardened malformed raw handling.
- Redacted credential-like values from report backend failure details.
- Restricted resumable report-part files to the current user.
- Kept report repositories unchanged when generation or validation fails before publication.
- Added an explicit Codex or Claude report-agent override while preserving runtime-native selection by default.

## 0.1.13 - 2026-07-12

- Added final report generation through the active local Claude Code login.
- Added Claude-native lifecycle hooks and runtime-native agent selection while preserving Codex and shared API behavior.
- Refreshed plugin packages and parity documentation, including namespaced Claude commands and ordered retries.

## 0.1.12 - 2026-07-12

- Added automatic final reports at `reports/YYYY-MM-DD.md` through local Codex auth or an OpenAI-compatible API.
- Separated deterministic `daily` evidence from validated final `reports` output.
- Confirmed dates only after report generation and git publication succeed.
- Requeued missing or invalid reports, including storage-only dates without a local event spool.
- Made `ejmhj` run the same full report pipeline as background jobs.
- Simplified the Korean final report title to `# YYYY-MM-DD 뭐 했지`.

## 0.1.11 - 2026-07-09

- Fixed Codex lifecycle hooks on Windows by adding PowerShell `commandWindows` entries for `SessionStart` and `UserPromptSubmit`.
- Documented the `0.1.10` Windows install failure mode: POSIX-only hook commands caused PowerShell parse errors and `hook exited with code 1`.
- Added a Node test that verifies Codex hook commands define and run their Windows command variants.

## 0.1.10 - 2026-07-09

- Initial local plugin build for AI-session worklog capture, local event spooling, and git-backed daily reporting.
