# Lustflix

A Telegram-only catalog for your own channel media. Node.js 22.13+ and built-in SQLite; no MTProto, API ID, API hash, or npm dependencies.

## Start

Copy `.env.example` to `.env`, configure `BOT_TOKEN` and `OWNER_ID`, then run:

```sh
npm start
```

Run `npm test` for database and bot tests. `BOT_TOKEN` is the owner-only main bot. One process runs both bots; do not run either token in another polling process.

## Configure in Telegram

1. Add your bot as an administrator to the archive, a separate private dump channel, and a separate private backup channel. Give it permission to post, pin/edit and delete messages where applicable.
2. Send `/setdump` and forward a post from the dump channel (or send its channel ID).
3. Send `/setbackup` and forward a post from the backup channel.
4. Send `/index` and forward the latest archive post. Choose **Index All** or **Index New** where available. A custom range can be entered as `-1001234567890 1 5000`.
5. Use `/admin` for progress, pause, resume, stop and backup. Use `/addchannel` for live ingestion without a historical job.
6. Create a second bot in BotFather. Add it as admin to all archive channels and the dump channel (with permission to post in the dump). It does not need access to the backup channel.
7. In the main bot, open `/delivery` → **Add bot** and send the second bot token in the private admin chat. Then open the public bot and send `/start`.

The historical worker uses individual Bot API forwardMessage calls to read media metadata into the dump channel; it does not download videos. The source must be forwardable. Pairing requires matching normalized captions and a maximum six-message gap; unmatched posts remain in the database. Forwarded dump posts remain in the dump channel. Jobs checkpoint each scanned message and pause on recoverable errors; resume manually after restarting. Progress is refreshed manually. Video identity uses Telegram file_unique_id.

## Public catalog

All user-facing browsing and delivery now takes place in the separate delivery bot. `/start`, `/browse`, `/latest`, `/search [keywords]`, `/random`. Catalog cards edit the same media message on navigation, and Get Video copies the original archive post. Search uses SQLite FTS5. Admin controls are owner-only and exist only in the main bot.

### Replace the delivery bot

Use `/delivery` → **Replace bot**. Grant the replacement bot access to the archive and dump channels before submitting its token. The candidate is validated before the previous delivery bot is stopped. On success the new bot uses the existing database immediately; no reindex or server restart is needed. Existing users must open the new bot username. Disconnect stops public polling without deleting catalog data.

Telegram file IDs are bot-specific. On the first browse of a thumbnail, the public bot forwards the original image to the private dump channel and stores its own file ID in SQLite, scoped to its bot ID. Further views reuse that ID, and a replacement bot builds its own cache lazily. Video delivery uses copyMessage from the original archive, without video downloads. Both bots share destination pacing so their activity in the dump channel is coordinated. Add the delivery bot to newly configured archive channels as well.

The delivery token is encrypted in SQLite using AES-256-GCM with a key derived from the main bot token. The main bot attempts to delete the token message after receiving it, and never displays the token. Auto-start after restart restores the encrypted configuration; changing the main bot token requires re-entering the delivery token. Keep the backup channel private. Restoring an older backup may restore an older delivery configuration.

## Backup

The bot creates consistent SQLite snapshots every six hours or via `/backup`. It uploads and pins the snapshot in the backup channel, with best-effort retention of three recent snapshots. To recover after a full disk loss, set the optional `BACKUP_CHAT_ID` in the environment; the bot checks the pinned backup before creating a new database. For an intentional restore, stop the bot, move the entire data directory aside, set BACKUP_CHAT_ID and restart. The backup channel must be dedicated to this bot's backup pins. Snapshots above 19 MiB are rejected because the standard Bot API has a download size limit. Do not remove a working data directory without a verified backup.

## Notes

- Live indexing is enabled for configured archive channels.
- Separate video and image posts must have matching captions.
- Catalog sessions are in-memory and expire when the process restarts.
- Use a persistent volume for `DATA_DIR` when available.
- Telegram integration needs a live bot token and channels to verify.

### Indexing rate limits

