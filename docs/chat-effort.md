# Thinking effort in chat-cdp

Use `chat-cdp send --effort <level>` with the selected ChatGPT or Claude.ai tab and prompt file.
The default, `current`, leaves the model and effort controls alone. Explicit
levels use the normal ChatGPT composer's five-position slider. Project and dots
composers may have no effort control.

| Level | Slider index | Use |
| --- | ---: | --- |
| `current` | — | Keep the current selection |
| `light` | 1 | Formatting, extraction and routine checks |
| `standard` | 2 | Ordinary implementation, diagnosis and synthesis |
| `heavy` | 3 | Difficult debugging, complex design and multi-source analysis |
| `max` | 4 | Pro for proposals and hard research |

ChatGPT uses CDP mouse events to drag the slider. On Claude.ai, the same
options `light`, `standard`, and `heavy` select Low, Medium, and High
from the Opus 5.5 Effort menu using mouse input. Claude Max is unavailable
through this command. The send checks the resulting composer label while
keeping Opus 5.5 selected.

For ChatGPT, the command compares the slider's numeric value with its visible position
announcement before typing, then verifies the position again before dispatch.
`effort_set` precedes `typed`. A missing or unreachable position returns
`effort_unavailable`. Inconsistent evidence returns `effort_unconfirmed`.
In either case the command stops before dispatch.

The command restores the prior slider value after the attempt by default.
Use `--no-effort-restore` to keep the requested setting. When restoration is
attempted, the receipt includes `effort_restored`. A false value means the
restoration could not be confirmed. Follow the send state in the receipt when
deciding whether a prompt was delivered.

Count all Pro sends, including sends with `current` when Pro is already
selected, toward the existing pro-driver cap of 30 per day. The Slack rule
also limits sanitized Pro sends to five per day. Apply both limits before
selecting Pro. These flags control effort and do not authorize extra sends.
