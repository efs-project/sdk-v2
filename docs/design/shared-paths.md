# Shared paths: what the SDK changes (analysis, 2026-12-08)

Status (later, on feat/2026-12-08-places over the contracts 382ca33 re-vendor): the Files side now takes a shared
path as a parent, `{ kind: "path", words }` (`PathRef`): listFolder, lookupEntry and resolvePath read at its topic
id, and every planner that places a name registers the missing word pages and path records first, in the entry's
own publication (api-0.1.md, "Shared paths"). planAttach, planDetach and planReattach are planLinkEntries,
planRemoveEntries and planMoveEntries with a path parent. Not built: a merged listing of entries and sub-paths (the
consumer merges `topicChildren`), the everyone view of named entries, address paths with words, and lens.place
without an owner (held). The analysis below is unchanged. It was first written as analysis only, against sdk-v2 main f333cec and the PM's reading of James's direction,
version 1 (planning 3b2daca: `Designs/efsv2/owner-rulings.md` 2026-12-08 and
`Brainstorms/2026-12-08-folder-tag-community-space.md`, "Later the same night"). Version 1 is not confirmed yet;
section 3 lists what moves if it changes.

The model in one paragraph: there is one namespace of shared paths (`/humanode/`, `/humanode/projects/`). Nobody owns
a path; its id comes from its words. Putting a file in a folder means attaching it to a path under a name, and each
attachment records its author (and, separately, its publisher). The Lens picks which attachment a reader sees at a
name; "everyone" shows all of them. A tag is the same act. A view config at the path, read through the Lens, decides
what the path shows. An address path `/0x7099…/…` is an ordinary path, and that address joins the Lens right after
the reader. Folders that one person creates, with their own id, go away.

## 1. What in the SDK assumes owned folders

The SDK has two parallel place models today. Folders and homes (`src/files`) are the owned one; topics (`src/tags`)
are already the unowned one. Most of the work is moving the Files side onto the topic side's places.

| Where | What it assumes | Fate |
|---|---|---|
| `names/links.ts` `PathLink` (`~efs/o/<folder>/<name>/…`) | A path starts at a folder named by its record id; the shared root has no named link. | Goes. Replaced by a root path (section 2). |
| `names/links.ts` `HomeLink` (`/0x…/names`) | A home is a separate kind: an address with byte-exact names below it. | Becomes a path whose first segment is an address. |
| `names/links.ts` `TopicLink` (bare words, folded) | A topic is a path of words with no names below it. | Merges with the path link. |
| `files/folders.ts` `ParentRef = FolderRef \| HomeRef`; `FolderRef.owner` | A parent is a `files-directory/1` record (with a creator) or an address. | `PlaceRef`: a path (words) or an address path. No owner. |
| `files/folders.ts` `openObject` | An id is a file or a folder; a folder is proven by its record. | Files only. A path is never an object. |
| `files/folders.ts` `listFolder`, `lookupEntry`, `lookupAt`, `resolvePath` | Entries are FOLDER bindings `(FOLDER, directory or address, keccak(name))`, listed by `FilesPageReader`; a path walks folder record to folder record. | Re-pointed at the new attachment position and reader (section 3). The Lens law, masks and "every author with an entry" stay. |
| `files/folders.ts` `openPath`, `openHome`; `client.ts` `efs.lens.place` | The default Lens is reader, then the folder's creator or the home's owner, then `base`. | Reader, then the address for an address path (ruled), then the place's own entry, then `base`. A shared path has no owner to insert. |
| `files/entries.ts` `planCreateFolder` | A folder is `PUBLISH(files-directory/1 (writer, salt))`; only its creator may publish it. | Goes. A path exists once registered (the tag planners already do this, word pages then path records). |
| `files/entries.ts` `planCreateFile`, `planLinkEntries`, `planMoveEntries`, `planRemoveEntries`, `planRestoreEntries`, `planHideEntries`, `planUnhideEntries` | Every write is a FOLDER bind under a `ParentRef`, CAS on the writer's own head. | Same shape, new position: attach, detach, re-attach. `planLinkEntries` is exactly "attach an existing file". |
| `files/entries.ts` move checks | A folder can be moved or renamed; "not below itself" is checked along a path (no parent pointers). | Goes. A path's id is its words, so a path can't be renamed or moved; only attachments move. That is a product change worth saying out loud. |
| `files/foldernames.ts` | A folder's display name comes from FOLDER backlinks, with the creator's entry outranking the Lens. | Goes. A path's name is its words; labels stay (`tags/names.ts`). |
| `tags/filenames.ts` | A tagged file's name comes from its FOLDER entries, the tagger's or creator's first. | Simpler: a named attachment carries its own name. Still needed for unnamed tags if those stay. |
| `files/read.ts` `readPath`, `files/walk.ts`, `files/readme.ts` | Start at a `ParentRef`. | Start at a `PlaceRef`. README stays a name convention. |
| `core/kinds.ts` | Rows can be `folder` (a `files-directory/1` record) and `invalid` (folders only). | `folder` becomes "a sub-path"; `invalid` is re-defined by the new validator rules. |
| `files/guardheads.ts`, gas rows, `deployment/manifest.ts` (`readers.filesPage`) | FOLDER heads in the read-set guard; FOLDER gas rows; the `FilesPageReader` pin. | Re-keyed and re-vendored at the contracts release. |

