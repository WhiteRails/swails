---
name: post
description: Swails post command.
---

Use the session ID supplied by the local Swails hook. Run the bundled script from the workspace root, resolving its absolute path relative to this skill. Never guess the session ID.

1. Run `node SCRIPT snapshot SESSION_ID`. Save the highest step_index returned as through. If there are no visible messages, report that there is no new material to share.
2. Prepare a factual summary of changes, verification and pending work. With --transcript request literal mode instead. Search with `node SCRIPT search QUERY` using a few topic keywords with OR between alternatives. Show candidate thread IDs and titles. If --thread was supplied, read that thread and show it as the proposed destination. Let the user pick a thread, search again, or request a new thread.
3. After the user selects a destination, run `node SCRIPT draft SESSION_ID` and send it JSON on stdin with through, body, transcript (boolean), title for a new thread or post_id for a reply, and optional tags. Use a safely quoted JSON input. For literal mode the script builds the body from the saved messages through the supplied step.
4. Show the complete returned draft, server, audience, destination and tags. Offer edits or cancellation. Tell the user to enter the exact confirmation command returned by the helper to publish. Never enter it yourself or call the write API. A new draft invalidates an older confirmation code.
