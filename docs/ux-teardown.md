# UX teardown: what DevKit takes from the best tools (2026-12-10)

Changes marked (recommendation) are design choices, not quotes from a source.

| Area | Change | Learned from |
|---|---|---|
| Shell | Real status bar: connection state left, counters right (rows, msg/s, timings) | VS Code status bar — https://code.visualstudio.com/docs/getstarted/userinterface |
| Shell | Show/hide side panel and bottom panel from the status bar | Postman footer, VS Code panel — https://learning.postman.com/docs/getting-started/basics/navigating-postman/ |
| Shell | One aligned 36 px header row for every left panel | Linear redesign — https://linear.app/now/how-we-redesigned-the-linear-ui |
| Shell | One-line toasts that never cover content | (recommendation) |
| API | Method inside the URL bar, environment selector top right of the workbench | Postman workbench (link above) |
| API | Compact right-aligned response meta strip; small body empty state | (recommendation) |
| API | Keep the resolved URL, as one slim line under the bar | user request |
| Database | Results footer: rows · time · Export; sticky pending-changes bar | DataGrip table editor — https://www.jetbrains.com/help/datagrip/table-editor.html , Beekeeper — https://www.beekeeperstudio.io/ |
| Database | Schema filter box; grid fills the width | TablePlus — https://tableplus.com/ |
| Redis | Key detail header (type · key · TTL · size); CLI as a collapsible bottom panel, closed by default | Redis Insight — https://redis.io/docs/latest/develop/tools/insight/ |
| Kafka | Message detail in a right-hand panel; lag bars per partition | kafbat/kafka-ui — https://github.com/kafbat/kafka-ui |
| MQTT | One connect toggle; publish composer docked at the bottom; stats in the status bar | MQTTX — https://mqttx.app/docs |
| Utilities | Narrower one-line tool rail; inputs sized to content | (recommendation) |
