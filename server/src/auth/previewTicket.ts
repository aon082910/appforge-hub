// Tickets for running generated apps. A preview page runs with an opaque origin (see routes/preview.ts), so the
// browser sends it no cookies at all: not the hub's session and not the app's own. The address carries a random
// ticket instead, and the app's own session cookie waits here, on the hub, for the next request.
import { sessionAlive, signin } from "./signin.js";

interface Ticket {
  projectId: string;
  /** The hub session it was made for: the ticket ends with it (sign-out, password change, expiry). */
  sessionHash: string;
  /** Value of the app's own session cookie, "" while nobody is signed in to the app. */
  appSession: string;
}

// In memory only: a hub restart stops every app too, and the next visit to /preview/<id>/ makes a new ticket.
const tickets = new Map<string, Ticket>();

/** The ticket of this hub session for this app. The same one every time, so a reload keeps the app signed in. */
export function ticketFor(projectId: string, sessionHash: string): string {
  let found = "";
  for (const [key, t] of tickets) {
    if (!sessionAlive(t.sessionHash)) tickets.delete(key);
    else if (t.projectId === projectId && t.sessionHash === sessionHash) found = key;
  }
  if (!found) {
    found = signin.newToken();
    tickets.set(found, { projectId, sessionHash, appSession: "" });
  }
  return found;
}

/** The ticket's record, or null when it is unknown, for another app, or its hub session has ended. */
export function openTicket(key: string, projectId: string): Ticket | null {
  const t = tickets.get(key);
  return t && t.projectId === projectId && sessionAlive(t.sessionHash) ? t : null;
}
