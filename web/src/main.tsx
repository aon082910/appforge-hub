import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'

// The hub has no service worker. Up to 0.5.2 previews ran on this origin, so a generated app could leave one here that
// answers for its preview address from then on.
void navigator.serviceWorker?.getRegistrations().then((all) => all.forEach((r) => void r.unregister()))

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
