import { useEffect, useState } from "react";
import { api } from "../lib/api";
import { SecurityPanel } from "./SecurityPanel";

const PROVIDERS = [
  { value: "none", label: "None (disabled)" },
  { value: "anthropic", label: "Anthropic (Claude API)" },
  { value: "openai", label: "OpenAI API" },
  { value: "openai_compatible", label: "Custom OpenAI-compatible endpoint" },
  { value: "ollama", label: "Local: Ollama" },
  { value: "llamacpp", label: "Local: llama.cpp server" },
];

const NEEDS_KEY = new Set(["anthropic", "openai", "openai_compatible"]);
const NEEDS_BASE_URL = new Set(["openai_compatible", "ollama", "llamacpp"]);

export function SettingsPage() {
  const [provider, setProvider] = useState("none");
  const [apiKey, setApiKey] = useState("");
  const [apiKeySet, setApiKeySet] = useState(false);
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; reply?: string; error?: string } | null>(null);

  useEffect(() => {
    api.getSettings().then((s) => {
      setProvider(s.provider);
      setBaseUrl(s.baseUrl);
      setModel(s.model);
      setApiKeySet(s.apiKeySet);
    });
  }, []);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    setSaved(false);
    try {
      await api.saveSettings({
        ai_provider: provider,
        ai_api_key: apiKey,
        ai_base_url: baseUrl,
        ai_model: model,
      });
      setSaved(true);
      setApiKey("");
      if (apiKey) setApiKeySet(true);
    } catch (err: any) {
      setError(err.message);
    }
  }

  async function testConnection() {
    setTesting(true);
    setTestResult(null);
    try {
      const result = await api.testSettings({
        ai_provider: provider,
        ai_api_key: apiKey,
        ai_base_url: baseUrl,
        ai_model: model,
      });
      setTestResult(result);
    } catch (err: any) {
      setTestResult({ ok: false, error: err.message });
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="mx-auto max-w-xl p-8">
      <h2 className="mb-4 text-xl font-semibold">AI provider</h2>
      <p className="mb-6 text-sm text-mute">
        Choose a cloud API for the best results, or point at a local model for fully offline use. Ollama and
        llama.cpp are used through their OpenAI-compatible endpoints.
      </p>
      <form onSubmit={save} className="space-y-4 rounded-2xl border border-line bg-panel p-5 shadow-prompt">
        <div>
          <label className="mb-1 block text-sm text-mute">Provider</label>
          <select
            className="w-full rounded-lg border border-control bg-field px-3 py-2 text-ink"
            value={provider}
            onChange={(e) => setProvider(e.target.value)}
          >
            {PROVIDERS.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </select>
        </div>

        {NEEDS_KEY.has(provider) && (
          <div>
            <label className="mb-1 block text-sm text-mute">
              API key {apiKeySet && <span className="text-ok">(already set — leave blank to keep)</span>}
            </label>
            <input
              type="password"
              className="w-full rounded-lg border border-control bg-field px-3 py-2 text-ink"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={apiKeySet ? "••••••••" : "sk-…"}
            />
          </div>
        )}

        {NEEDS_BASE_URL.has(provider) && (
          <div>
            <label className="mb-1 block text-sm text-mute">
              Base URL
              {provider === "ollama" && " (e.g. http://ollama:11434 or http://192.168.1.50:11434)"}
              {provider === "llamacpp" && " (e.g. http://llamacpp:8080)"}
            </label>
            <input
              className="w-full rounded-lg border border-control bg-field px-3 py-2 text-ink"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder={
                provider === "ollama"
                  ? "http://ollama:11434"
                  : provider === "llamacpp"
                    ? "http://llamacpp:8080"
                    : "https://api.example.com/v1"
              }
            />
          </div>
        )}

        {provider !== "none" && (
          <div>
            <label className="mb-1 block text-sm text-mute">Model</label>
            <input
              className="w-full rounded-lg border border-control bg-field px-3 py-2 text-ink"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              placeholder={
                provider === "anthropic"
                  ? "claude-sonnet-5"
                  : provider === "openai"
                    ? "gpt-4o"
                    : provider === "ollama"
                      ? "llama3.1"
                      : "model name"
              }
            />
          </div>
        )}

        {error && <p className="text-sm text-bad">{error}</p>}
        {saved && <p className="text-sm text-ok">Saved.</p>}
        {testResult &&
          (testResult.ok ? (
            <p className="text-sm text-ok">
              Connected — model replied: <span className="font-mono">{testResult.reply}</span>
            </p>
          ) : (
            <p className="text-sm text-bad">Connection failed: {testResult.error}</p>
          ))}
        <div className="flex gap-2">
          <button className="rounded-lg bg-cta px-4 py-2 font-medium text-cta-ink hover:bg-cta-hover">
            Save
          </button>
          <button
            type="button"
            onClick={testConnection}
            disabled={testing || provider === "none"}
            className="rounded-lg border border-line bg-panel px-4 py-2 font-medium text-ink hover:bg-raised disabled:opacity-50"
          >
            {testing ? "Testing…" : "Test Connection"}
          </button>
        </div>
      </form>
      <div className="-mx-8 pt-8">
        <SecurityPanel />
      </div>
    </div>
  );
}
