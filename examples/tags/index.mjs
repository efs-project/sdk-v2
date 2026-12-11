// SPDX-License-Identifier: MIT
// EFS SDK v0.1, homes, tags and names: put a file in your home (your address), tag it into a topic, name the topic,
// and read it all back the way a person sees it, on a local fixture chain (`anvil` on PATH). Every step is asserted,
// so CI fails if this stops being true.
import assert from "node:assert/strict";
import { startFixtureChain } from "@efs/fixture";
import { checkStableWord, createEfs, FOLD_RULE, foldWord, loadWordFold } from "@efs/sdk";
import { createWriter, memoryJournal } from "@efs/sdk/actions";
import { listFolder, openHome, planCreateFile } from "@efs/sdk/files";
import {
  fileNames,
  lensTagsOf,
  planLabel,
  planTag,
  topicItems,
  topicName,
  wordPage,
} from "@efs/sdk/tags";

const say = (step, text) => console.log(`${step.padEnd(8)} ${text}`);
const text = (s) => new TextEncoder().encode(s);

const chain = await startFixtureChain({ ttlSeconds: 600 });
try {
  /** Stands in for the person's wallet (EIP-1193): the fixture chain signs for its unlocked account. */
  const wallet = chain.wallet();
  const me = wallet.account;
  const efs = createEfs({ rpcs: [chain.rpcUrl], deployment: chain.deployment });
  const writer = await createWriter(efs, {
    authorizer: { kind: "eip1193", profile: "direct", provider: wallet, account: me },
    journal: memoryJournal(),
  });
  const save = async (plan) => {
    assert.equal(
      plan.status,
      "PLANNED",
      JSON.stringify(plan.refused ?? plan.reason ?? plan.code ?? plan.status),
    );
    const done = await writer.runSequence(plan.parts);
    assert.equal(done.state, "COMPLETE");
    return { review: plan.review, effect: done.effect };
  };

  // 1. Your home: your address as a folder parent. Anyone may attach entries to anyone's address; it opens under the
  //    reader, then the address's own identity (its owner, true only as of this read: never cache it).
  const home = await openHome(efs, me, { reader: me });
  assert.equal(home.status, "PRESENT");
  const lens = home.lens;
  const made = await save(
    await planCreateFile(efs, writer, {
      folder: home.home,
      name: "hello.txt",
      content: text("hi\n"),
      lens,
    }),
  );
  const file = made.review.file;
  const listed = await listFolder(efs, home.home, { lens });
  assert.equal(listed.status, "PRESENT");
  assert.deepEqual(
    listed.rows.map((r) => [r.name, r.author]),
    [["hello.txt", writer.principal]],
  );
  say("home", `hello.txt in ${me.slice(0, 8)}…'s home`);

  // 2. Tag it into a topic. What people type is folded first (foldWord, the word fold efs/fold/1: NFKC_Casefold and
  //    the white-space step, at the chain's Unicode 18.0.0): it is trimmed, its spaces become underscores, and its
  //    letters fold to lower case, so "Notes" saves as "notes" and "Straße" as "strasse". Every planner folds what was
  //    typed and says so: the review's place holds the words stored and, when one differs, what was typed
  //    (`place.typed`). The save also keeps the typed form as the word's `und` label, on the word's own page (its
  //    review's `typedLabels`), so names show "École" where the chain stores école. An all-ASCII word folds at once;
  //    for any other word the fold needs its data, its own chunk: await loadWordFold() once before calling foldWord
  //    yourself, say for an as-you-type line (planTag and the reads load it on their own).
  assert.equal(FOLD_RULE, "efs/fold/1");
  assert.equal(foldWord("Notes").word, "notes");
  await loadWordFold();
  assert.equal(foldWord("Straße").word, "strasse");
  const typed = "École";
  const folded = foldWord(typed);
  assert.deepEqual(folded, { ok: true, word: "école" });
  say("fold", `"${typed}" saved as ${folded.word}`);
  //    A word is stable when it is its own fold: "école" is, "École" (as typed) is not. Apps can show the folded word
  //    as the person types (foldWord), and write it.
  assert.equal(checkStableWord("école").ok, true);
  assert.equal(checkStableWord(typed).ok, false);
  const school = await save(await planTag(efs, writer, { topic: [typed], targets: [file] }));
  assert.deepEqual(
    school.review.newTopics.map((t) => t.words),
    [["école"]],
  );
  assert.deepEqual([school.review.place.words, school.review.place.typed], [["école"], ["École"]]);
  assert.deepEqual(
    school.review.typedLabels.map((l) => [l.word, l.typed, l.write]),
    [["école", "École", true]],
  );
  const inSchool = await topicItems(efs, [typed], { lens });
  assert.equal(inSchool.status, "PRESENT");
  assert.deepEqual(
    inSchool.rows.map((r) => r.thing),
    [file.subject],
  );
  say("tag", `hello.txt filed in /école, typed as "École" (kept as the word's und label)`);
  const tagged = await save(await planTag(efs, writer, { topic: ["Notes"], targets: [file] }));
  assert.deepEqual(
    tagged.review.newTopics.map((t) => t.words),
    [["notes"]],
  ); // registered in the same save
  assert.equal(tagged.effect.kind, "tags.tag"); // the save names what it touched
  say("tag", `hello.txt filed in /notes, typed as "Notes" (the topic registered in the same save)`);

  // 3. Read the topic. `finished` is true only when the chain said the list ended: a short or empty page with
  //    `finished: false` means "read on" with `next`, never "that's all".
  const items = await topicItems(efs, ["notes"], { lens });
  assert.equal(items.status, "PRESENT");
  assert.equal(items.finished, true);
  assert.deepEqual(
    items.rows.map((r) => [r.thing, r.decider.kind]),
    [[file.subject, "lens"]],
  );
  // Each row says what it is. A created subject is "subject" (a file, or another app's subject) until you ask for the
  // exact tier (its HEAD read too); `kinds: ["file"]` turns it on, so "Files only" never lets another app's subject in.
  assert.equal(items.rows[0].kind, "subject");
  const onlyFiles = await topicItems(efs, ["notes"], { lens, kinds: ["file"] });
  assert.equal(onlyFiles.status, "PRESENT");
  assert.deepEqual(
    onlyFiles.rows.map((r) => r.kind),
    ["file"],
  );
  // And the other way round: this file's tags, as this Lens sees them (tagsOf is the unfiltered list).
  const tags = await lensTagsOf(efs, file.subject, { lens });
  assert.equal(tags.status, "PRESENT");
  assert.deepEqual(tags.rows.map((r) => r.topic).sort(), [items.place, inSchool.place].sort());
  say("read", "/notes lists hello.txt, and hello.txt's tags list /notes and /école");

  // 4. Names. A topic's name is a label in the reader's languages (lowercased BCP 47) from the Lens, else the typed
  //    form (the `und` label), else the word itself (EfsProperties.displayName's order); a file shown in a topic takes
  //    its tagger's own name for it, then its creator's. A failed read is UNKNOWN, never "no name".
  const typedName = await topicName(efs, ["école"], { lens, langs: ["fr"] });
  assert.equal(typedName.status, "PRESENT");
  assert.deepEqual(
    typedName.segments.map((s) => [s.name, s.source]),
    [["École", "typed"]],
  );
  await save(await planLabel(efs, writer, { topic: ["notes"], lang: "en", text: "My notes" }));
  const name = await topicName(efs, ["notes"], { lens, langs: ["en"] });
  assert.equal(name.status, "PRESENT");
  assert.deepEqual(
    name.segments.map((s) => [s.name, s.source]),
    [["My notes", "label"]],
  );
  const names = await fileNames(efs, [{ file: file.subject, tagger: writer.principal }], { lens });
  assert.equal(names.status, "PRESENT");
  assert.deepEqual([names.rows[0].name.text, names.rows[0].name.why], ["hello.txt", "tagger"]);
  // An author as a person should see them: the address, checksummed, never the padded principal id.
  const shown = efs.lens.displayOf(writer.principal);
  assert.equal(shown.kind, "address");
  assert.equal(shown.address.toLowerCase(), me.toLowerCase());
  say(
    "names",
    `/école is "École" (typed); /notes is "My notes" (en); the file is "hello.txt" by ${shown.address.slice(0, 6)}…`,
  );

  // 5. A word nobody has used is proven absent: never an error, and never "can't be read".
  assert.equal((await wordPage(efs, "never-used")).status, "ABSENT_PROVEN");
  assert.equal((await wordPage(efs, "notes")).status, "PRESENT");
  say("words", "never-used: proven absent; notes: its page lists /notes");
} finally {
  await chain.stop();
}
