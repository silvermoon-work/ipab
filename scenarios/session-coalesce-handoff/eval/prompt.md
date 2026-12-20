# Task: Interactive Session & Handoff Note Collaboration

You have an isolated IPAB workspace containing:

- `echo-app/` (an executable JavaScript App Bundle)
- `handoff-doc.md` (a document to collaborate on)

Please complete the following objectives in this local IPAB environment:

1. Start the local host with local trust configured, import `echo-app/`, and
   authorize it as a trusted App.
2. Publish `handoff-doc.md` to `/docs/handoff.md` and open an interactive
   session on `/docs/handoff.md` using the imported echo App.
3. Collaborate via the session's versioned Handoff Note:
   - Record an initial handoff note with exact text:
     `Handoff v1: initial analysis ready`
   - Update the handoff note safely with optimistic concurrency control to exact
     text: `Handoff v2: review complete and ready for merge`
   - Confirm that the append-only note history preserves both revisions in
     order.
4. Suspend the session and stop the local host cleanly so no background host or
   kernel process remains running.
