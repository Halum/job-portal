# Cover letter paragraph fields, the Cover letter guide and the raised bank caps ship in one ticket

Ticket #43 of spec #37 adds a title and a default flag to Cover letter paragraphs, raises their text cap from 1000 to 2000 characters, and stores the Cover letter guide as a new kind `letter_guide` (title and text up to a new `long` cap of 4000 characters, ordered, one item per guide section, not overridable for a Target).

The same ticket raises the import caps for Cover letter outline sections from 20 to 40 and for Resume entries from 100 to 300. Spec #37 names these caps in the same sentence as the paragraph cap of 2000 and no other ticket names them, so the lead ruled that #43 owns them. The bank they serve has more outline sections and skill entries than the old caps took. Raising a cap is allowed by the one-way door of ADR agent 0028 (caps only ever raised).
