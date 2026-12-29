---
name: codex-remote
description: Use BB's native Codex Remote Control for compatible Codex chats, or check or stop an existing connection.
---

Open the phone menu in a Codex chat and turn on **Remote Control**. Access is off by default. Pair once per execution machine. A new Codex process joins the shared App Server when compatible. Account Pooler, different process environments, or different BB skill sets use dedicated processes.

Use `bb codex-remote status <thread-id>` to inspect access or `bb codex-remote off <thread-id>` to turn it off when asked. Enter the one-time pairing code on the user's device. Keep it out of chat and logs. The execution host needs a signed-in Codex account.

When **Use the existing local Codex daemon** is enabled in BB Settings, check the daemon and chat route in the phone menu or with `bb codex-remote status <thread-id>`. Manage pairing and Remote Control in Codex. Restart idle BB chats to apply the setting. The daemon supplies its account, process configuration, environment, and native skills. BB keeps per-thread working folders and permissions. If BB cannot attach, it uses a dedicated Codex process with automatic Remote Control startup disabled. Desktop must use the same daemon to share live chats.

For an undelivered message with an active writer conflict, close the other client and use **Resend** to keep the original session. With the user's permission to retry and copy the session, use **Retry with copy if busy** or `bb codex-remote recover <thread-id>`. The immediate retry on a shared server can fork Codex history inside the same BB thread if the original remains busy. Both sessions use the same working folder. Future messages diverge. Dedicated and queued retries do not create copies.
