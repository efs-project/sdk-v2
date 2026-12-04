# Properties on files and folders: a proposal (parity gap #11)

Status: proposal, 2026-12-04. Nothing is built. It needs one ruling (below) before `planProperty` and a property read
are written.

## What the chain already does

- A property is `BIND(PROPERTY, subject, key → value)`, one value per author per key (EfsTopics.property). The
  subject may be any id: a topic, a home or a file subject. The value may be a record, a file subject or an address.
- The key is a hash: `keccak256(abi.encode(keccak256("efs/property-key/1"), keccak256(utf8(key))))`. The chain never
  sees the key's text, so it cannot check how it is spelled.
- Labels already use this: key `"label:" + the BCP 47 tag, A–Z lowercased`, value a text/1 record (`planLabel`,
  `labelOf`).

Because the chain can't check a key, every key rule is a convention that the SDK's planner and the SDK's reader must
share. A key written in a spelling the reader never looks up confirms on chain and then never reads back. So the
planner must refuse anything the reader would not find.

## Proposal

1. **A key is a tag word.** It follows exactly the rule tag words follow, so the SDK has one rule for both:
   - First the fold. Today that is the interim `foldWord`; the ruled NFKC_Casefold replaces it when its generator
     ships, extending it and never contradicting it.
     - In an all-ASCII word, white space is trimmed at both ends, and an interior run of white space becomes one `_`.
       "Due Date" is `due_date`, as the tag "Model Y" is `model_y`. A–Z are lowercased.
     - Any other word is left as typed.
   - Then the chain's word grammar (`checkWord`, topic-word/1): 1 to 255 bytes; of ASCII only `a–z 0–9 - _ .`; no
     white space or other refused character in a non-ASCII word; not ending in `.`; not starting with `-`.
   - Then the word guard tags use (`checkStableWord`). A non-ASCII key the final fold could spell differently is
     refused for now, so no key written today changes spelling later.

   The PM's first lean was files-name/3 after the fold. That would admit keys no tag can be (`c++`, `price($)`, or
   `École normale` with its space), which makes two rules. This proposal keeps one.
2. **Value.** A text/1 record, the same as a label: 1 to 255 bytes of UTF-8, with no control characters (so no line
   breaks or tabs) and no bidi controls, invisible characters or noncharacters. `remove: true` is a RELEASE of your
   own value, as with `planLabel`.
3. **Reserved keys.** These are refused by `planProperty` and never read as properties. A property can then never
   contradict what the file record or folder entry already states, and no third-party writer's `size` is ever shown
   as the file's size:
   - `name`, `size`, `sha256`, `contenthash`, `mediatype`, `contenttype` (v1 used four of these as typed slots).
   - `label`, so that labels go through `planLabel`.
   - The word grammar already refuses `:` and `~`, so no typed key can reach the labels' own `label:<lang>` keys or
     anything starting with `~efs`.

   `type` is deliberately left open: "type: invoice" is a common need. A file's protocol Type is never a property.

## Listing is not part of this, and that is the parity cost

With hashed keys, you can set and read any key you know. Nobody can see "every property on this file" until gap #25
is built, and v1's modal shows them all.

The contracts have no index of the PROPERTY positions under a subject: topic lists are kept per place, and a file is
not a place. #25 needs two things:
- an index family keyed by subject (a later-declared index, as the index-layer design allows);
- the key's text published once as a text/1 record, so a listed hash can be shown by its name. The hash is computed
  from that text, so the two can't disagree.

That is about an L: a contracts index family plus an SDK reader. It can come after this ruling without changing any
key.

## What v1's free-form modal allows that this refuses

v1 took any non-empty key and value. It percent-encoded reserved bytes and refused only `.` and `..` as keys. This
proposal refuses:

- Case-distinct keys. In v1, `Color` and `color` are two properties; here they are one.
- ASCII outside `a–z 0–9 - _ .` once folded: `c++`, `price($)`, `a/b`, `e-mail!`, `50%`.
- Keys starting with `-`, keys ending in `.`, and keys over 255 bytes. v1 had no length limit.
- White space inside a non-ASCII key (`École normale`), and for now any non-ASCII key whose fold isn't settled
  (`Straße`, `École`). v1 took any UTF-8.
- The reserved keys above. v1's modal let anyone set `contentType`, `size`, `name` or `contentHash`, and v1 then read
  them as the file's own metadata.
- In values: anything over 255 bytes, line breaks, tabs and other control characters, and bidi or invisible
  characters.
- Listing every property on a file (#25, above).
- A change of spelling. An ASCII key with interior spaces is stored folded (`due_date`). v1 kept `Due Date`, as
  `Due%20Date`.

Not covered here: values that aren't text (numbers, links to files or addresses). The chain admits them, but v1 had
only strings, so they can come later without changing keys.

## The question

May property keys be tag words (the same fold, word grammar and word guard as tags), with values as text/1 records
and the reserved list above (`name`, `size`, `sha256`, `contenthash`, `mediatype`, `contenttype`, `label`)? Listing a
file's keys (#25, about an L) would come later. The answer is yes, or yes with a changed list.

Recommendation: yes. Once ruled, this is about an S for the planner and an S to M for the read (generalising
`labelsAt`).