The indexer uses one forwardMessage request at a time. Message-creating and editing requests to a single destination are spaced at least 1,050 ms between dispatches (about 57 successful forwards/minute on a fast connection), rather than sleeping after each response. Explicit missing-message errors are probed at most four times per second; these do not create posts. Other outgoing API requests share a 50 ms dispatch interval (20 requests/sec), excluding long polling. Telegram 429 responses impose the full server-requested retry_after plus a one-second margin on subsequent outgoing requests, including when retries are exhausted. The worker pauses on exhausted errors without advancing its checkpoint. A long flood cooldown can delay other outgoing bot commands; throughput is not guaranteed, and Telegram may impose stricter dynamic limits.

### Telegram interface

The home screen shows the catalog count and browsing shortcuts. Catalog cards display formatted metadata, progress, and boundary-aware navigation; random selection from an open card updates that card. The owner-only Admin panel provides manual status refresh, state-aware index controls, backup, and interactive archive/dump/backup channel configuration. Text panels edit in place where Telegram supports it. Home from a photo card opens a text message; catalog and indexing do not use periodic Telegram edits.

### Caption link filter

Admin → **Hide VideoNext links** toggles removal of visible `http(s)://videonext.in/s/...` share URLs from catalog cards and delivered videos (ON by default). The setting is stored in SQLite and included in backups. Source captions and indexing/search data stay unchanged. When enabled, delivery uses the cleaned indexed text as a replacement caption in the existing copyMessage request, so original rich-text caption entities are not retained. When disabled, delivery preserves the original source caption. Previously sent messages are not retroactively edited.

## Multiple delivery bots and access controls

- Main bot `/delivery` → **Add bot** supports up to 30 registered public bots in the same process. Select a bot to replace its token or disconnect it; other bots keep running. The previous single-bot SQLite configuration migrates automatically. Every bot needs administrator access in all archives, the dump (with posting permission), and required subscription channels. New bot tokens are encrypted and each bot uses its own polling offset and thumbnail cache.
- `/forcesub` → **Add required channel**. Add the main and every public bot as admins first. Forward a post or enter `channel_id | https://t.me/invite`. A public channel username or generated private invite is used when no link is provided; private invite creation requires the main bot's invite permission. Users must join every configured channel, including premium users. Membership is checked on delivery, with a short positive cache for browsing. An API error fails closed; grant bots the needed permissions.
- `/users` lists ten recent users; `/user 123456789` opens any numeric Telegram user ID. Ban/unban, grant 7 or 30 days, custom days or lifetime premium, revoke premium, and reset verification. Grants don't shorten a current later expiry. No payment processing is included: premium is granted by the owner. Bans override premium and verification.
- `/monetization` (legacy alias: `/access`) sets verification ON/OFF, access duration (1–720 hours, default 12), and free delivery quota (0 = unlimited; UTC midnight reset). Browsing is free after force-subscription; verification is required when requesting a file only if enabled. Premium bypasses the shortener and daily quota but not force-subscription. Quotas are atomic across bots. Access and premium are shared by Telegram user ID across every delivery bot.
- Set a compatible shortener API template in `/monetization` → **Shortener cycle → Add custom**. Example: `https://short.example/api?api=YOUR_KEY&url={url}`. Replace the example hostname/key with your actual provider. The server replaces `{url}` with an encoded bot deep link, makes an HTTPS GET request, and accepts a plain HTTPS URL or JSON fields `shortenedUrl`, `shortened_url`, `short_url`, `shorturl`, or `url`. No provider-specific subscription or account is included. The template is encrypted using the main token-derived key and the bot attempts to delete the input message. Verification defaults OFF until configured and explicitly enabled.
- The bot returns a short link; its destination opens the issuing bot with a one-time, user- and bot-bound code valid for 30 minutes. Redemption unlocks all delivery bots for the configured duration. This verifies return via the token, not independently proven ad completion; providers requiring signed completion callbacks are not implemented. Provider errors fail closed and may be retried. Changing the main token requires re-entering encrypted credentials. Backups include access data and encrypted credentials.

All existing catalog entries, index jobs, backups and link-filter settings are preserved. Use one process for all configured bot tokens. The registration limit is not a measured capacity guarantee; many active bots share CPU, memory, SQLite and the destination rate limiter.

### Delivery bot permission checklist