Unchanged: `planAdoptRevision` and `planEditFile` (HEAD only, no folder), external locations, Swarm, content reads,
`openFile`, revisions, the planning rule and `runSequence`. A file's permanent id is already its subject, and
`~efs/o/<file>` stays its permalink.

## 2. The API the model needs

Names are provisional; shapes follow the existing results (one block per read, PRESENT/ABSENT_PROVEN/UNKNOWN, never
thrown, `decidedBy` naming a Lens author or the public tier).

- **Places.** `PlaceRef = { kind: "path"; words: string[] } | { kind: "address"; address; words: string[] }`. Its id
  is today's topic id (word page, then `topic/1` records), or the address word with words below it.
- **Attach.** `planAttach(efs, { at: PlaceRef, name, file }, o)`: register the path if new (as `planTag` does), the
  name record if new, then one bind at `(place, name) → file` with a CAS on the writer's own head. `planCreateFile`
  takes `at: PlaceRef` and ends with the same bind. `planDetach` (release, or hide = mask), `planReattach` (move or
  rename an attachment: release one, bind the other, one publication) and `planRestore` keep today's semantics.
- **List a path.** `listPath(efs, place, { lens, everyone?, kinds?, cursor })`: one row per name (the Lens's pick, as
  `listFolder` does today) plus the path's sub-paths (`topicChildren`). With `everyone: true`, the public tier fills
  names no Lens author has, minus what the Lens hides, as `topicItems` does. Page laws as `topicItems`.
- **One name, all versions.** `lookupAt(efs, place, name, { everyone? })`: the Lens's pick plus every version, each
  with author, publisher and when it was first placed. Today it lists only Lens authors; "everyone's versions" needs
  an all-authors list per `(place, name)` on the chain.
- **Links.** One path kind: `{ kind: "path"; segments; words?; address?; lens? }`, written `/humanode/projects/`
  and `/0x7099…/notes/todo.md`, with `?lenses=`. `parseLink` and `link()` gain root paths with a name as the last
  segment; `~efs/o/<folder>/…` is refused (`rule: "folder-path"`) once owned folders are gone. The open question is
  the last segment: a path word (folded) or a file name (byte-exact). The SDK's proposal: a trailing `/` means a
  path; otherwise the name is looked up first at the parent path and, if absent there, the segment is read as a
  sub-path. `canonical` keeps the typed name and folds only the path words.
- **The view config.** `readView(efs, place, { lens })`: the first Lens author with a view setting at the place
  decides, read with the Lens law. Two ways to store it, and the SDK can read either: a PROPERTY
  `(place, propertyKey("efs/view")) → record` (built on the chain today, one value per author, `propertyAction`
  exists), or a file attached under a fixed name (the client's `view.poll.json` convention today). PROPERTY is
  cheaper and needs no named attachment. The reader order is the ruled one: the reader's own view, then the place's
  entry (the community vote for a shared path), then everyone's if on, then the app default (the client's, not the
  SDK's).
- **Lens.** `efs.lens.place({ reader, address?, placeEntry?, base })`: reader, then the address of an address path,
  then the place's entry (whoever the community vote names), then `base`. `owner` goes.

## 3. What depends on the chain side

The SDK API above is the same whichever way the chain stores an attachment. These are the points the contracts
note has to settle, and what the SDK does with each answer.

1. **Where a named attachment lives.** Either FOLDER bindings with a path id as parent (validator rule 2 widened:
   a new index generation, about 12,000 HMND per the cost map, part 5), or a new purpose keyed `(place, name)`. The
   SDK needs the purpose, the position key and the target rule; `planAttach` and the gas rows follow.
2. **Is a tag a nameless attachment, or does every attachment carry a name?** (James, question 2.) If tags stay
   nameless, `planTag` and `planAttach` are two planners over two purposes; if every attachment has a name, they
   merge and `tags/filenames.ts` goes.
3. **Case.** Path words are folded (`efs/fold/1`, not ruled); names are byte-exact (`files-name/3`). The chain
   decides whether the last segment's id is a word page or a name record, which settles the link rule above.
4. **Address paths.** Can a `topic/1` record have an address as its parent, so `/0x7099…/notes/` is a path under the
   address? Today a `topic/1` parent is a topic, and an address is only a home.
5. **Readers.** A page of names at a path under a Lens (what `FilesPageReader` does for a folder), the all-authors
   list per `(place, name)` for everyone's versions, and author plus publisher on every row. The SDK re-vendors the
   ABIs, pins the readers in the manifest and regenerates its vectors from the contracts release.
6. **The view config's key and the place's entry.** The PROPERTY key text (`efs/view` is the SDK's suggestion), and
   who "the place's entry" is for a shared path: the PM's suggestion is a poll attached at the path and chosen
   through the Lens, which the SDK reads like any attachment.
7. **Per-row kind.** Telling a file from a sub-path from another record costs one read per row today; a small reader
   later if it is slow (cost map).

What the SDK can do before the chain answers: the `PlaceRef` type, the merged link grammar behind a flag, the
view-config reader over PROPERTY (the chain has it), and `efs.lens.place` without an owner. Everything that writes
or lists names waits on points 1, 3 and 5. The multi-file planner and `onAttempt` stay on the later list.
