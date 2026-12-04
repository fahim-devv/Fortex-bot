require("dotenv").config();

const express = require("express");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const {
  Client,
  GatewayIntentBits,
  REST,
  Routes,
  SlashCommandBuilder,
  PermissionFlagsBits
} = require("discord.js");

const REQUIRED = ["DISCORD_TOKEN", "CLIENT_ID", "DASHBOARD_PASSWORD"];
for (const key of REQUIRED) {
  if (!process.env[key]) {
    console.error(`Missing ${key}. Add it to your hosting environment variables.`);
    process.exit(1);
  }
}

const DATA_DIR = path.join(__dirname, "data");
const COMMANDS_FILE = path.join(DATA_DIR, "commands.json");
const LOG_FILE = path.join(DATA_DIR, "activity.json");
fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(COMMANDS_FILE)) fs.writeFileSync(COMMANDS_FILE, "[]");
if (!fs.existsSync(LOG_FILE)) fs.writeFileSync(LOG_FILE, "[]");

function loadJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, "utf8")); }
  catch { return fallback; }
}

function saveJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

function loadCommands() {
  const value = loadJson(COMMANDS_FILE, []);
  return Array.isArray(value) ? value : [];
}

function saveCommands(commands) {
  saveJson(COMMANDS_FILE, commands);
}

function addLog(entry) {
  const logs = loadJson(LOG_FILE, []);
  logs.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    time: new Date().toISOString(),
    ...entry
  });
  saveJson(LOG_FILE, logs.slice(0, 500));
}

function safeError(error) {
  return String(error?.message || error || "Unknown error").slice(0, 500);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "40kb" }));

const BUILTIN_NAMES = new Set([
  "ask", "ban", "unban", "kick", "timeout", "untimeout",
  "purge", "userinfo", "serverinfo", "ping", "help"
]);

function requireDashboardAuth(req, res, next) {
  const supplied = req.get("x-dashboard-password");
  if (!supplied || supplied !== process.env.DASHBOARD_PASSWORD) {
    return res.status(401).json({ error: "Unauthorized. Check dashboard password." });
  }
  next();
}

app.get("/", (_req, res) => res.type("html").send(DASHBOARD_HTML));

app.get("/api/status", requireDashboardAuth, (_req, res) => {
  res.json({
    botReady: client.isReady(),
    botTag: client.user?.tag || null,
    botAvatar: client.user?.displayAvatarURL({ size: 128 }) || null,
    guildCount: client.guilds.cache.size,
    customCommandCount: loadCommands().length,
    commands: loadCommands()
  });
});

app.get("/api/guilds", requireDashboardAuth, (_req, res) => {
  const guilds = [...client.guilds.cache.values()]
    .map(g => ({
      id: g.id,
      name: g.name,
      memberCount: g.memberCount ?? null,
      ownerId: g.ownerId,
      icon: g.iconURL({ size: 64 })
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
  res.json({ guilds });
});

app.get("/api/logs", requireDashboardAuth, (_req, res) => {
  const logs = loadJson(LOG_FILE, []);
  res.json({ logs: Array.isArray(logs) ? logs.slice(0, 200) : [] });
});

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, botReady: client.isReady(), uptime: Math.floor(process.uptime()) });
});

function validName(name) {
  return typeof name === "string" && /^[a-z0-9_-]{1,32}$/.test(name);
}

function validDescription(description) {
  return typeof description === "string" &&
    description.trim().length >= 1 &&
    description.trim().length <= 100;
}

// Serialize registration requests so one update cannot silently skip another.
let registrationQueue = Promise.resolve();
function registerCommands() {
  registrationQueue = registrationQueue.then(async () => {
    const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN);
    await rest.put(Routes.applicationCommands(process.env.CLIENT_ID), {
      body: buildSlashCommands()
    });
  });
  return registrationQueue;
}

app.post("/api/commands", requireDashboardAuth, async (req, res) => {
  const { name, description, type, response, code } = req.body || {};

  if (!validName(name) || !validDescription(description)) {
    return res.status(400).json({
      error: "Use a lowercase command name (1-32 chars) and description (1-100 chars)."
    });
  }
  if (BUILTIN_NAMES.has(name)) {
    return res.status(400).json({ error: "That name is reserved for a built-in Fortex command." });
  }
  if (!["response", "code"].includes(type)) {
    return res.status(400).json({ error: "Type must be response or code." });
  }
  if (type === "response" &&
      (typeof response !== "string" || !response.trim() || response.length > 1800)) {
    return res.status(400).json({ error: "Response must be 1-1800 characters." });
  }
  if (type === "code" &&
      (typeof code !== "string" || !code.trim() || code.length > 3000)) {
    return res.status(400).json({ error: "Code must be 1-3000 characters." });
  }

  const commands = loadCommands();
  const existing = commands.findIndex(c => c.name === name);
  const previous = existing >= 0 ? commands[existing] : null;
  const item = {
    name,
    description: description.trim(),
    type,
    response: type === "response" ? response.trim() : "",
    code: type === "code" ? code : "",
    createdAt: previous?.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString()
  };

  if (existing >= 0) commands[existing] = item;
  else commands.push(item);
  saveCommands(commands);

  try {
    await registerCommands();
    addLog({
      kind: "dashboard",
      action: existing >= 0 ? "custom-command-updated" : "custom-command-created",
      command: name,
      status: "success"
    });
    res.json({ ok: true, message: "Command saved and registered successfully." });
  } catch (error) {
    // Keep the saved command, but clearly report that Discord registration failed.
    addLog({
      kind: "dashboard",
      action: "command-registration-failed",
      command: name,
      status: "error",
      error: safeError(error)
    });
    res.status(500).json({ error: "Saved locally, but Discord registration failed: " + safeError(error) });
  }
});

