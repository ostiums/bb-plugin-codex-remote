# Codex Remote Control for BB

Pair Codex sessions launched by BB with OpenAI's native Remote Control. Use BB 0.52 or later and Codex CLI 0.174 or later on a Unix execution machine with Node and Codex on PATH.

## Install

Find **Codex Remote Control** in the BB Community marketplace, or install the tagged release directly.

```sh
bb plugin install 'git:https://github.com/ostiums/bb-plugin-codex-remote.git@v0.2.6'
```

## Turn on Remote Control

1. Open the phone menu next to a Codex chat's context counter. **Remote Control** starts off.
2. Turn on **Remote Control**. Enter the code in ChatGPT → Codex on your iPhone. Pair once per execution machine.
3. For an existing BB chat, send its next message in BB to connect it to the shared App Server. Compatible new chats join at launch. On your iPhone, choose the paired machine and open the chats you want to continue. More than one chat can run at a time.

The shared App Server keeps each chat's working folder, context, and permissions. Chats with a different process environment, a different BB skill set, or custom launch arguments such as Account Pooler keep their dedicated process. The shared Codex host can also show Codex sessions saved outside BB for the same account.

A BB-managed shared App Server starts with BB thread credentials removed. An existing Codex daemon uses its own launch environment. When starting that daemon from a BB shell, unset `BB_THREAD_TOKEN` for the launch. BB CLI calls made without a thread credential are recorded as ordinary CLI calls.

If you change a chat's working folder or permissions while another client holds it open, Codex may keep the previous settings. The plugin turns off the shared remote connection if it detects that conflict. Close the other client and reopen the chat.

Turn off **Remote Control** in the phone menu to disconnect the device. Both chats can keep running in BB. Use **New pairing code** to add another device.

The host needs a Codex ChatGPT login with Remote Control available. Use `bb codex-remote status <thread-id>` to inspect access and `bb codex-remote off <thread-id>` to turn it off.

A Codex issue can leave chats out of Recents on iPhone. Open a paired chat with its `codex://threads/<codex-thread-id>` link.

On BB 0.52, the reply can appear in the BB timeline without the prompt sent from your iPhone. The prompt stays visible in Codex. See [BB issue #9204](https://github.com/get-bb/bb/issues/9204).

## Use an existing Codex daemon

Open the phone menu, select **Settings**, and turn on **Use the existing local Codex daemon**. The setting is off by default. When enabled, it releases BB-managed Remote Control connections and takes precedence over BB's other Remote Control modes. Start and manage the daemon in Codex. Restart idle BB chats to use it. Desktop shares live sessions when it also uses that daemon. Its private stdio server is accessible only to Desktop.

The daemon supplies its signed-in account, process configuration, environment, and native skills. BB keeps each chat's working folder, permissions, and per-thread configuration. The Codex daemon applies skill roots globally, so this mode uses the roots already configured in Codex. Account Pooler, custom launchers, and incompatible launch settings use dedicated processes. If BB cannot connect to the daemon, it starts a dedicated process with automatic Remote Control startup disabled.

BB attaches through the same user's private Unix socket. The default socket alias is `~/.codex/app-server-control/app-server-control.sock`. Check daemon status in the phone menu or with `bb codex-remote status <thread-id>`. Manage pairing and access in Codex.

If another client holds a chat with older permissions or a different working folder, BB rejects the resume. Close the other client and reopen the chat. Turning off this BB setting stops new BB connections to the daemon. Other clients can continue their sessions.

## Recover a message when another client holds the chat

Codex Desktop can keep a session open even when no answer is running. If BB reports `already has an active writer`, choose how to retry the undelivered message.

- To keep the original session, close the other client and select **Resend**.
- To keep working in the same BB chat while Desktop stays open, select **Retry with copy if busy** or run `bb codex-remote recover <thread-id>`. BB tries the original session first. If Codex still reports the same writer conflict, the plugin forks its saved history and BB sends the rejected message to the copy.

The original stays in Codex. The two sessions share the working folder, but later messages do not sync. Avoid making simultaneous changes to the same files.

Recovery applies to an immediate retry through a compatible shared App Server or the existing daemon. If BB queues the retry or falls back to a dedicated process, it retries normally. The permission to copy never carries over to another message.

## Local development

Run `npm ci`, `npm run typecheck`, `bb plugin build`, and `npm test`. Install this checkout with `bb plugin install .`.