From the main bot's Delivery bots → Add bot or Replace bot, the setup panel lists every archive, dump, and force-subscription channel with its title/ID and required permissions (paged for long lists). The dump needs administrator and posting permission; other required channels need administrator status. Overlapping roles are merged into a single check. The backup channel is not needed for delivery unless explicitly configured as a required subscription. Send the token, then tap **Test permissions**. The read-only test checks every channel and reports successes/failures without starting or registering the bot. Correct any missing permissions, retest, then tap **Activate bot**. Activation rechecks permissions in case they changed. Pending tokens are held in memory for up to 15 minutes, then cleared; saved bot tokens are encrypted. This test verifies Bot API membership/permissions, not actual media forwarding or delivery.

### Simple shortener setup

In `/monetization` select **Shortener cycle → Add website**. First enter the provider's base URL (for example `https://short.example`), then send its API key as a separate message. A root website URL is normalized to `/api`; an explicit API endpoint path is preserved. The bot constructs the HTTPS GET template with `api` and `url` query parameters, URL-encodes both values, and saves the template encrypted. Existing configured templates remain compatible. **Custom template** is still available for providers requiring different parameter names or endpoint formats. **Test API** explicitly creates one test short URL and reports whether the provider returns a compatible URL; it does not prove the redirected destination or ad-completion behavior.

### Per-user shortener rotation

Open `/monetization` → **Shortener cycle** to add multiple websites (base URL + API key or custom template), view their order, test individual APIs, replace credentials in place, or remove providers. Up to 30 providers are supported, in addition order. Each successful verification advances the requesting user's persisted cursor; failed requests and unredeemed links do not advance it. By default, verification grants 12 hours of access. When the period expires, the user verifies with the next provider, wrapping to the first after the last provider. The cursor and access expiry are shared by all delivery bots; each user has an independent cycle. Premium still bypasses verification.

The update migrates the previous single encrypted template and its outstanding challenges to the first provider, sets new verification periods to 12 hours, and preserves already granted expiry timestamps. The duration can still be changed under Monetization. Removing or replacing a provider invalidates pending links for it but does not revoke existing verified access. To remove the final provider, explicitly turn verification off first. Provider failures are not silently skipped. The verification is a one-time return token, not a provider-signed ad-completion proof.

### Timed or delivery-count access

In the main admin bot, open `/monetization` → **Shortener cycle**. With at least two providers configured, choose **Timed** or **Delivery count**.

- **Timed:** choose the access duration (1–720 hours; default 12 hours). The user verifies again after expiry.
- **Delivery count:** set a one-time starter allowance (0–1000, default 1) and deliveries per successful verification (1–10000, default 10). The starter allowance is consumed before verification is requested. Each successful verification unlocks another batch and advances the user's provider cursor. Credits have no time expiry. Example: one free file, verify with provider A, deliver ten files, verify with provider B, deliver ten files, repeat.
- Each successful file delivery costs one credit, including repeat deliveries of the same file. Reservations are atomic across delivery bots; a reported Telegram delivery failure restores the reserved credit. The user's remaining starter and verified credits are shown in My Access. Premium bypasses both verification and daily quota; required channels and bans still apply. The optional UTC daily quota is independent.
- Count mode requires at least two shorteners. With fewer, timed access applies; the previously saved count preference and credit balances resume when at least two providers are available again. Timed grants and count credits are stored separately, and switching mode invalidates pending verification links. Existing users receive the starter allowance once in count mode. Changing the grant affects future verifications; changing the starter allowance subtracts starter deliveries already used. Reset verification clears earned credits and timed access, not used starter credits.
- Existing installations keep timed mode by default. SQLite migration adds credit tracking automatically and existing Telegram database backups include it.

### Public bot interface

The public bot has a personalized home, thumbnail-based catalog with a compact title and metadata row, search, latest and random navigation, and a **My account** panel (also available with `/profile`). The account panel shows current shared membership, delivery-credit balances, daily usage, and the next verification provider when relevant. Premium members have a premium label on catalog cards and see their expiry in My account. Balances are snapshots when a panel is opened or refreshed. A known archive branding header and matching duplicate duration are omitted from catalog previews only; delivered captions are unchanged by the UI refresh. Next/Previous continue to edit the existing photo message and account refresh edits the existing text message. No automatic refresh or extra notifications are introduced.
