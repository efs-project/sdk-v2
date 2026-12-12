# BRANCH STATE: remove before landing

Branch feat/2026-12-12-decided-setting (a setting decided by a poll). Quota hold 2026-12-12: stopped at a clean commit.

## Merged in

- main b41c27a (Frontier pin guard #63, send check #62): MERGED (626aa00). Clean; typecheck, lint baseline,
  unit 6682 passed, the 14 property/setting/label/decided integration files 205 passed after it.
- poll2 058e90d (efs-poll/2, builder 2): MERGED (0a356f8). Typecheck clean and api index current after it.
  No tests run after this merge (quota hold).

## DONE

- cbac3fc core: decidedByKey (D(K) = bytes lane of `efs:decided_by:1:` + K's role id hex), THEME_KEY /
  FRONTPAGE_KEY / THUMBNAIL_KEY, effectiveProperty, nameToShow, mostVotes / MOST_VOTES_RULE, PollReader types,
  planReleaseDecidedBy; planProperty / planSetting / planLabel release the author's bound D(K) in the same save;
  reason code POLL_DOES_NOT_DECIDE_THIS; vectors `decidedBy` in test/vectors/property-keys.json; test/decided.test.ts.
- e3efdc3 integration: createPollReader({ counts }), planDecidedBy (publishTexts default true); api-0.1, LIMITATIONS,
  export index.
- 3d2b8db test/integration/decided.test.ts: 14 tests (K and D per author, masks, masked D, author order, everyone
  ignored, pointers to a file / a non-poll / an efs-poll/1 question, no reader, settings keys MISUSE, release on
  literal, release-only save, planSetting release, planReleaseDecidedBy).
- planProperty is async (was sync).
- Mutants killed (unit): key spelling x2, author order, D before mask on K, subject unchecked, key unchecked, scope
  ignored above, masked D falls through, tie to latest; (integration) literal does not release D.
- Fail-first: NONE for the work above (code was written before tests); it rests on the mutants.

## NEXT, in order

1. Replace the local /2 doubles (decide.ts `Decidable`, decided.ts `DecisionEffect`) with poll2's PollFile2,
   effectMatches(poll, { realm, subject, key, below? }), POLL_FORMAT_2; read a /2 winner's value from
   poll.choices[index].value (pollResult gives index and label only).
2. Rulings below not yet applied: allow revision/record subjects; guard the D(K) head (STALE test); review names
   the release; reason text for a missing reader; everyone reason beside the line (check wording).
3. Merge conditions (a) and (b) below.
4. /2 integration tests TEST-FIRST, each shown failing before the code: a poll that decides; another subject or
   key refused; an edited poll (new revision) not moving the pointer; plain-first beats pointer and the reverse;
   no votes -> choice 0; tie -> earliest; theme inherited through a "here-and-below" parent poll, a "here" parent
   poll refused below; efs/view pointer refused; text records published by default, TEXT_NOT_PUBLISHED with
   publishTexts:false; two chains with the count chain down -> unknown; a JSON-vs-commit file -> unknown/INVALID
   at stage "poll" (replaces the planned it.todo); a poll deciding a property on a revision.
5. Mutant: count chain down -> unknown.
6. Merge main again if #65 (capabilities, statements.ts guards) has landed.
7. Gates (lint, typecheck, unit, checks, api-index, inputs, generate:check, build/pack/lint:package/test:package,
   fixture consumers), then the whole integration suite ONCE via .heavy-slot/slot.sh; re-record moved transcripts.
8. Report (head, commits, signatures, fail-first vs mutants, gates, transcripts, pack note, contract-capable).

## RULINGS this rests on

- Any subject a property may have, revisions and records included; POLL_DOES_NOT_DECIDE_THIS only for "the poll
  names another item or key".
- planProperty async, with the D(K) head in the plan's GUARDED read set (relied on, not written): a pointer bound
  between plan and send makes the save STALE. Test it, failing first; same for planSetting and planLabel.
- The review NAMES the release ("stops following the poll <ref>", plus the poll's RevisionRef).
- everyone skipped for K and D. Reason beside the line: a pointer hands the value to a poll, and from an unlisted
  author that is a stranger choosing what decides; plain K follows propertyOf and loadView, which skip everyone.
- No poll reader injected -> unknown with the reason "no poll reader was given (createPollReader)". Test it.
- Pack note opens: BREAKING: planProperty is async (migration: `await planProperty(...)`; a MISUSE becomes a
  rejected promise). Then split tests into true fail-first (/2, two-chain, rulings) vs mutant-backed (first part).
- THEME_KEY "theme" is the only inheritable key; the four settings keys (efs/view, efs/lenslist, efs/community,
  efs/osmaintainer) are refused by the read and planDecidedBy. loadView unchanged.
- Zero votes = most-votes/1, choice 0 ("no-votes"); a tie goes to the earliest choice.
- planDecidedBy publishes missing text/1 choice records in the same plan by default.
- A pointer is never honoured from everyone; the /2 id is /1's construction (keccak of the file bytes).

## MERGE CONDITIONS (Codex, planning 9ed2be0)

- (a) createPollReader drops the gate verdict and reads the tally separately. Before a winner applies as a
  verified-human decision, the gate must be positively verified AT THE TALLY'S BLOCK; a failed or unread gate with
  a readable count reads unknown (or as a Test poll), never verified.
- (b) A /2 poll whose subject is an address home is refused today (20 bytes vs 32). Normalize to homeId before
  comparing, and add the vector.
