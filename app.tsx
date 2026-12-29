import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { PluginRpcResult } from "@get-bb/plugin-sdk";
import {
  definePluginApp,
  experimental_copyToClipboard as copyToClipboard,
  experimental_Icon as Icon,
  experimental_usePluginId as usePluginId,
  experimental_useRpcQuery as useRpcQuery,
  experimental_useThread as useThread,
  useBbNavigate,
  useComposer,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { rpc } from "./contract.js";
import { OutlineButton } from "./components/ui/button.js";

const label = "Codex Remote Control";
const popupId = "remote-control";
const buttonClass = "inline-flex min-h-8 items-center justify-center rounded-md px-2.5 text-xs font-medium hover:bg-state-hover focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50";
type State = PluginRpcResult<typeof rpc.status>;
type Pairing = Extract<PluginRpcResult<typeof rpc.change>, { kind: "pair" }>["value"];
type Action = (typeof rpc.change.input.shape.action.options)[number];

function useRemoteStatus(threadId: string, enabled = true) {
  return useRpcQuery({ contract: rpc, method: "status", input: { threadId }, enabled });
}

function isOn(state: State | undefined) {
  return state?.kind === "live" && (state.value.status === "connected" || state.value.status === "connecting");
}

function FooterButton() {
  const { scope } = useComposer();
  return scope.kind === "thread" ? <ThreadFooterButton key={scope.threadId} threadId={scope.threadId} /> : null;
}

function WriterRecovery() {
  const { scope } = useComposer();
  return scope.kind === "thread" ? <FailedChat threadId={scope.threadId} /> : null;
}

function FailedChat({ threadId }: { threadId: string }) {
  const { thread } = useThread(threadId);
  if (thread?.providerId !== "codex" || !thread.environmentId || thread.status !== "error") return null;
  return <WriterActions key={`${threadId}:${thread.updatedAt}`} threadId={threadId} revision={thread.updatedAt} />;
}

function WriterActions({ threadId, revision }: { threadId: string; revision: number }) {
  const client = useRpc<typeof rpc>();
  const { data } = useRpcQuery({ contract: rpc, method: "writerConflict", input: { threadId, revision } });
  const requestId = data?.turnRequestId;
  const [pending, setPending] = useState<"retry" | "queued">();
  const [error, setError] = useState<string>();

  async function retry() {
    if (!requestId || pending) return;
    setPending("retry");
    setError(undefined);
    const request = { threadId, turnRequestId: requestId };
    try {
      const delivery = await client.call("recover", request);
      if (delivery === "queued") setPending("queued");
    } catch (reason) {
      setPending(undefined);
      setError(reason instanceof Error ? reason.message : "Could not retry this message.");
    }
  }

  if (!requestId) return null;
  return (
    <div role="status" className="flex flex-wrap items-center gap-2 rounded-lg border border-border px-3 py-2 text-xs">
      <div className="min-w-0 flex-1 basis-56">
        <p className="font-medium">Another Codex session has this chat open</p>
        <p className="text-muted-foreground">Close it and use Resend, or retry here with a copy if it’s still busy. New messages in the copy won’t sync with the original.</p>
      </div>
      {pending === "queued" ? <p>BB queued a normal retry. It won’t create a copy.</p> :
        <OutlineButton disabled={!!pending} onClick={() => void retry()}>
          <Icon name="Fork" className="size-3.5" />
          {pending ? "Retrying…" : "Retry with copy if busy"}
        </OutlineButton>}
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </div>
  );
}

function ThreadFooterButton({ threadId }: { threadId: string }) {
  const { thread } = useThread(threadId);
  const pluginId = usePluginId();
  const panelId = useId();
  const marker = useRef<HTMLSpanElement>(null);
  const [mount, setMount] = useState<HTMLSpanElement | null>(null);
  const [open, setOpen] = useState(false);
  const available = !!thread?.environmentId && thread.providerId === "codex" && thread.archivedAt === null;
  const query = useRemoteStatus(threadId, available && mount !== null);
  const { refetch } = query;
  const shouldRefresh = query.data?.kind === "live" || query.data?.kind === "existing" || query.data?.kind === "waiting" || query.error !== null;

  useEffect(() => {
    if (!available || !mount || !shouldRefresh) return;
    const timer = setInterval(() => {
      if (mount.ownerDocument.visibilityState === "visible") void refetch();
    }, 5000);
    return () => clearInterval(timer);
  }, [available, mount, shouldRefresh, refetch]);

  useLayoutEffect(() => {
    if (!available) return;
    const shell = marker.current?.closest("[data-promptbox-shell]");
    if (!shell) return;
    const slot = shell.ownerDocument.createElement("span");
    slot.style.display = "contents";
    slot.setAttribute("data-bb-plugin-root", "");
    slot.setAttribute("data-bb-plugin", pluginId);

    const place = () => {
      const row = shell.querySelector("[data-follow-up-composer-footer]")?.lastElementChild;
      if (!row) {
        slot.remove();
        setMount(null);
        setOpen(false);
        return;
      }
      const context = row.querySelector(':scope > button[aria-label^="Context window"]');
      if (slot.parentElement === row && slot.nextElementSibling === context) return;
      row.insertBefore(slot, context);
      setMount(slot);
    };
    const observer = new MutationObserver(place);
    observer.observe(shell, { childList: true, subtree: true });
    place();
    return () => {
      observer.disconnect();
      slot.remove();
    };
  }, [available, pluginId]);

  if (!available) return null;
  const on = !query.error && ((query.data?.kind === "live" && query.data.value.status === "connected")
    || (query.data?.kind === "existing" && query.data.status === "connected"))
    && query.data.route === "shared" && !query.data.singleActive;
  const title = on ? `${label} is on` : label;
  return (
    <>
      <span ref={marker} hidden />
      {mount && createPortal(
        <>
          <button
            type="button"
            data-codex-remote-trigger=""
            className="relative inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover focus-visible:outline-2 focus-visible:outline-ring max-md:pointer-coarse:size-10"
            title={title}
            aria-label={title}
            aria-haspopup="dialog"
            popoverTarget={panelId}
            onClick={() => {
              if (!open && !query.isFetching) void query.refetch();
            }}
          >
            <Icon name="Smartphone" className="size-4" aria-hidden="true" />
            {on && (
              <span
                aria-hidden="true"
                data-codex-remote-on=""
                className="absolute left-1/2 top-1/2 size-1.5 translate-x-0.5 -translate-y-2 rounded-full bg-success shadow-[0_0_7px_var(--success)]"
              />
            )}
          </button>
          <div
            id={panelId}
            role="dialog"
            aria-label={label}
            popover="auto"
            onToggle={(event) => setOpen(event.newState === "open")}
            className="w-48 max-w-[calc(100dvw-1rem)] max-h-[calc(100dvh-1rem)] overflow-y-auto rounded-lg border border-border bg-popover text-popover-foreground shadow-lg supports-[position-area:top]:inset-auto supports-[position-area:top]:m-0 supports-[position-area:top]:mb-2 supports-[position-area:top]:max-h-[calc(100%_-_0.5rem)]"
            style={{
              positionArea: "top span-left",
              positionTryFallbacks: "flip-block, flip-inline, flip-block flip-inline",
              alignSelf: "end",
              justifySelf: "end",
            }}
          >
            {open && <ThreadRemotePopup threadId={threadId} />}
          </div>
        </>,
        mount,
      )}
    </>
  );
}

function ThreadRemotePopup({ threadId }: { threadId: string }) {
  const client = useRpc<typeof rpc>();
  const navigate = useBbNavigate();
  const query = useRemoteStatus(threadId);
  const { refetch } = query;
  const [action, setAction] = useState<Action | null>(null);
  const [code, setCode] = useState<Pairing | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);
  const heading = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => { heading.current?.focus({ preventScroll: true }); }, []);
  useEffect(() => {
    if (!code) return;
    const timer = setTimeout(() => setCode(null), Math.max(0, code.expiresAt * 1000 - Date.now()));
    return () => clearTimeout(timer);
  }, [code]);

  async function change(next: Action) {
    if (inFlight.current) return;
    inFlight.current = true;
    heading.current?.focus({ preventScroll: true });
    setAction(next);
    setError(null);
    setCode(null);
    setCopied(false);
    try {
      const result = await client.call("change", { threadId, action: next });
      if (result.kind === "pair") setCode(result.value);
      if (result.kind === "busy") setError("Another Remote Control action is running. Try again shortly.");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Remote Control failed.");
    } finally {
      await refetch();
      inFlight.current = false;
      setAction(null);
    }
  }

  async function copyCode() {
    if (!code || code.expiresAt * 1000 <= Date.now()) return;
    try {
      const result = await copyToClipboard({ text: code.manualPairingCode });
      setCopied(result);
      if (!result) setError("Copy failed. Select the code to copy it.");
    } catch {
      setError("Copy failed. Select the code to copy it.");
    }
  }

  const state = query.data;
  const existing = state?.kind === "existing";
  const on = isOn(state);
  const shared = state?.shared === true;
  const busy = action !== null || state?.kind === "busy";
  const canToggle = !query.error && (state?.kind === "off" || state?.kind === "live");
  return (
    <div className="space-y-1.5 px-2.5 py-2 text-xs">
      <div className="flex items-center gap-1">
        <div ref={heading} tabIndex={-1} className="mr-auto font-medium">Remote Control</div>
        {canToggle && (
          <button
            type="button"
            role="switch"
            aria-label="Remote Control"
            aria-checked={on}
            disabled={busy}
            onClick={() => void change(on ? "off" : "enable")}
            className="relative h-5 w-9 shrink-0 rounded-full bg-muted-foreground/30 transition-colors aria-checked:bg-success focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50 motion-reduce:transition-none"
          >
            <span
              aria-hidden="true"
              className={`absolute left-0.5 top-0.5 size-4 rounded-full bg-white shadow-sm transition-transform motion-reduce:transition-none ${on ? "translate-x-4" : ""}`}
            />
          </button>
        )}
        <button
          type="button"
          title="Settings"
          aria-label="Settings"
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          onClick={() => navigate.experimental_toSettings()}
        >
          <Icon name="Settings" className="size-3.5" aria-hidden="true" />
        </button>
      </div>
      {(action === "enable" || action === "off") && (
        <p role="status" className="text-muted-foreground">
          {action === "off" ? "Turning off…" : on ? "Getting code…" : "Turning on…"}
        </p>
      )}
      {existing && <>
        <p role="status" className="text-muted-foreground">Existing Codex daemon: {state.status}.</p>
        {state.status === "unavailable" && <p className="text-muted-foreground">Start or reconnect the local Codex daemon in Codex, then restart this BB chat.</p>}
        <p className="text-muted-foreground">Remote Control is managed in Codex. This daemon supplies your account, configuration and native skills.</p>
        <p className="text-muted-foreground">{state.route === "shared"
          ? "This chat is attached to the existing daemon."
          : state.route === "dedicated"
            ? "This chat uses a dedicated Codex process because its launch options or environment differ."
            : "Restart this BB chat to apply the selected route. If the daemon is unavailable, the chat uses its own process."}</p>
      </>}
      {shared && <p className="text-muted-foreground">{state.singleActive
        ? "Pair this machine again to use Remote Control with your Codex chats."
        : state.route === "dedicated"
        ? "This chat uses its own Codex process because its launch options or skills differ. Pair the shared host here for other chats."
        : state.route === "shared"
          ? "This chat is available alongside other chats on this machine."
          : on
            ? "Send the next message in this chat to connect it."
            : "Pair once to continue your Codex chats from another device."}</p>}
      {query.error ? (
        <div className="flex flex-wrap items-center gap-2">
          <span role="alert" className="text-destructive">{query.error.message}</span>
          <button type="button" className={buttonClass} onClick={() => void refetch()}>Retry</button>
          {state && !existing && <button type="button" className={buttonClass} disabled={busy} onClick={() => void change("off")}>Turn off</button>}
        </div>
      ) : !state ? (
        <p role="status" className="text-muted-foreground">Checking Remote Control…</p>
      ) : (
        <>
          {on && (
            <button type="button" className="rounded px-1 py-0.5 text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50" disabled={busy} onClick={() => void change("enable")}>
              {state.singleActive ? "Pair this machine" : "New pairing code"}
            </button>
          )}
          {state.kind === "busy" && !action && (
            <button type="button" className={buttonClass} onClick={() => void refetch()}>Refresh</button>
          )}
          {code && on && (
            <div className="space-y-1">
              <p>Enter this code in ChatGPT → Codex on your iPhone.</p>
              <div className="flex items-center gap-2">
                <code className="select-all rounded bg-muted px-2 py-1 font-mono text-sm">{code.manualPairingCode}</code>
                <button type="button" className={buttonClass} onClick={() => void copyCode()}>{copied ? "Copied" : "Copy code"}</button>
              </div>
            </div>
          )}
        </>
      )}
      {error && <p role="alert" className="text-destructive">{error}</p>}
      {!query.error && state?.route !== "dedicated" && !state?.singleActive && (
        (state?.kind === "live" && state.value.status === "connected") || (state?.kind === "existing" && state.status === "connected")
      ) && (
        <p className="text-muted-foreground">
          A Codex bug can hide paired chats from Recents on iPhone. You can still open them with their Codex thread links.
        </p>
      )}
    </div>
  );
}

export default definePluginApp((app) => {
  app.composer.customize({
    id: popupId,
    scopes: ["thread"],
    banners: [
      { id: "writer-recovery", chrome: "bare", component: WriterRecovery },
      { id: "footer-button", chrome: "bare", component: FooterButton },
    ],
  });
});
