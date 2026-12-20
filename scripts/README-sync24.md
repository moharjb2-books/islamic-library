# sync24.py — daily incremental source sync

Forwards only *new* book documents (since the last run) from the 8 owner-approved source
channels into the bot's private chat, where the bot ingests them with `delivery=file_id`.

- Runs from the sandbox with Mohamed's MTProto session (`/home/sandbox/tgcheck/mohamed.session`),
  api hash from the vault file `telegram-api-hash-my-telegram-org-263732`.
- State: `/home/sandbox/tgcheck/sync_state.json` (`channel -> last_id`).
- `--seed` sets every `last_id` to the channel's current top message without forwarding.
- 45-message forward batches, 1.5s gaps; stops a channel on FloodWait and keeps its old `last_id`.
- Channels: bookpdf3, koutobi, khalaf_books, kutubunmufidatun, AkbarAllah1444, zad_islamic,
  almeshkat_net, 1269314107 (private «جامع الكتب المصورة»).
- Scheduled by a daily 06:00 Africa/Cairo wake in the task agent.
