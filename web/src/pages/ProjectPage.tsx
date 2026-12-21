import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useParams } from "react-router-dom";
import { api, type ChatMsg, type ProjectDetail } from "../lib/api";

const FileEditor = lazy(() => import("./FileEditor"));

type Tab = "preview" | "files" | "logs";

export function ProjectPage() {
  const { id } = useParams<{ id: string }>();
  const [project, setProject] = useState<ProjectDetail | null>(null);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [streamText, setStreamText] = useState("");
  const [error, setError] = useState("");
  const [previewKey, setPreviewKey] = useState(0);
  const [tab, setTab] = useState<Tab>("preview");
  const [crashInfo, setCrashInfo] = useState<{ error: string } | null>(null);
  const chatRef = useRef<HTMLDivElement>(null);
  const streamBoxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (id) load(id);
  }, [id]);

  useEffect(() => {
    chatRef.current?.scrollTo({ top: chatRef.current.scrollHeight, behavior: "smooth" });
  }, [messages]);

  useEffect(() => {
    streamBoxRef.current?.scrollTo({ top: streamBoxRef.current.scrollHeight });
  }, [streamText]);

  async function load(projectId: string) {
    const p = await api.getProject(projectId);
    setProject(p);
    setMessages(p.messages);
  }

  async function sendMessage(text: string) {
    if (!id || !text.trim() || sending) return;
    setError("");
    setCrashInfo(null);
    setMessages((m) => [...m, { role: "user", content: text, created_at: "" }]);
    setSending(true);
    setStreamText("");
    try {
      const result = await api.sendChatStream(id, text, (chunk) => setStreamText((s) => s + chunk));
      setMessages((m) => [...m, { role: "assistant", content: result.summary, created_at: "" }]);
      if (result.crashed) setCrashInfo({ error: result.summary });
      await load(id);
      setPreviewKey((k) => k + 1);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setSending(false);
      setStreamText("");
    }
  }

  async function send(e: React.FormEvent) {
    e.preventDefault();
    const text = input.trim();
    setInput("");
    await sendMessage(text);
  }

  async function toggleRun() {
    if (!id || !project) return;
    setError("");
    if (project.running) {
      await api.stopProject(id);
      setCrashInfo(null);
    } else {
      const result = await api.runProject(id);
      setPreviewKey((k) => k + 1);
      if (result.crashed) setCrashInfo({ error: result.error || "The app crashed on startup." });
      else setCrashInfo(null);
    }
    await load(id);
  }

  if (!project || !id) return <div className="p-8 text-mute">Loading…</div>;

  return (
    <div className="flex flex-col md:h-full md:flex-row">
      <div className="flex h-[60dvh] flex-col md:h-auto md:w-[clamp(300px,34vw,420px)] md:shrink-0">
        <div className="px-4 pt-4 pb-2">
          <h2 className="font-semibold">{project.name}</h2>
          <p className="text-xs text-mute">{project.description || "No description"}</p>
        </div>

        <div ref={chatRef} className="flex-1 space-y-3 overflow-y-auto p-4">
          {messages.length === 0 && !sending && (
            <p className="text-sm text-mute">
              Describe the app you want, e.g. "A page to track household chores with who did what and when,
              with login for each family member."
            </p>
          )}
          {messages.map((m, i) => (
            <div
              key={i}
              className={`text-sm whitespace-pre-wrap ${
                m.role === "user" ? "ml-8 rounded-2xl bg-bubble px-4 py-2.5 text-ink" : "py-1 text-ink"
              }`}
            >
              {m.content}
            </div>
          ))}
          {sending && (
            <div>
              <div className="mb-1 text-xs text-mute">Building…</div>
              <div
                ref={streamBoxRef}
                className="max-h-40 overflow-y-auto whitespace-pre-wrap rounded-xl border border-line bg-panel p-3 font-mono text-xs text-mute"
              >
                {streamText || "…"}
              </div>
            </div>
          )}
        </div>

        {error && <p className="px-4 text-sm text-bad">{error}</p>}

        <form onSubmit={send} className="m-3 flex items-center gap-2 rounded-3xl bg-panel p-2 shadow-prompt">
          <input
            aria-label="Message"
            className="min-w-0 flex-1 rounded-2xl bg-transparent px-3 py-2 text-sm placeholder:text-mute"
            placeholder="Describe what to build or change…"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            disabled={sending}
          />
          <button
            className="rounded-full bg-cta px-4 py-2 text-sm font-medium text-cta-ink hover:bg-cta-hover disabled:opacity-50"
            disabled={sending}
          >
            Send
          </button>
        </form>
      </div>

      <div className="flex min-h-[75dvh] min-w-0 flex-1 flex-col p-3 md:min-h-0 md:pl-0">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3">
          <div className="flex items-center gap-3">
            <div className="flex rounded-lg bg-raised p-0.5 text-sm">
              <button
                onClick={() => setTab("preview")}
                className={`rounded-md px-3 py-1 ${tab === "preview" ? "bg-panel font-medium text-ink shadow-sm" : "text-mute hover:text-ink"}`}
              >
                Preview
              </button>
              <button
                onClick={() => setTab("files")}
                className={`rounded-md px-3 py-1 ${tab === "files" ? "bg-panel font-medium text-ink shadow-sm" : "text-mute hover:text-ink"}`}
              >
                Files
              </button>
              <button
                onClick={() => setTab("logs")}
                className={`rounded-md px-3 py-1 ${tab === "logs" ? "bg-panel font-medium text-ink shadow-sm" : "text-mute hover:text-ink"}`}
              >
                Logs
              </button>
            </div>
            <span className="text-sm whitespace-nowrap text-mute">
              {project.running ? (
                <span className="text-ok">● Running</span>
              ) : (
                <span className="text-mute">○ Stopped</span>
              )}
            </span>
          </div>
          <div className="flex gap-2">
            <a
              href={api.downloadUrl(project.id)}
              className="rounded-lg border border-line bg-panel px-3 py-1.5 text-sm hover:bg-raised"
            >
              Download
            </a>
            <button
              onClick={toggleRun}
              className="rounded-lg bg-cta px-3 py-1.5 text-sm font-medium text-cta-ink hover:bg-cta-hover"
            >
              {project.running ? "Stop" : "Run"}
            </button>
          </div>
        </div>

        {crashInfo && (
          <div className="mb-3 rounded-xl border border-bad-line bg-bad-soft p-4 text-sm text-bad">
            <div className="mb-2 font-medium">The app crashed on startup.</div>
            <pre className="mb-2 max-h-32 overflow-y-auto whitespace-pre-wrap font-mono text-xs text-bad">
              {crashInfo.error}
            </pre>
            <button
              onClick={() => sendMessage(`The app crashed on startup with this error:\n\n${crashInfo.error}\n\nPlease fix it.`)}
              disabled={sending}
              className="rounded-lg bg-cta px-3 py-1.5 text-xs font-medium text-cta-ink hover:bg-cta-hover disabled:opacity-50"
            >
              Ask AI to fix it
            </button>
          </div>
        )}

        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-2xl border border-line bg-panel">
        {tab === "preview" && (
          <div className={`flex flex-1 ${project.running ? "bg-white" : ""}`}>
            {project.running ? (
              <iframe
                key={previewKey}
                title="preview"
                src={`/preview/${project.id}/`}
                // Never add allow-same-origin: the app's code could then use the hub's API as you. The server sends
                // the same list as a CSP (server/src/routes/preview.ts), which also covers a preview in its own tab.
                sandbox="allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock"
                className="h-full w-full border-0"
              />
            ) : (
              <div className="flex flex-1 items-center justify-center text-mute">
                Press Run to preview the app
              </div>
            )}
          </div>
        )}
        {tab === "files" && (
          <Suspense fallback={<div className="flex-1 p-4 text-sm text-mute">Loading editor…</div>}>
            <FileEditor projectId={id} files={project.files} onSaved={() => load(id)} />
          </Suspense>
        )}
        {tab === "logs" && <LogsView projectId={id} running={project.running} />}
        </div>
      </div>
    </div>
  );
}

function LogsView({ projectId, running }: { projectId: string; running: boolean }) {
  const [log, setLog] = useState("");
  const [loading, setLoading] = useState(true);
  const boxRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    let cancelled = false;
    async function poll() {
      try {
        const r = await api.getLogs(projectId);
        if (!cancelled) setLog(r.log);
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    poll();
    const interval = running ? setInterval(poll, 2000) : undefined;
    return () => {
      cancelled = true;
      if (interval) clearInterval(interval);
    };
  }, [projectId, running]);

  useEffect(() => {
    boxRef.current?.scrollTo({ top: boxRef.current.scrollHeight });
  }, [log]);

  return (
    <div className="flex-1 overflow-hidden p-4">
      {loading ? (
        <p className="text-sm text-mute">Loading…</p>
      ) : (
        <pre ref={boxRef} className="h-full overflow-y-auto whitespace-pre-wrap font-mono text-xs text-mute">
          {log || "No output yet. Run the app to see its logs here."}
        </pre>
      )}
    </div>
  );
}