app.delete("/api/commands/:name", requireDashboardAuth, async (req, res) => {
  const name = req.params.name;
  const before = loadCommands();
  const commands = before.filter(c => c.name !== name);
  if (commands.length === before.length) {
    return res.status(404).json({ error: "Custom command not found." });
  }
  saveCommands(commands);

  try {
    await registerCommands();
    addLog({ kind: "dashboard", action: "custom-command-deleted", command: name, status: "success" });
    res.json({ ok: true, message: "Command deleted and Discord commands refreshed." });
  } catch (error) {
    addLog({
      kind: "dashboard",
      action: "command-delete-registration-failed",
      command: name,
      status: "error",
      error: safeError(error)
    });
    res.status(500).json({ error: "Deleted locally, but Discord refresh failed: " + safeError(error) });
  }
});

function buildSlashCommands() {
  const commands = [
    new SlashCommandBuilder().setName("ask").setDescription("Ask Fortex AI a question")
      .addStringOption(o => o.setName("question").setDescription("Your question").setRequired(true)),
    new SlashCommandBuilder().setName("ban").setDescription("Ban a member from this server")
      .addUserOption(o => o.setName("user").setDescription("Member to ban").setRequired(true))
      .addStringOption(o => o.setName("reason").setDescription("Reason for the ban").setMaxLength(400)),
    new SlashCommandBuilder().setName("unban").setDescription("Unban a user by Discord ID")
      .addStringOption(o => o.setName("userid").setDescription("User ID to unban").setRequired(true))
      .addStringOption(o => o.setName("reason").setDescription("Reason for the unban").setMaxLength(400)),
    new SlashCommandBuilder().setName("kick").setDescription("Kick a member from this server")
      .addUserOption(o => o.setName("user").setDescription("Member to kick").setRequired(true))
      .addStringOption(o => o.setName("reason").setDescription("Reason for the kick").setMaxLength(400)),
    new SlashCommandBuilder().setName("timeout").setDescription("Timeout a member")
      .addUserOption(o => o.setName("user").setDescription("Member to timeout").setRequired(true))
      .addIntegerOption(o => o.setName("minutes").setDescription("Duration in minutes (1-40320)").setMinValue(1).setMaxValue(40320).setRequired(true))
      .addStringOption(o => o.setName("reason").setDescription("Reason").setMaxLength(400)),
    new SlashCommandBuilder().setName("untimeout").setDescription("Remove a member's timeout")
      .addUserOption(o => o.setName("user").setDescription("Member to untimeout").setRequired(true))
      .addStringOption(o => o.setName("reason").setDescription("Reason").setMaxLength(400)),
    new SlashCommandBuilder().setName("purge").setDescription("Delete recent messages (up to 100)")
      .addIntegerOption(o => o.setName("amount").setDescription("Number of messages (1-100)").setMinValue(1).setMaxValue(100).setRequired(true)),
    new SlashCommandBuilder().setName("userinfo").setDescription("Show information about a server member")
      .addUserOption(o => o.setName("user").setDescription("User to inspect")),
    new SlashCommandBuilder().setName("serverinfo").setDescription("Show information about this server"),
    new SlashCommandBuilder().setName("ping").setDescription("Check Fortex latency"),
    new SlashCommandBuilder().setName("help").setDescription("Show Fortex commands")
  ];

  const custom = loadCommands().map(c => {
    const builder = new SlashCommandBuilder().setName(c.name).setDescription(c.description);
    if (c.type === "code") {
      builder.addStringOption(o => o.setName("text")
        .setDescription("Optional text input").setRequired(false).setMaxLength(1000));
    }
    return builder;
  });
  return [...commands, ...custom].map(c => c.toJSON());
}

async function askGemini(question) {
  if (!process.env.GEMINI_API_KEY) {
    return "AI is not configured. Add GEMINI_API_KEY in your hosting environment.";
  }
  if (typeof fetch !== "function") throw new Error("Node.js 18 or newer is required for Gemini fetch().");

  const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": process.env.GEMINI_API_KEY
    },
    body: JSON.stringify({ contents: [{ parts: [{ text: question }] }] })
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || "Gemini API request failed");
  return (data.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("") ||
    "I couldn't generate a reply.";
}

// Warning: vm is not a hardened security boundary. Only trusted administrators
// should be able to create custom JavaScript commands in this private dashboard.
function runCustomCode(source, input) {
  const sandbox = Object.create(null);
  sandbox.input = Object.freeze({
    user: input.user,
    userId: input.userId,
    text: input.text,
    guildId: input.guildId,
    channelId: input.channelId
  });
  sandbox.result = "";
  const wrapped = `"use strict"; result = (function(input) { ${source}\n})(input);`;
  vm.runInNewContext(wrapped, sandbox, {
    timeout: 500,
    contextCodeGeneration: { strings: false, wasm: false }
  });
  if (typeof sandbox.result !== "string") throw new Error("Your code must return a string.");
  return sandbox.result.slice(0, 1800);
}

function hasPermission(interaction, permission) {
  return Boolean(interaction.memberPermissions?.has(permission));
}
function requireGuild(interaction) {
  return interaction.inGuild() && interaction.guild;
}

