# The Bank page has no login and is safe only on loopback

Superseded in part by ADR agent 0032: the rule below that the page needs a login before it runs anywhere but the Mac, and with it the limit of the DNS rebinding risk to the Mac. The rest stands.

The API serves a read-only Bank page at `GET /bank`: the seeded user's Career bank, one tab per bank section in the Section note order (ADR agent 0030), hidden items and the children of hidden parents left out. The route is answered before the bearer check, so a browser opens it with no token. Other methods get 405. The page is plain HTML and CSS (tabs are anchors), so it works without JavaScript; every text is HTML-escaped and a Content-Security-Policy allows no script.

The page has no login because the API listens on 127.0.0.1 by default, so only the Mac reaches it, and the user chose no extra loopback check in code. That makes it safe only while the API listens on loopback. Before the app runs anywhere but the Mac, the page needs a login, and the deploy task must say so.

DNS rebinding: no Host header check for now. A page on another site could rebind its name to 127.0.0.1 and read the bank. The user accepts this risk while the page runs only on the Mac; the later login covers it.

Which bank section an item shows under is part of each kind's registry entry (ADR agent 0028), so a new kind names its section in one place. The page shows every filled field of an item under its field name, so a new field shows without a page change.
