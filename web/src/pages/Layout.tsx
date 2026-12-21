import { NavLink, Outlet } from "react-router-dom";
import { api } from "../lib/api";

export function Layout() {
  return (
    <div className="flex h-dvh flex-col bg-page text-ink md:flex-row">
      <aside className="flex items-center gap-3 border-b border-line bg-side px-3 py-2 md:w-52 md:flex-col md:items-stretch md:gap-0 md:border-r md:border-b-0 md:p-3">
        <h1 className="text-sm font-semibold whitespace-nowrap md:mb-5 md:px-3 md:pt-1 md:text-lg">AppForge Hub</h1>
        <nav className="flex gap-1 text-sm md:flex-col">
          <NavLink
            to="/"
            end
            className={({ isActive }) =>
              `rounded-lg px-3 py-1.5 ${isActive ? "bg-raised font-medium text-ink" : "text-mute hover:bg-raised hover:text-ink"}`
            }
          >
            Projects
          </NavLink>
          <NavLink
            to="/settings"
            className={({ isActive }) =>
              `rounded-lg px-3 py-1.5 ${isActive ? "bg-raised font-medium text-ink" : "text-mute hover:bg-raised hover:text-ink"}`
            }
          >
            Settings
          </NavLink>
        </nav>
        <div className="ml-auto md:mt-auto md:ml-0">
          <button
            className="w-full rounded-lg px-3 py-1.5 text-left text-sm whitespace-nowrap text-mute hover:bg-raised hover:text-ink"
            onClick={() => api.logout().then(() => location.reload())}
          >
            Sign out
          </button>
        </div>
      </aside>
      <main className="min-h-0 min-w-0 flex-1 overflow-auto">
        <Outlet />
      </main>
    </div>
  );
}
