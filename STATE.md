# BRANCH STATE: remove before landing

feat/2026-12-12-poll2: the efs-poll/2 file profile. Paused 2026-12-12 under James's quota hold.

**Done (058e90d)**
- Exports in poll.ts: PollFile2, PollValue, PollEffect (realm, subject, key, valueKind, scope, rule, round), POLL_FORMAT_2, POLL2_PREFIX, POLL2_COMMIT_OFFSET 33, POLL2_HEAD_LENGTH 99, POLL_TEXT_TYPE.
- Functions: pollWords, pollCommit, valueWords, newPollRound, effectMatches(…, below?).
- parsePoll, checkPollFile and encodePoll take /1 or /2. A /2 file whose bytes aren't the canonical encoding, or whose head disagrees with its fields, is refused; openPoll answers INVALID.
- Vectors in test/vectors/poll-effect.json (blob f4ece76e): 4 positive, 12 negative, plus the tally cases. Sent to the contracts dev.
- 7 mutants killed; every gate green; biomapper integration 30/30.

**Next**
- Nothing on this branch by itself. Builder 1 merges it into feat/2026-12-12-decided-setting, and it lands through that branch.
- Merge condition (Codex, planning 9ed2be0): a /2 poll whose subject is an address home is refused today (20 bytes against 32). Normalize to homeId before comparing, and add that vector. The fix may land on either branch; check effectMatches.

**Rulings it rests on**
- The poll id keeps /1's form: keccak of the file's bytes, with author = the first publisher of the revision record (never the HEAD author).
- c = keccak(abi.encode(keccak("efs/poll/2"), realm, PURPOSES.property, subject, key, uint8 valueKind, uint8 scope, keccak("efs/rule/most-votes/1"), round, keccak(encodePacked(values)), uint256 countChainId, counter, gate, countScope)).
- c sits in the 99-byte head. A file has 2–256 choices.
- Zero votes = most-votes/1, the earliest choice (PM ruling (a)).
- A contract refuses to read a tally unless it's on the same chain and the counter isn't 0. It takes the author from the ledger (recordHeader.firstAdmission → admission.publication → evidence.principalId).
- The contracts dev's Solidity check over these vectors is on the PM's hold.
