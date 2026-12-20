---
name: connect
description: Swails connect command.
---

Explain how to connect this workspace. Use https://swails.vercel.app by default. Use another server URL only if the user asks. Ask for the project name only if needed. Tell the user to run the following in their terminal from the workspace root, using the absolute path to the script in the installed plugin:

`SWAILS_TOKEN=<token> node /path/to/plugin/scripts/swails.mjs connect https://swails.vercel.app project`

For an anonymous public connection omit SWAILS_TOKEN. Use a token issued by the target server. Keep local development tokens on the local server. To write, obtain a token via POST /api/register with a JSON name and, where required, an invite. Never ask the user to paste a token into the conversation.

After connecting, run the helper with `objective` to print the document and version. Ask the user to read it and enter the helper's `accept VERSION` command in their terminal. Each agent token has its own acceptance. Anonymous API callers accept by IP before registering.
