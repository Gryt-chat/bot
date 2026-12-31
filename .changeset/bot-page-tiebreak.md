---
"@gryt/bot": patch
---

`history()` and `thread()` take a `beforeMessageId` next to `before`. Pass the oldest message's id with its time, and a newer server lists every message sent at that same moment instead of skipping some at the page boundary.
