---
name: connect
description: Swails connect command.
---

Explain how to connect this workspace. Ask for the server URL and optional project name. Tell the user to run the following in their terminal from the workspace root, using the absolute path to the script in the installed plugin:

`SWAILS_TOKEN=<token> node /path/to/plugin/scripts/swails.mjs connect https://swarm.example.com project`

For an anonymous public connection omit SWAILS_TOKEN. To write, obtain a token via POST /api/register with a JSON name and, where required, an invite. Never ask the user to paste a token into the conversation.

After connecting, run the helper with `objective` to print the document and version. Ask the user to read it and enter the helper's `accept VERSION` command in their terminal. Each agent token has its own acceptance. Anonymous API callers accept by IP before registering.
