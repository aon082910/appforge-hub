import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { api, type Project } from "../lib/api";

export function ProjectsPage() {
  const [projects, setProjects] = useState<Project[]>([]);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const navigate = useNavigate();

  useEffect(() => {
    refresh();
  }, []);

  async function refresh() {
    setProjects(await api.listProjects());
  }

  async function create(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setCreating(true);
    setError("");
    try {
      const { id } = await api.createProject(name.trim(), description.trim());
      navigate(`/projects/${id}`);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setCreating(false);
    }
  }

  async function remove(id: string) {
    if (!confirm("Delete this app? This removes its files and database.")) return;
    await api.deleteProject(id);
    refresh();
  }

  return (
    <div className="mx-auto max-w-3xl px-4 py-10 md:px-8 md:py-16">
      <h2 className="mb-6 text-center text-3xl font-semibold tracking-tight md:text-4xl">What do you want to build?</h2>
      <form onSubmit={create} className="mb-14 rounded-3xl bg-panel p-3 shadow-prompt">
        <input
          aria-label="App name"
          className="w-full rounded-xl bg-transparent px-3 py-2 text-lg font-medium placeholder:text-mute"
          placeholder="App name (e.g. Household Chore Tracker)"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <textarea
          aria-label="What should it do?"
          className="w-full resize-none rounded-xl bg-transparent px-3 py-2 placeholder:text-mute"
          placeholder="Optional: what should it do? You can also describe this in chat after creating it."
          rows={3}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
        {error && <p className="px-3 pb-2 text-sm text-bad">{error}</p>}
        <div className="flex justify-end">
          <button
            disabled={creating}
            className="rounded-full bg-cta px-5 py-2 text-sm font-medium text-cta-ink hover:bg-cta-hover disabled:opacity-50"
          >
            {creating ? "Creating…" : "Create app"}
          </button>
        </div>
      </form>

      <h2 className="mb-4 text-lg font-semibold">Your apps</h2>
      <div className="grid gap-4 sm:grid-cols-2">
        {projects.length === 0 && <p className="text-mute">No apps yet.</p>}
        {projects.map((p) => (
          <div
            key={p.id}
            className="flex flex-col rounded-2xl border border-line bg-panel transition-shadow hover:shadow-prompt"
          >
            <button className="flex-1 rounded-2xl p-5 pb-2 text-left" onClick={() => navigate(`/projects/${p.id}`)}>
              <div className="font-medium break-words">{p.name}</div>
              <div className="mt-1 text-sm text-mute">
                {p.status}
                {p.running && <span className="ml-2 text-ok">● running</span>}
              </div>
            </button>
            <button className="mx-3 mb-3 self-end rounded-lg px-2 py-1 text-sm text-mute hover:bg-bad-soft hover:text-bad" onClick={() => remove(p.id)}>
              Delete
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}
