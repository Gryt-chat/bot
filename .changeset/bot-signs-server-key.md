---
"@gryt/bot": patch
---

A bot checks the server's identity proof when it connects, and signs that server's key into its sign-in, so the sign-in only works on that one server. Servers that don't prove their identity yet still let it in, about 5 seconds later than before.
