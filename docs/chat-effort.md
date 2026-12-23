# Thinking effort in chat-cdp

Use `chat-cdp send --effort <level>` with the selected ChatGPT or Claude.ai tab and prompt file. Pass the full CDP page ID to `--tab`.
The effort default, `current`, keeps the current effort. Explicit
levels use the normal ChatGPT composer's five- or six-position slider. Project
and dots composers may have no effort control.

For 6.3 Astra, one visible, enabled, closed composer model trigger with
the exact model and effort label can confirm an explicit `heavy` (Extra
High or Heavy) or `max` (Max) request without opening the picker.
The CLI checks the effort again on the same document and route before
dispatch. Other labels use the existing popup checks.

On a ChatGPT `composer_mismatch`, chat-cdp attempts to write a private
diagnostic under `${XDG_STATE_HOME:-~/.local/state}/chat-cdp/diag/`.
The file records editor structure, lengths and document identity hashes.
It contains no draft text, and the directory retains the newest 20
mismatch files.

Commands that attach to a tab resolve the Agent Browser session in
`CHAT_CDP_SESSION` (default `chromiumq-2`). The CLI reads the existing browser
inventory and requires a single session match before checking the CDP target.
`--port` takes precedence over `CHAT_CDP_PORT`. Either overrides inventory
lookup. The CLI logs
the override to stderr. When waiting on a receipt, use the same override if
needed. Wait uses the receipt's session when present and refuses if the
resolved port differs from the receipt's port.

Before opening model or effort controls, the CLI brings the selected ChatGPT
or Claude.ai page to the front. Claude menu inspection also activates the
selected page.

| Level | Five-position slider index | Use |
| --- | ---: | --- |
| `current` | — | Keep the current selection |
| `light` | 1 | Formatting, extraction and routine checks |
| `standard` | 2 | Ordinary implementation, diagnosis and synthesis |
| `heavy` | 3 | Difficult debugging, complex design and multi-source analysis |
| `max` | 4 | Pro for the final iteration of a deliverable |

ChatGPT uses CDP mouse events to drag the slider. Selecting Pro requires
explicit `--effort max` in the CLI or `effort: "max"` in MCP `chat_send`.
Use Pro only for the final iteration of a deliverable. Use Extra High or
lower for drafts. On the six-position slider, `heavy` selects the unique
Extra High or Heavy stop, and `max` selects the unique Max stop. The six-position
adapter excludes Pro from selection.

On the five-stop power picker, `light`, `standard`, and `heavy` use the
indices above and verify the slider's current value. For `max`, the current
value must equal the slider maximum. The effort header's level span must read
`Pro` regardless of case and be the only visible span in the popup carrying
`data-maximum="true"`. The slider must contain five visible ticks with
`data-selected="true"` on all five at maximum. A closed pill such as `6 Pro`
still requires reopening the picker to check this evidence. The pill must also
end in `Pro` when closed before dispatch.
If the power picker shows an ordinal row, it must agree with the slider.
The legacy five-stop picker can prove its selection using its ordinal row.

For Claude.ai, CLI `--model` and MCP `chat_send` field `model` accept
the aliases `fable-5.2`, `opus-5.5`, `sonnet-5.5`, and `haiku-5.5`, or any
exact visible menu name, such as `--model "Opus 4.8"`. The launcher clicks
the Model button and searches the top menu, then opens **More models** with
the mouse if needed. It selects the matching radio with a mouse click and
reopens the menu to confirm the checked top-level radio by its first label
line and compares it with the composer label. If the requested model is
already selected, the launcher verifies the closed composer label without
opening the menu. Selection failures close the model menu before returning.
The launcher allows up to three seconds for each menu step. When it returns
`model_unavailable` before typing, the receipt reports `model_step` as
`button`, `menu_open`, `more`, or `item`.
A selection that cannot be verified returns `model_unconfirmed`.

To check the available choices before sending, run
`chat-cdp inspect-menu --provider=claude --tab=<full-id>`. It opens and
closes the Claude model menu by mouse and prints normalized menu roles and
labels as JSON.

When you request both controls, the launcher selects the Claude model
first, then uses the selected model's Effort submenu. `light`, `standard`,
and `heavy` select Low, Medium, and High where available. Claude Max is
unavailable through this command. The launcher checks the resulting
composer label, such as “Fable 5.2 · High,” before typing and before dispatch.
The selected model persists by default. CLI `--model-restore` requests
restoration of the prior model. The receipt reports `model_restored` when
restoration is attempted.

For ChatGPT, the command compares the slider's numeric value with its visible position
announcement before typing, then verifies the position again before dispatch.
On a six-position slider it also checks that the visible selected label
matches the labelled stop at that position.
`effort_set` precedes `typed`. A missing or unreachable position returns
`effort_unavailable`. Inconsistent evidence returns `effort_unconfirmed`.
At Pro, a visible “Usage limit reached” notice on a confirmed or locked
Pro position returns `effort_limited`. These results stop before dispatch.
Effort refusals include an `effort_predicate` code in the receipt and a
diagnostic JSON line on stderr. `composer_mismatch` reports UTF-16 lengths,
the first differing offset, and the code points there (or `eof`) on both
streams.

The command restores the prior effort value after the attempt by default
when the prior value is below Pro.
Use `--no-effort-restore` to keep the requested setting. When restoration is
attempted, the receipt includes `effort_restored`. A false value means the
restoration could not be confirmed. Follow the send state in the receipt when
deciding whether a prompt was delivered.

Count all Pro sends, including sends with `current` when Pro is already
selected, toward the existing pro-driver cap of 30 per day. The Slack rule
also limits sanitized Pro sends to five per day. Apply both limits before
selecting Pro. These flags control effort and do not authorize extra sends.
