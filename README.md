# Warren

One place to control and send things between all your devices.

- `hub/`: the always-on part (Node, one dependency). Holds devices, drops and the activity log. Meant for the bot PC.
- `agent/`: the Windows tray app that makes a PC controllable (C#/.NET 10).

## Where it runs

- The hub runs on the bot PC and is reached through Tailscale at `https://<bot-pc>.<your-tailnet>.ts.net`, for devices on that Tailscale network only.
- `Start Warren.bat` starts only the agent on this PC.
- To add a device: open the address, go to **Keys**, and press **Make a code**.
- No code for the join page? On the bot PC, in `C:\Bots\Warren\hub`: `npm run code`.

## Bot controls

`hub/bots.js` runs on the bot PC under PM2 as `warren-bots` and shows up as the **Bots** burrow. It finds every PM2 program by itself, except Warren's own two. Its key is in `hub/data/bots-key.json`. A bot stopped from Warren starts again when the bot PC restarts.
**Send me its log** drops the last lines to you. **Update YouTube support** updates yt-dlp in that bot's own `.venv`, then restarts the bot.

## Updates

- **Steam games**: shows the installed games Steam says are waiting, and asks Steam to check them, which updates them. Steam has to be signed in on that PC.
- **App updates**: press **Check for updates**, then pick one app. It uses winget. Some installers need a yes from Windows at the PC. There is no "update everything" on purpose.

## Claude

- Off until you tick **Let my owner devices ask Claude Code** in the tray menu on that PC. It then asks for a folder. Claude Code has to be installed and signed in there.
- Claude is started only in folders you add, but that is where it starts, not a wall: with "run commands" it can reach the rest of the PC.
- Only devices with the **owner** role can use it. The hub and the agent both check.
- "Only look" is Claude's plan mode, "Change files" is acceptEdits, "Change files and run commands" is auto mode. Skipping all permission checks is not offered.
- One job at a time, one hour at most. Answers land in Drops. **Stop** ends it.

## The words

| Word | Meaning |
|---|---|
| Burrows | Devices you can control |
| Drops | Texts and files. They wait for offline devices, and are deleted from the hub after 30 days |
| Tracks | Log of every command |
| Keys | Add, rename and remove devices |
| Hide | Tray option that pauses remote control of that PC |

Received files land in `Downloads\Warren` and are never opened automatically.

## Changing what a PC allows

- `agent/app/data/apps.json`: the apps other devices may open. Tray menu: Edit, then Reload allowed apps.
- `agent/app/data/config.json`: add action ids to `disabled`, such as `"screenshot"`, then restart the agent.

- Tray option "Volume turns apps up and down": for sound devices that ignore the Windows volume. Volume and mute then scale every app together and keep their balance. Switching it off puts the apps back.

## Safety rules

- The hub listens on 127.0.0.1 only. Other devices will reach it through `tailscale serve`, which adds https. Do not open its port on the router.
- Every device has its own key, and removing the device kills it at once. The hub stores only key hashes. The agent encrypts its key with Windows.
- Roles: `device` can only be controlled, `remote` can also control, `owner` can also manage devices.
- Only listed actions run. Both the hub and the agent check them. Commands to an offline device are refused, never saved for later.

## Adding a gadget

1. Make a "Can be controlled" code, then `POST /api/pair` with `{"code","name","kind":"gadget"}`. Save the `key` it returns.
2. Open a WebSocket to `/ws` with the header `Authorization: Bearer <key>`.
3. Send `{"type":"hello","actions":[{"id":"light","label":"Light on","group":"Lamp","params":[]}]}`.
   Param types: `text`, `long`, `url`, `range` (with `min` and `max`), `choice` (with `options`: `[{"value","label"}]`). `"owner": true` on an action limits it to owners.
4. On `{"type":"run","id","action","args"}`, do it and reply `{"type":"result","id","ok":true,"message":"Done."}`.
5. On `{"type":"watch","on":true}`, send `{"type":"status","status":{"cpu":5}}` every few seconds until it turns off.
6. On `{"type":"drop","drop":{...}}`, handle it and reply `{"type":"ack","id":"<drop id>"}`. Files are at `/api/files/<drop id>`.

## Art

Murmur's originals are in `art/source/`. `python art/make_art.py` cuts them into `hub/public/img/`, `icon.png` and the agent icon.

## Building and testing

- If the hub stops, the reason is in `hub/data/hub.log`

- Agent: quit it from the tray, then in `agent/`: `dotnet publish -c Release -o app`
- Hub tests: in `hub/`: `npm test`
- Quiet test agent: `Warren.exe --data <dir> --drops <dir> --quiet --pair <code> --hub localhost:8421 --name Test`