async function handleInteraction(interaction) {
  const name = interaction.commandName;
  const guild = interaction.guild;
  const userTag = interaction.user.tag;
  const baseLog = {
    kind: "command",
    command: name,
    user: userTag,
    userId: interaction.user.id,
    guild: guild?.name || "DM",
    guildId: guild?.id || null,
    channelId: interaction.channelId
  };

  await interaction.deferReply({
    ephemeral: ["ban", "unban", "kick", "timeout", "untimeout", "purge"].includes(name)
  });

  try {
    if (name === "ping") {
      addLog({ ...baseLog, status: "success", action: "latency checked" });
      return interaction.editReply(`Pong! 🏓 ${client.ws.ping}ms`);
    }
    if (name === "help") {
      return interaction.editReply([
        "**⚡ Fortex commands**",
        "`/ask` `/ping` `/help`",
        "`/ban` `/unban` `/kick`",
        "`/timeout` `/untimeout` `/purge`",
        "`/userinfo` `/serverinfo`",
        "Custom commands from the dashboard are also available."
      ].join("\n"));
    }
    if (name === "ask") {
      const answer = await askGemini(interaction.options.getString("question", true));
      addLog({ ...baseLog, status: "success", result: "AI reply generated" });
      return interaction.editReply(answer.slice(0, 1900));
    }
    if (name === "ban") {
      if (!requireGuild(interaction)) return interaction.editReply("This command only works in a server.");
      if (!hasPermission(interaction, PermissionFlagsBits.BanMembers)) return interaction.editReply("You need the **Ban Members** permission.");
      const target = interaction.options.getUser("user", true);
      const reason = interaction.options.getString("reason") || `Banned by ${userTag}`;
      await interaction.guild.members.ban(target.id, { reason });
      addLog({ ...baseLog, status: "success", target: `${target.tag} (${target.id})`, reason, action: "member banned" });
      return interaction.editReply(`🔨 **${target.tag}** has been banned.\nReason: ${reason}`);
    }
    if (name === "unban") {
      if (!requireGuild(interaction)) return interaction.editReply("This command only works in a server.");
      if (!hasPermission(interaction, PermissionFlagsBits.BanMembers)) return interaction.editReply("You need the **Ban Members** permission.");
      const userId = interaction.options.getString("userid", true);
      if (!/^\d{17,20}$/.test(userId)) return interaction.editReply("Please enter a valid Discord user ID.");
      const reason = interaction.options.getString("reason") || `Unbanned by ${userTag}`;
      await interaction.guild.bans.remove(userId, reason);
      addLog({ ...baseLog, status: "success", targetId: userId, reason, action: "user unbanned" });
      return interaction.editReply(`✅ User **${userId}** has been unbanned.`);
    }
    if (name === "kick") {
      if (!requireGuild(interaction)) return interaction.editReply("This command only works in a server.");
      if (!hasPermission(interaction, PermissionFlagsBits.KickMembers)) return interaction.editReply("You need the **Kick Members** permission.");
      const target = interaction.options.getMember("user");
      const targetUser = interaction.options.getUser("user", true);
      if (!target) return interaction.editReply("That user is not a member of this server.");
      const reason = interaction.options.getString("reason") || `Kicked by ${userTag}`;
      await target.kick(reason);
      addLog({ ...baseLog, status: "success", target: `${targetUser.tag} (${targetUser.id})`, reason, action: "member kicked" });
      return interaction.editReply(`👢 **${targetUser.tag}** has been kicked.\nReason: ${reason}`);
    }
    if (name === "timeout") {
      if (!requireGuild(interaction)) return interaction.editReply("This command only works in a server.");
      if (!hasPermission(interaction, PermissionFlagsBits.ModerateMembers)) return interaction.editReply("You need the **Moderate Members** permission.");
      const member = interaction.options.getMember("user");
      const targetUser = interaction.options.getUser("user", true);
      if (!member) return interaction.editReply("That user is not a member of this server.");
      const minutes = interaction.options.getInteger("minutes", true);
      const reason = interaction.options.getString("reason") || `Timed out by ${userTag}`;
      await member.timeout(minutes * 60 * 1000, reason);
      addLog({ ...baseLog, status: "success", target: `${targetUser.tag} (${targetUser.id})`, reason, action: "member timed out", durationMinutes: minutes });
      return interaction.editReply(`🔇 **${targetUser.tag}** timed out for ${minutes} minute(s).`);
    }
    if (name === "untimeout") {
      if (!requireGuild(interaction)) return interaction.editReply("This command only works in a server.");
      if (!hasPermission(interaction, PermissionFlagsBits.ModerateMembers)) return interaction.editReply("You need the **Moderate Members** permission.");
      const member = interaction.options.getMember("user");
      const targetUser = interaction.options.getUser("user", true);
      if (!member) return interaction.editReply("That user is not a member of this server.");
      const reason = interaction.options.getString("reason") || `Timeout removed by ${userTag}`;
      await member.timeout(null, reason);
      addLog({ ...baseLog, status: "success", target: `${targetUser.tag} (${targetUser.id})`, reason, action: "timeout removed" });
      return interaction.editReply(`🔊 Timeout removed for **${targetUser.tag}**.`);
    }
    if (name === "purge") {
      if (!requireGuild(interaction)) return interaction.editReply("This command only works in a server.");
      if (!hasPermission(interaction, PermissionFlagsBits.ManageMessages)) return interaction.editReply("You need the **Manage Messages** permission.");
      const amount = interaction.options.getInteger("amount", true);
      const deleted = await interaction.channel.bulkDelete(amount, true);
      addLog({ ...baseLog, status: "success", action: "messages purged", requested: amount, deleted: deleted.size });
      return interaction.editReply(`🧹 Deleted ${deleted.size} message(s). Messages older than 14 days cannot be bulk deleted.`);
    }
    if (name === "userinfo") {
      const target = interaction.options.getUser("user") || interaction.user;
      const member = guild ? await guild.members.fetch(target.id).catch(() => null) : null;
      const joined = member?.joinedAt ? `<t:${Math.floor(member.joinedAt.getTime() / 1000)}:R>` : "Unknown";
      addLog({ ...baseLog, status: "success", action: "user info viewed", targetId: target.id });
      return interaction.editReply(`**User:** ${target.tag}\n**ID:** ${target.id}\n**Created:** <t:${Math.floor(target.createdAt.getTime() / 1000)}:R>\n**Joined:** ${joined}`);
    }
    if (name === "serverinfo") {
      if (!guild) return interaction.editReply("This command only works in a server.");
      addLog({ ...baseLog, status: "success", action: "server info viewed" });
      return interaction.editReply(`**${guild.name}**\n**Server ID:** ${guild.id}\n**Members:** ${guild.memberCount}\n**Owner ID:** ${guild.ownerId}\n**Created:** <t:${Math.floor(guild.createdTimestamp / 1000)}:R>`);
    }

    const custom = loadCommands().find(c => c.name === name);
    if (!custom) return interaction.editReply("Command not found. Refresh commands from the dashboard.");
    if (custom.type === "response") {
      addLog({ ...baseLog, status: "success", action: "custom response command" });
      return interaction.editReply(custom.response.slice(0, 1900));
    }
    const source = custom.code;
    const answer = runCustomCode(source, {
      user: interaction.user.username,
      userId: interaction.user.id,
      text: interaction.options.getString("text") || "",
      guildId: interaction.guildId || "",
      channelId: interaction.channelId || ""
    });
    addLog({ ...baseLog, status: "success", action: "custom JavaScript executed", result: answer });
    return interaction.editReply(answer || "The custom command returned an empty reply.");
  } catch (error) {
    addLog({ ...baseLog, status: "error", error: safeError(error) });
    console.error(`Command /${name} failed:`, error);
    return interaction.editReply(`Command failed: ${safeError(error)}`.slice(0, 1900));
  }
}

