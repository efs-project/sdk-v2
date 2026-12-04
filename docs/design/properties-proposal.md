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

1. **Key.** What the person types is folded the way tag words are (the ruled NFKC_Casefold; until the fold generator
   ships, the SDK's interim fold), then checked against files-name/3. "Color" and "color" are one key; ASCII interior
   white space becomes `_` ("Due Date" is `due_date`). A non-ASCII key whose fold isn't settled yet is refused, with
   the same check tags use (`checkStableWord`), so no key written today changes spelling when the fold ships.
2. **Value.** A text/1 record, the same as a label: 1 to 255 bytes of UTF-8, with no control characters (so no line
   breaks or tabs) and no bidi controls, invisible characters or noncharacters. `remove: true` is a RELEASE of your
   own value, as with `planLabel`.
3. **Reserved keys.** These are refused by `planProperty` and never read as properties. A property can then never
   contradict what the file record or folder entry already states, and no third-party writer's `size` is ever shown
   as the file's size:
   - `name`, `size`, `sha256`, `contenthash`, `mediatype`, `contenttype` (v1 used four of these as typed slots).
   - `label`, so that labels go through `planLabel`.
   - The rules already cover two more. files-name/3 refuses `~efs…` (its reserved prefix), and it refuses `:`, so
     no typed key can ever reach the labels' own `label:<lang>` keys.

   `type` is deliberately left open: "type: invoice" is a common need. A file's protocol Type is never a property.

## What v1's free-form modal allows that this refuses

v1 took any non-empty key and value. It percent-encoded reserved bytes and refused only `.` and `..` as keys. This
proposal refuses:

- Case-distinct keys. In v1, `Color` and `color` are two properties; here they are one.
- Keys holding `/ \ # ? % < > " | : * ;`, for example `a/b`, `http:host` or `50%`. Also keys with leading or trailing
  white space, keys ending in `.`, and keys starting with `~efs`.
- Keys longer than 255 bytes. v1 had no limit.
- For now, non-ASCII keys whose fold isn't settled, such as `Straße` or `École`. v1 took any UTF-8.
- The reserved keys above. v1's modal let anyone set `contentType`, `size`, `name` or `contentHash`, and v1 then read
  them as the file's own metadata.
- In values: anything over 255 bytes, line breaks, tabs and other control characters, and bidi or invisible
  characters.
- A change of spelling. An ASCII key with interior spaces is stored folded (`due_date`). v1 kept `Due Date`, as
  `Due%20Date`.

## Not in this ruling

- **Listing a subject's keys** (gap #25). A key is a hash, so a reader must already know the key it asks for. Listing
  needs an index of key texts, which is a separate design.
- **Values that aren't text** (numbers, links to files or addresses). The chain admits them; v1 had only strings.
  They can come later without changing keys.

## The question

May property keys be folded like tag words, checked against files-name/3, with the reserved list above
(`name`, `size`, `sha256`, `contenthash`, `mediatype`, `contenttype`, `label`)? The answer is yes, or yes with a
changed list.

Recommendation: yes. Once ruled, this is about an S for the planner and an S to M for the read (generalising
`labelsAt`).
