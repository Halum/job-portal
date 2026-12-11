# A Section note is one item per section, and a second write updates it

A Section note is a new Career bank kind `section_note` (a bank section from a fixed list, and text up to 2000 characters), not overridable for a Target. The sections are bank sections, not kinds, because education, languages, skills and soft skills are all Resume entries; the Bank page uses the same list and order for its tabs. The list is only ever added to (ADR agent 0028).

A user has at most one note per section, backed by a partial unique index on the user and the value's section. A write for a section that already has a note, through the import or an upsert without an item id, updates that note in place and clears its hidden flag, under the user's lock. So a second import never hits a raw database error, and the import after hiding every item brings the notes back. Editing a note by id, or restoring a revision, onto a section another note holds is refused.

Considered and rejected (spec #37): a note field on a parent row, because flat kinds such as skills and interests have no parent; and one singleton holding every note, because one revision per edit would cover every note, and per-section history is worth the one index.