client.on("interactionCreate", async interaction => {
  if (!interaction.isChatInputCommand()) return;
  try { await handleInteraction(interaction); }
  catch (error) {
    console.error("Interaction handler error:", error);
    if (interaction.deferred || interaction.replied) {
      await interaction.editReply("An unexpected error occurred.").catch(() => {});
    } else {
      await interaction.reply({ content: "An unexpected error occurred.", ephemeral: true }).catch(() => {});
    }
  }
});

client.on("guildCreate", guild => addLog({
  kind: "server", action: "bot-added-to-server", guild: guild.name, guildId: guild.id, status: "success"
}));
client.on("guildDelete", guild => addLog({
  kind: "server", action: "bot-removed-from-server", guild: guild.name, guildId: guild.id, status: "info"
}));

client.once("ready", async () => {
  console.log(`Logged in as ${client.user.tag}`);
  addLog({ kind: "system", action: "bot-started", bot: client.user.tag, status: "success" });
  try {
    await registerCommands();
    console.log("Slash commands registered.");
    addLog({ kind: "system", action: "slash-commands-registered", status: "success" });
  } catch (error) {
    console.error("Initial command registration failed:", error);
    addLog({ kind: "system", action: "slash-command-registration-failed", status: "error", error: safeError(error) });
  }
});

client.on("error", error => {
  console.error("Discord client error:", error);
  addLog({ kind: "system", action: "discord-client-error", status: "error", error: safeError(error) });
});

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => console.log(`Fortex dashboard listening on port ${PORT}`));

