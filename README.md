# Flexi AI Discord Bot + Dashboard

A starter Discord bot with:
- `/ask` powered by Gemini API
- An owner-password-protected web dashboard
- Ready-made response commands
- Custom JavaScript command handlers
- Add/edit/delete and Discord slash-command registration

## Requirements
- Node.js 20+
- A Discord application/bot
- A Gemini API key (optional if you only want custom commands)
- A hosting provider that runs a persistent Node.js process

## Run locally
1. Copy `.env.example` to `.env`.
2. Fill in `DISCORD_TOKEN`, `CLIENT_ID`, and a long `DASHBOARD_PASSWORD`.
3. Add `GEMINI_API_KEY` if you want `/ask`.
4. Run `npm install`, then `npm start`.
5. Open `http://localhost:3000`.

## Hosting
Upload the project to a private GitHub repository. In your Node.js host, connect the repository, set the start command to `npm start`, and add the environment variables from `.env.example` in the host's Environment Variables/Secrets page. Do not commit `.env`.

The dashboard is served on the same port as the bot. Open the public HTTPS URL provided by your host. Add the dashboard password in the page.

## Discord setup
In Discord Developer Portal:
- Create an application and add a bot.
- Copy the bot token into `DISCORD_TOKEN`.
- Copy the Application ID into `CLIENT_ID`.
- Invite it using OAuth2 URL Generator with `bot` and `applications.commands` scopes.
- Grant View Channels and Send Messages permissions.

## Dashboard commands
- Choose `Ready-made response` to make a command that replies with saved text.
- Choose `Custom JavaScript code` to write a handler body. It receives `input.user` and must `return` a string. Example:

```js
return "Hello " + input.user + "!";
```

## Security warning
The custom-code feature is intended only for a trusted, private owner dashboard. JavaScript VM restrictions are not a complete security boundary. Do not expose the dashboard to untrusted users, do not share the dashboard password, and do not put secrets in custom code. For a public multi-user dashboard, remove arbitrary code execution and use predefined actions instead.

## Free-tier notes
GitHub stores code but does not host a bot continuously. Free hosting providers may sleep, impose usage limits, or require periodic renewals. Gemini free-tier usage is limited and may change. $0 operation and 24/7 uptime are not guaranteed.