client.login(process.env.DISCORD_TOKEN).catch(error => {
  console.error("Discord login failed:", error);
  addLog({ kind: "system", action: "discord-login-failed", status: "error", error: safeError(error) });
});

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#09090d">
<title>Fortex | Control Panel</title>
<style>
:root{color-scheme:dark;--bg:#09090d;--panel:#111117;--panel2:#17171f;--line:#292932;--muted:#92929f;--text:#f5f5f7;--red:#f04452;--red2:#a90f24;--green:#52d69a;--yellow:#f5c15d}
*{box-sizing:border-box}body{margin:0;background:radial-gradient(ellipse at 15% 0%,#351019 0,transparent 38%),var(--bg);color:var(--text);font:14px Inter,system-ui,-apple-system,Segoe UI,sans-serif;min-height:100vh}
button,input,textarea,select{font:inherit}button{border:0;cursor:pointer;transition:.18s}button:disabled{opacity:.45;cursor:not-allowed}
.shell{display:grid;grid-template-columns:250px minmax(0,1fr);min-height:100vh}.sidebar{background:#0d0d12;border-right:1px solid var(--line);padding:24px 16px;position:sticky;top:0;height:100vh}
.brand{display:flex;align-items:center;gap:12px;padding:4px 8px 26px}.logo{width:42px;height:42px;border-radius:13px;background:linear-gradient(145deg,#ff5865,#9e071c);display:grid;place-items:center;font-size:22px;font-weight:900;box-shadow:0 8px 28px #ed293544}.brand b{font-size:17px;letter-spacing:.8px}.brand small{display:block;color:var(--muted);font-size:10px;letter-spacing:2px;margin-top:3px}
.nav-label{color:#666672;font-size:10px;letter-spacing:1.8px;font-weight:800;padding:10px 12px}.nav{width:100%;text-align:left;padding:12px;border-radius:10px;background:transparent;color:#aaaab5;margin:3px 0;display:flex;gap:12px;align-items:center}.nav:hover,.nav.active{background:#321219;color:white}.nav.active{box-shadow:inset 3px 0 var(--red)}.nav span:first-child{width:20px;text-align:center;font-size:16px}.side-bottom{position:absolute;bottom:20px;left:16px;right:16px;background:#171117;border:1px solid #3a2027;padding:13px;border-radius:12px}.side-bottom b{font-size:12px}.side-bottom p{color:var(--muted);font-size:11px;line-height:1.5;margin:6px 0 0}
.main{min-width:0;padding:26px clamp(16px,3vw,38px) 50px;max-width:1600px;width:100%;margin:auto}.top{display:flex;justify-content:space-between;align-items:center;gap:16px;margin-bottom:24px}.eyebrow{color:var(--red);font-size:10px;font-weight:900;letter-spacing:2px}.top h1{font-size:26px;margin:5px 0}.top p{color:var(--muted);margin:0}.top-actions{display:flex;align-items:center;gap:9px}.avatar{width:38px;height:38px;border-radius:50%;background:#2b151b;border:1px solid #71303b;display:grid;place-items:center}
.page{display:none}.page.active{display:block}.card{background:linear-gradient(145deg,#15151c,#101015);border:1px solid var(--line);border-radius:15px;padding:19px;margin-bottom:16px;box-shadow:0 12px 35px #0002}.card-head{display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:15px}.card h2{font-size:15px;margin:0}.sub{color:var(--muted);font-size:12px;margin-top:5px}.stats{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:13px;margin-bottom:16px}.stat{background:linear-gradient(145deg,#191920,#121217);border:1px solid var(--line);border-radius:14px;padding:17px;min-width:0}.stat-top{display:flex;justify-content:space-between;color:var(--muted);font-size:11px}.stat-icon{width:32px;height:32px;border-radius:10px;background:#35151d;color:#ff7a84;display:grid;place-items:center;font-size:16px}.stat strong{display:block;font-size:25px;margin-top:13px;overflow-wrap:anywhere}.stat small{color:var(--muted)}
.btn{padding:10px 14px;border-radius:9px;background:linear-gradient(135deg,#f04452,#b30f29);color:#fff;font-weight:750;box-shadow:0 5px 18px #e52a3b26}.btn:hover{filter:brightness(1.12);transform:translateY(-1px)}.btn.secondary{background:#25252e;color:#ddd;box-shadow:none;border:1px solid #383842}.btn.danger{background:#4a151d;color:#ff9ba4;border:1px solid #772431;box-shadow:none}.btn.ghost{background:transparent;color:#aaa;border:1px solid var(--line);box-shadow:none}.btn.small{padding:7px 10px;font-size:12px}
.field{margin:12px 0}.field label{display:block;color:#b9b9c4;font-size:12px;font-weight:700;margin:0 0 7px}.field input,.field textarea,.field select,.search{width:100%;background:#0b0b10;border:1px solid #33333d;border-radius:9px;color:#f5f5f7;padding:12px;outline:none}.field input:focus,.field textarea:focus,.field select:focus,.search:focus{border-color:var(--red);box-shadow:0 0 0 3px #ef405018}.field textarea{min-height:125px;resize:vertical;font-family:ui-monospace,SFMono-Regular,monospace;line-height:1.5}.field small{color:var(--muted);line-height:1.5}.two{display:grid;grid-template-columns:1fr 1fr;gap:14px}.toolbar{display:flex;gap:9px;align-items:center;flex-wrap:wrap}.toolbar .search{max-width:300px}.pill{font-size:10px;padding:5px 8px;border-radius:99px;background:#282028;color:#ff9aa3;border:1px solid #57303a}.status-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--yellow);margin-right:7px}.status-dot.on{background:var(--green);box-shadow:0 0 10px #52d69a88}.status-dot.off{background:var(--red)}
.list-item{border-top:1px solid var(--line);padding:14px 0;display:flex;justify-content:space-between;gap:12px;align-items:center}.list-item:first-child{border-top:0}.list-item strong{font-size:13px}.list-item p{color:var(--muted);font-size:11px;margin:5px 0 0;overflow-wrap:anywhere}.actions{display:flex;gap:7px;flex-shrink:0}.empty{padding:25px;text-align:center;color:var(--muted);border:1px dashed #34343e;border-radius:11px}.log{border-top:1px solid var(--line);padding:13px 0}.log:first-child{border-top:0}.log-title{display:flex;justify-content:space-between;gap:12px}.log-meta{font-size:11px;color:var(--muted);margin-top:5px}.log-detail{font-size:12px;color:#c4c4ce;margin-top:7px;overflow-wrap:anywhere}.success{color:var(--green)}.error{color:#ff7d89}.warning{color:var(--yellow)}.server{display:flex;gap:12px;align-items:center}.server-icon{width:42px;height:42px;border-radius:12px;background:#25252e;object-fit:cover;display:grid;place-items:center;font-weight:800;color:#ff9ba4}.server-meta{min-width:0}.server-meta strong{display:block;overflow-wrap:anywhere}.server-meta small{color:var(--muted)}
.notice{border:1px solid #60303a;background:#261219;padding:12px;border-radius:10px;color:#e9b9bf;font-size:12px;line-height:1.5}.connect-row{display:flex;gap:9px}.connect-row input{flex:1}.hidden{display:none!important}.toast{position:fixed;right:20px;bottom:20px;background:#21151a;border:1px solid #71303b;color:white;padding:13px 17px;border-radius:11px;box-shadow:0 10px 35px #0008;z-index:10;max-width:min(420px,calc(100vw - 40px))}
@media(max-width:900px){.shell{grid-template-columns:1fr}.sidebar{height:auto;position:relative;padding:12px 14px;border-right:0;border-bottom:1px solid var(--line)}.brand{padding:2px 5px 12px}.side-bottom{display:none}.nav-wrap{display:flex;overflow:auto;gap:5px}.nav-label{display:none}.nav{width:auto;white-space:nowrap;padding:9px 11px}.main{padding-top:20px}}
@media(max-width:620px){.stats{grid-template-columns:repeat(2,minmax(0,1fr))}.top{align-items:flex-start}.top h1{font-size:21px}.top-actions .btn{padding:9px}.two{grid-template-columns:1fr}.list-item{align-items:flex-start;flex-direction:column}.actions{width:100%}.actions button{flex:1}.connect-row{flex-direction:column}.card{padding:15px}.toolbar .search{max-width:none;flex:1}.top p{font-size:12px}}
</style>
</head>
<body>
<div class="shell">
<aside class="sidebar">
  <div class="brand"><div class="logo">F</div><div><b>FORTEX</b><small>BOT CONTROL CENTER</small></div></div>
  <div class="nav-label">WORKSPACE</div>
  <div class="nav-wrap">
    <button class="nav active" data-page="overview"><span>▦</span>Overview</button>
    <button class="nav" data-page="commands"><span>⌘</span>Commands</button>
    <button class="nav" data-page="servers"><span>▣</span>Servers</button>
    <button class="nav" data-page="activity"><span>◷</span>Activity Logs</button>
    <button class="nav" data-page="settings"><span>⚙</span>Settings</button>
  </div>
  <div class="side-bottom"><b>🔒 Private dashboard</b><p>Keep your dashboard password secret. Never share bot tokens or API keys here.</p></div>
</aside>

<main class="main">
  <header class="top">
    <div><div class="eyebrow">FORTEX NETWORK / ADMIN</div><h1 id="pageTitle">Overview</h1><p>Manage your Discord bot from one place.</p></div>
    <div class="top-actions"><button class="btn secondary" onclick="refreshAll()">↻ Refresh</button><div class="avatar">F</div></div>
  </header>

  <section id="loginCard" class="card">
    <div class="card-head"><div><h2>Dashboard authentication</h2><div class="sub">Enter your private dashboard password to unlock controls.</div></div><span class="pill">SECURE ACCESS</span></div>
    <div class="connect-row"><input id="password" type="password" placeholder="DASHBOARD_PASSWORD" autocomplete="current-password"><button class="btn" onclick="connect()">Unlock dashboard</button></div>
    <div id="authMessage" class="sub">Not connected yet.</div>
  </section>

  <div id="appContent" class="hidden">
    <section class="page active" id="page-overview">
      <div class="stats">
        <div class="stat"><div class="stat-top">BOT STATUS <span class="stat-icon">◉</span></div><strong id="botState">—</strong><small id="botTag">Waiting for connection</small></div>
        <div class="stat"><div class="stat-top">CONNECTED SERVERS <span class="stat-icon">▣</span></div><strong id="guildCount">0</strong><small>Discord communities</small></div>
        <div class="stat"><div class="stat-top">CUSTOM COMMANDS <span class="stat-icon">⌘</span></div><strong id="commandCount">0</strong><small>Created in dashboard</small></div>
        <div class="stat"><div class="stat-top">RECENT EVENTS <span class="stat-icon">◷</span></div><strong id="logCount">0</strong><small>Stored activity records</small></div>
      </div>
      <div class="card"><div class="card-head"><div><h2>System overview</h2><div class="sub">Live status from your running bot process.</div></div><span class="pill">LIVE DATA</span></div>
        <div class="list-item"><div><strong>Discord connection</strong><p id="connectionText">Checking status…</p></div><span id="connectionBadge" class="pill">CHECKING</span></div>
        <div class="list-item"><div><strong>Command registration</strong><p>Custom commands are synchronized with Discord when saved.</p></div><span class="pill">AUTO SYNC</span></div>
        <div class="list-item"><div><strong>Dashboard API</strong><p>Authenticated endpoints for server, command and log data.</p></div><span class="pill">PROTECTED</span></div>
      </div>
      <div class="card"><div class="card-head"><div><h2>Recent activity</h2><div class="sub">Latest events recorded by Fortex.</div></div><button class="btn ghost small" onclick="go('activity')">View all</button></div><div id="recentLogs"><div class="empty">No recent activity.</div></div></div>
    </section>

    <section class="page" id="page-commands">
      <div class="card">
        <div class="card-head"><div><h2>Command builder</h2><div class="sub">Create or update a custom slash command.</div></div><span class="pill">COMMAND STUDIO</span></div>
        <div class="two">
          <div class="field"><label>Command name</label><input id="name" maxlength="32" placeholder="hello"></div>
          <div class="field"><label>Command description</label><input id="description" maxlength="100" placeholder="Send a greeting"></div>
        </div>
        <div class="field"><label>Command type</label><select id="type" onchange="toggleType()"><option value="response">Quick response</option><option value="code">JavaScript handler</option></select></div>
        <div id="responseBox" class="field"><label>Reply message</label><textarea id="response" maxlength="1800" placeholder="Hello from Fortex!"></textarea><small>Maximum 1,800 characters.</small></div>
        <div id="codeBox" class="field hidden"><label>JavaScript handler body</label><textarea id="code" maxlength="3000" placeholder='return "Hello " + input.user + "!";'></textarea><small>Available: input.user, input.userId, input.text, input.guildId, input.channelId. Your code must return a string.</small></div>
        <div class="notice">JavaScript commands can be dangerous if untrusted code is added. Only use code you understand, and never give dashboard access to other people.</div>
        <div class="toolbar" style="margin-top:15px"><button class="btn" onclick="saveCommand()">Save & Register</button><button class="btn secondary" onclick="clearEditor()">Clear form</button><span id="commandMessage" class="sub"></span></div>
      </div>
      <div class="card"><div class="card-head"><div><h2>Your custom commands</h2><div class="sub">Edit or remove commands registered to Discord.</div></div><div class="toolbar"><input class="search" id="commandSearch" placeholder="Search commands…" oninput="renderCommands()"><button class="btn ghost small" onclick="refreshAll()">↻</button></div></div><div id="commandsList"><div class="empty">Connect to load commands.</div></div></div>
      <div class="card"><h2>Built-in commands</h2><p class="sub">/ask · /ban · /unban · /kick · /timeout · /untimeout · /purge · /userinfo · /serverinfo · /ping · /help</p><p class="sub">Moderation commands require the correct permissions for both the user and the bot.</p></div>
    </section>

    <section class="page" id="page-servers">
      <div class="card"><div class="card-head"><div><h2>Connected Discord servers</h2><div class="sub">Servers where Fortex is currently installed.</div></div><button class="btn secondary small" onclick="loadGuilds()">↻ Refresh servers</button></div><input class="search" id="serverSearch" placeholder="Search server name or ID…" oninput="renderGuilds()" style="margin-bottom:13px"><div id="guilds"><div class="empty">No server data loaded.</div></div></div>
    </section>

    <section class="page" id="page-activity">
      <div class="card"><div class="card-head"><div><h2>Activity & execution logs</h2><div class="sub">Command executions, server events and dashboard actions.</div></div><button class="btn secondary small" onclick="loadLogs()">↻ Refresh logs</button></div><div class="toolbar" style="margin-bottom:13px"><input class="search" id="logSearch" placeholder="Search logs…" oninput="renderLogs()"><select id="logFilter" onchange="renderLogs()" style="max-width:150px;background:#0b0b10;border:1px solid #33333d;color:white;border-radius:9px;padding:10px"><option value="all">All events</option><option value="success">Success</option><option value="error">Errors</option><option value="command">Commands</option></select></div><div id="logs"><div class="empty">No logs loaded.</div></div></div>
    </section>

    <section class="page" id="page-settings">
      <div class="card"><h2>Dashboard settings</h2><p class="sub">Basic information about your Fortex installation.</p><div class="list-item"><div><strong>Theme</strong><p>Red / black premium interface</p></div><span class="pill">ACTIVE</span></div><div class="list-item"><div><strong>API authentication</strong><p>Requests use your dashboard password header.</p></div><span class="pill">ENABLED</span></div><div class="list-item"><div><strong>Data storage</strong><p>Commands and logs are stored as JSON files in the data folder.</p></div><span class="pill">LOCAL JSON</span></div><div class="notice">On free hosting, local files may reset when the service restarts or redeploys. Use persistent storage or a database if you need durable command and log history.</div></div>
      <div class="card"><h2>Session</h2><p class="sub">Disconnect this browser from the dashboard.</p><button class="btn danger" onclick="logout()">Lock dashboard</button></div>
    </section>
  </div>
</main>
</div>
<div id="toast" class="toast hidden"></div>

<script>
const $ = id => document.getElementById(id);
let statusData = null, guildData = [], logData = [];
let toastTimer;

function toast(message) {
  const el = $('toast'); el.textContent = message; el.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.add('hidden'), 3500);
}
function headers() {
  return {'Content-Type':'application/json','x-dashboard-password':$('password').value};
}
async function api(url, options = {}) {
  const r = await fetch(url, {...options, headers:{...headers(),...(options.headers||{})}});
  let d = {};
  try { d = await r.json(); } catch {}
  if (!r.ok) throw new Error(d.error || 'Request failed');
  return d;
}
function go(page) {
  document.querySelectorAll('.nav').forEach(n => n.classList.toggle('active', n.dataset.page === page));
  document.querySelectorAll('.page').forEach(p => p.classList.toggle('active', p.id === 'page-' + page));
  const titles = {overview:'Overview',commands:'Command Studio',servers:'Server Manager',activity:'Activity Logs',settings:'Settings'};
  $('pageTitle').textContent = titles[page] || 'Overview';
}
document.querySelectorAll('.nav').forEach(n => n.addEventListener('click', () => go(n.dataset.page)));

function toggleType() {
  const isCode = $('type').value === 'code';
  $('codeBox').classList.toggle('hidden', !isCode);
  $('responseBox').classList.toggle('hidden', isCode);
}
function logout() {
  $('password').value = '';
  $('appContent').classList.add('hidden');
  $('loginCard').classList.remove('hidden');
  $('authMessage').textContent = 'Dashboard locked.';
  toast('Dashboard locked.');
}
async function connect() {
  $('authMessage').textContent = 'Connecting…';
  try {
    await refreshAll();
    $('loginCard').classList.add('hidden');
    $('appContent').classList.remove('hidden');
    $('authMessage').textContent = 'Authenticated.';
    toast('Welcome to Fortex Control Center.');
  } catch (e) {
    $('authMessage').textContent = e.message;
    $('loginCard').classList.remove('hidden');
    $('appContent').classList.add('hidden');
  }
}
async function refreshAll() {
  const [s] = await Promise.all([api('/api/status')]);
  statusData = s;
  renderStatus();
  await Promise.all([loadGuilds(), loadLogs()]);
  renderCommands();
}
function renderStatus() {
  if (!statusData) return;
  $('botState').textContent = statusData.botReady ? 'ONLINE' : 'OFFLINE';
  $('botState').className = statusData.botReady ? 'success' : 'error';
  $('botTag').textContent = statusData.botTag || 'Discord connection unavailable';
  $('guildCount').textContent = statusData.guildCount;
  $('commandCount').textContent = statusData.customCommandCount ?? statusData.commands.length;
  $('connectionText').textContent = statusData.botReady ? 'Connected as ' + statusData.botTag : 'Bot is not ready or is reconnecting.';
  $('connectionBadge').textContent = statusData.botReady ? 'ONLINE' : 'OFFLINE';
  $('connectionBadge').className = 'pill ' + (statusData.botReady ? 'success' : 'error');
}
function renderCommands() {
  const items = statusData?.commands || [];
  const q = ($('commandSearch')?.value || '').toLowerCase();
  const filtered = items.filter(c => (c.name + ' ' + c.description).toLowerCase().includes(q));
  const root = $('commandsList'); root.innerHTML = '';
  if (!filtered.length) { root.innerHTML = '<div class="empty">No matching custom commands. Create one above.</div>'; return; }
  filtered.forEach(c => {
    const row = document.createElement('div'); row.className = 'list-item';
    const info = document.createElement('div');
    const title = document.createElement('strong'); title.textContent = '/' + c.name;
    const desc = document.createElement('p'); desc.textContent = c.description + ' · ' + c.type + (c.updatedAt ? ' · Updated ' + new Date(c.updatedAt).toLocaleString() : '');
    info.append(title, desc);
    const actions = document.createElement('div'); actions.className = 'actions';
    const edit = document.createElement('button'); edit.className = 'btn secondary small'; edit.textContent = 'Edit';
    edit.onclick = () => {
      $('name').value = c.name; $('description').value = c.description; $('type').value = c.type;
      $('response').value = c.response || ''; $('code').value = c.code || ''; toggleType(); go('commands');
      $('name').focus(); window.scrollTo({top:0,behavior:'smooth'});
    };
    const del = document.createElement('button'); del.className = 'btn danger small'; del.textContent = 'Delete';
    del.onclick = async () => {
      if (!confirm('Delete /' + c.name + '? This also removes the slash command from Discord.')) return;
      try { await api('/api/commands/' + encodeURIComponent(c.name), {method:'DELETE'}); toast('Command deleted.'); await refreshAll(); }
      catch(e) { toast(e.message); }
    };
    actions.append(edit, del); row.append(info, actions); root.append(row);
  });
}
function clearEditor() {
  ['name','description','response','code'].forEach(id => $(id).value = '');
  $('type').value = 'response'; toggleType(); $('commandMessage').textContent = '';
}
async function saveCommand() {
  const type = $('type').value;
  const body = {name:$('name').value.trim(),description:$('description').value.trim(),type,response:$('response').value,code:$('code').value};
  $('commandMessage').textContent = 'Saving…';
  try {
    const d = await api('/api/commands', {method:'POST',body:JSON.stringify(body)});
    $('commandMessage').textContent = d.message; toast(d.message); clearEditor(); await refreshAll();
  } catch(e) { $('commandMessage').textContent = e.message; toast(e.message); }
}
async function loadGuilds() {
  try { const d = await api('/api/guilds'); guildData = d.guilds || []; renderGuilds(); }
  catch(e) { $('guilds').textContent = e.message; throw e; }
}
function renderGuilds() {
  const q = ($('serverSearch')?.value || '').toLowerCase();
  const list = guildData.filter(g => (g.name + ' ' + g.id).toLowerCase().includes(q));
  const root = $('guilds'); root.innerHTML = '';
  if (!list.length) { root.innerHTML = '<div class="empty">No servers found.</div>'; return; }
  list.forEach(g => {
    const row = document.createElement('div'); row.className = 'list-item';
    const left = document.createElement('div'); left.className = 'server';
    if (g.icon) { const img = document.createElement('img'); img.className = 'server-icon'; img.src = g.icon; img.alt = ''; left.append(img); }
    else { const fallback = document.createElement('div'); fallback.className = 'server-icon'; fallback.textContent = g.name.slice(0,1).toUpperCase(); left.append(fallback); }
    const meta = document.createElement('div'); meta.className = 'server-meta';
    const name = document.createElement('strong'); name.textContent = g.name;
    const detail = document.createElement('small'); detail.textContent = 'ID: ' + g.id + ' · Members: ' + (g.memberCount ?? 'Unknown') + ' · Owner: ' + g.ownerId;
    meta.append(name, detail); left.append(meta); row.append(left); root.append(row);
  });
}
async function loadLogs() {
  try { const d = await api('/api/logs'); logData = d.logs || []; $('logCount').textContent = logData.length; renderLogs(); renderRecentLogs(); }
  catch(e) { $('logs').textContent = e.message; throw e; }
}
function makeLogNode(l) {
  const div = document.createElement('div'); div.className = 'log';
  const head = document.createElement('div'); head.className = 'log-title';
  const title = document.createElement('b'); title.textContent = ((l.status || 'info').toUpperCase()) + ' — ' + (l.action || l.command || l.kind || 'event');
  title.className = l.status === 'error' ? 'error' : l.status === 'success' ? 'success' : '';
  const time = document.createElement('span'); time.className = 'log-meta'; time.textContent = l.time ? new Date(l.time).toLocaleString() : '';
  head.append(title, time); div.append(head);
  const meta = document.createElement('div'); meta.className = 'log-meta';
  meta.textContent = 'User: ' + (l.user || 'system/dashboard') + ' · Server: ' + (l.guild || '—') + ' · ' + (l.guildId || '—');
  div.append(meta);
  const detailParts = [];
  if (l.command) detailParts.push('Command: /' + l.command);
  if (l.target || l.targetId) detailParts.push('Target: ' + (l.target || l.targetId));
  if (l.reason) detailParts.push('Reason: ' + l.reason);
  if (l.result) detailParts.push('Result: ' + l.result);
  if (l.error) detailParts.push('Error: ' + l.error);
  if (detailParts.length) { const detail = document.createElement('div'); detail.className = 'log-detail'; detail.textContent = detailParts.join(' · '); div.append(detail); }
  return div;
}
function renderLogs() {
  const q = ($('logSearch')?.value || '').toLowerCase(), filter = $('logFilter')?.value || 'all';
  const filtered = logData.filter(l => {
    const matches = JSON.stringify(l).toLowerCase().includes(q);
    const typeMatch = filter === 'all' || (filter === 'command' ? l.kind === 'command' : l.status === filter);
    return matches && typeMatch;
  });
  const root = $('logs'); root.innerHTML = '';
  if (!filtered.length) { root.innerHTML = '<div class="empty">No matching activity records.</div>'; return; }
  filtered.forEach(l => root.append(makeLogNode(l)));
}
function renderRecentLogs() {
  const root = $('recentLogs'); root.innerHTML = '';
  if (!logData.length) { root.innerHTML = '<div class="empty">No recent activity.</div>'; return; }
  logData.slice(0,5).forEach(l => root.append(makeLogNode(l)));
}
</script>
</body>
</html>`;
