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
  PermissionFlagsBits,
  EmbedBuilder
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
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return fallback;
  }
}

function saveJson(file, value) {
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

let commandMap = new Map();

function rebuildCommandCache(list) {
  const nextMap = new Map();
  if (Array.isArray(list)) {
    for (const item of list) {
      if (item && typeof item.name === "string") {
        nextMap.set(item.name.toLowerCase(), item);
      }
    }
  }
  commandMap = nextMap;
  return [...commandMap.values()];
}

function loadCommands() {
  const value = loadJson(COMMANDS_FILE, []);
  return rebuildCommandCache(value);
}

function saveCommands(commands) {
  const normalized = rebuildCommandCache(commands);
  saveJson(COMMANDS_FILE, normalized);
}

// Load cache on start
loadCommands();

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

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent
  ]
});

const app = express();
app.use(express.json({ limit: "512kb" }));

function requireDashboardAuth(req, res, next) {
  const supplied = req.get("x-dashboard-password");
  if (!supplied || supplied !== process.env.DASHBOARD_PASSWORD) {
    return res.status(401).json({
      error: "Unauthorized. Check dashboard password."
    });
  }
  next();
}

app.get("/", (_req, res) => res.type("html").send(DASHBOARD_HTML));

app.get("/api/status", requireDashboardAuth, (_req, res) => {
  const cmds = [...commandMap.values()];
  res.json({
    botReady: client.isReady(),
    botTag: client.user?.tag || null,
    guildCount: client.guilds.cache.size,
    commandCount: cmds.length,
    commands: cmds.slice(0, 200)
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
  res.json({
    logs: Array.isArray(logs) ? logs.slice(0, 150) : []
  });
});

function validName(name) {
  return typeof name === "string" && /^[a-z0-9_-]{1,32}$/.test(name);
}

function validDescription(description) {
  return (
    typeof description === "string" &&
    description.trim().length >= 1 &&
    description.trim().length <= 100
  );
}

const BUILTIN_NAMES = new Set([
  "ask",
  "ban",
  "unban",
  "kick",
  "timeout",
  "untimeout",
  "purge",
  "userinfo",
  "serverinfo",
  "ping",
  "help",
  "cmd"
]);

app.post("/api/commands", requireDashboardAuth, async (req, res) => {
  const { name, description, type, response, code } = req.body || {};
  const cleanName = typeof name === "string" ? name.trim().toLowerCase() : "";

  if (!validName(cleanName) || !validDescription(description)) {
    return res.status(400).json({
      error: "Use a lowercase command name (1-32 chars) and description (1-100 chars)."
    });
  }

  if (BUILTIN_NAMES.has(cleanName)) {
    return res.status(400).json({
      error: "That name is reserved for a built-in Fortex command."
    });
  }

  if (!["response", "code"].includes(type)) {
    return res.status(400).json({
      error: "Type must be response or code."
    });
  }

  if (
    type === "response" &&
    (typeof response !== "string" || !response.trim() || response.length > 1800)
  ) {
    return res.status(400).json({
      error: "Response must be 1-1800 characters."
    });
  }

  if (
    type === "code" &&
    (typeof code !== "string" || !code.trim() || code.length > 3000)
  ) {
    return res.status(400).json({
      error: "Code must be 1-3000 characters."
    });
  }

  const existed = commandMap.has(cleanName);
  const item = {
    name: cleanName,
    description: description.trim(),
    type,
    response: type === "response" ? response : "",
    code: type === "code" ? code : "",
    updatedAt: new Date().toISOString()
  };

  commandMap.set(cleanName, item);
  saveCommands([...commandMap.values()]);

  try {
    await registerCommands();
    addLog({
      kind: "dashboard",
      action: existed ? "custom-command-updated" : "custom-command-created",
      command: cleanName,
      code: type === "code" ? code : null,
      status: "success"
    });

    res.json({
      ok: true,
      message: `Saved & registered command: ${cleanName} (Total commands: ${commandMap.size})`
    });
  } catch (error) {
    addLog({
      kind: "dashboard",
      action: "command-registration-failed",
      command: cleanName,
      status: "error",
      error: safeError(error)
    });

    res.status(500).json({
      error: "Saved, but registration failed: " + safeError(error)
    });
  }
});

app.post("/api/commands/bulk", requireDashboardAuth, async (req, res) => {
  const { prefix = "c", start = 1, count = 1000, type = "response", responseTemplate = "Command #{i} works!" } = req.body || {};

  const cleanPrefix = String(prefix).toLowerCase().replace(/[^a-z0-9_-]/g, "").slice(0, 12) || "c";
  const startNum = Math.max(1, Math.min(100000, Number(start) || 1));
  const totalAdd = Math.max(1, Math.min(2500, Number(count) || 1000));

  let added = 0;
  const now = new Date().toISOString();

  for (let offset = 0; offset < totalAdd; offset++) {
    const idx = startNum + offset;
    const cmdName = `${cleanPrefix}${idx}`.slice(0, 32);
    if (BUILTIN_NAMES.has(cmdName)) continue;

    commandMap.set(cmdName, {
      name: cmdName,
      description: `Auto command ${cmdName}`,
      type: type === "code" ? "code" : "response",
      response: type === "code" ? "" : String(responseTemplate).replace(/\{i\}/g, String(idx)).slice(0, 1800),
      code: type === "code" ? `return "${String(responseTemplate).replace(/\{i\}/g, String(idx)).replace(/"/g, '\\"')} " + (input.text || "");` : "",
      updatedAt: now
    });
    added++;
  }

  saveCommands([...commandMap.values()]);

  try {
    await registerCommands();
    addLog({
      kind: "dashboard",
      action: "bulk-commands-generated",
      status: "success",
      result: `Added ${added} commands (Total: ${commandMap.size})`
    });

    res.json({
      ok: true,
      added,
      totalCommands: commandMap.size,
      message: `${added} commands added! Total commands now: ${commandMap.size}.`
    });
  } catch (error) {
    res.status(500).json({
      error: "Bulk saved, but slash sync failed: " + safeError(error)
    });
  }
});

app.delete("/api/commands/:name", requireDashboardAuth, async (req, res) => {
  const name = String(req.params.name || "").toLowerCase();
  if (!commandMap.has(name)) {
    return res.status(404).json({
      error: "Custom command not found."
    });
  }

  commandMap.delete(name);
  saveCommands([...commandMap.values()]);

  try {
    await registerCommands();
    addLog({
      kind: "dashboard",
      action: "custom-command-deleted",
      command: name,
      status: "success"
    });

    res.json({
      ok: true,
      message: "Command deleted and Discord commands refreshed."
    });
  } catch (error) {
    addLog({
      kind: "dashboard",
      action: "command-delete-registration-failed",
      command: name,
      status: "error",
      error: safeError(error)
    });

    res.status(500).json({
      error: "Deleted locally, but Discord refresh failed: " + safeError(error)
    });
  }
});

function buildSlashCommands() {
  const commands = [
    new SlashCommandBuilder().setName("ask").setDescription("Ask Fortex AI a question").addStringOption(o => o.setName("question").setDescription("Your question").setRequired(true)),
    new SlashCommandBuilder().setName("ban").setDescription("Ban a member from this server").addUserOption(o => o.setName("user").setDescription("Member to ban").setRequired(true)).addStringOption(o => o.setName("reason").setDescription("Reason").setRequired(false)),
    new SlashCommandBuilder().setName("unban").setDescription("Unban a user by Discord ID").addStringOption(o => o.setName("userid").setDescription("User ID").setRequired(true)).addStringOption(o => o.setName("reason").setDescription("Reason").setRequired(false)),
    new SlashCommandBuilder().setName("kick").setDescription("Kick a member").addUserOption(o => o.setName("user").setDescription("Member to kick").setRequired(true)).addStringOption(o => o.setName("reason").setDescription("Reason").setRequired(false)),
    new SlashCommandBuilder().setName("timeout").setDescription("Timeout a member").addUserOption(o => o.setName("user").setDescription("Member").setRequired(true)).addIntegerOption(o => o.setName("minutes").setDescription("Minutes").setRequired(true)).addStringOption(o => o.setName("reason").setDescription("Reason").setRequired(false)),
    new SlashCommandBuilder().setName("untimeout").setDescription("Remove timeout").addUserOption(o => o.setName("user").setDescription("Member").setRequired(true)).addStringOption(o => o.setName("reason").setDescription("Reason").setRequired(false)),
    new SlashCommandBuilder().setName("purge").setDescription("Delete recent messages").addIntegerOption(o => o.setName("amount").setDescription("Amount (1-100)").setRequired(true)),
    new SlashCommandBuilder().setName("userinfo").setDescription("Show member info").addUserOption(o => o.setName("user").setDescription("User").setRequired(false)),
    new SlashCommandBuilder().setName("serverinfo").setDescription("Show server info"),
    new SlashCommandBuilder().setName("ping").setDescription("Check latency"),
    new SlashCommandBuilder().setName("help").setDescription("Show all commands and their usage"),
    new SlashCommandBuilder().setName("cmd").setDescription("Run custom command by name").addStringOption(o => o.setName("name").setDescription("Command name").setRequired(true)).addStringOption(o => o.setName("text").setDescription("Input text").setRequired(false))
  ];

  const MAX_GLOBAL_COMMANDS = 100;
  const remainingSlots = Math.max(0, MAX_GLOBAL_COMMANDS - commands.length);

  const custom = [...commandMap.values()]
    .slice(0, remainingSlots)
    .map(c => {
      const builder = new SlashCommandBuilder().setName(c.name).setDescription(c.description);
      if (c.type === "code") {
        builder.addStringOption(o => o.setName("text").setDescription("Optional text input").setRequired(false));
      }
      return builder;
    });

  return [...commands, ...custom].map(c => c.toJSON());
}

let registering = false;
let pendingRegister = false;

async function registerCommands() {
  if (registering) {
    pendingRegister = true;
    return;
  }
  registering = true;

  try {
    const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN);
    await rest.put(
      Routes.applicationCommands(process.env.CLIENT_ID),
      { body: buildSlashCommands() }
    );
  } finally {
    registering = false;
    if (pendingRegister) {
      pendingRegister = false;
      await registerCommands();
    }
  }
}

async function askGemini(question) {
  if (!process.env.GEMINI_API_KEY) {
    return "AI is not configured. Add GEMINI_API_KEY in Render Environment.";
  }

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
  if (!response.ok) {
    throw new Error(data.error?.message || "Gemini API request failed");
  }

  return (
    (data.candidates?.[0]?.content?.parts || [])
      .map(p => p.text || "")
      .join("") || "I couldn't generate a reply."
  );
}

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

  if (typeof sandbox.result !== "string") {
    throw new Error("Your code must return a string.");
  }

  return sandbox.result.slice(0, 1800);
}

function hasPermission(interaction, permission) {
  return Boolean(interaction.memberPermissions?.has(permission));
}

function requireGuild(interaction) {
  return interaction.inGuild() && interaction.guild;
}

// Generate complete help menu with command details
function getHelpEmbed() {
  const embed = new EmbedBuilder()
    .setTitle("⚡ Fortex Bot Command List & Usage")
    .setColor("#7c5cff")
    .setDescription("Ekhane bot-er sob built-in ebong custom command-er dekho detail list dewa holo:\n")
    .addFields(
      { name: "🤖 AI Command", value: "`&ask <question>` ba `/ask` - Gemini AI diye jekono proshner uttor paowar jonno." },
      { name: "🛡️ Moderation Commands", value: 
        "`&ban <@user> [reason]` - User-ke server theke permanent ban korar jonno.\n" +
        "`&unban <userId> [reason]` - ID diye user-ke unban korar jonno.\n" +
        "`&kick <@user> [reason]` - User-ke server theke kick korar jonno.\n" +
        "`&timeout <@user> <minutes> [reason]` - User-ke nirdishto shomoy mute/timeout rakhar jonno.\n" +
        "`&untimeout <@user>` - Timeout shoriye neowar jonno.\n" +
        "`&purge <1-100>` - Purono message eksathe delete korar jonno."
      },
      { name: "⚙️ Utility Commands", value: 
        "`&ping` - Bot-er latency check korar jonno.\n" +
        "`&userinfo [@user]` - User-er account tothyo ar join date dekhar jonno.\n" +
        "`&serverinfo` - Server-er details ar member count dekhar jonno.\n" +
        "`&help` - Sob command-er ei list-ti dekhar jonno."
      },
      { name: "⚡ Custom Commands (1000-2000+)", value: 
        `Present total custom commands: **${commandMap.size}**\n` +
        "• **Direct Prefix run:** `&<cmd_name>` (eg: `&c1`)\n" +
        "• **Slash run:** `/cmd name:<cmd_name>` (eg: `/cmd name:c1`)"
      }
    )
    .setFooter({ text: "Fortex Bot • Dashboard power active" })
    .setTimestamp();

  return embed;
}

async function executeCustomCommand(custom, interaction, baseLog, overrideText = "") {
  if (custom.type === "response") {
    addLog({
      ...baseLog,
      command: custom.name,
      status: "success",
      action: "custom response command",
      result: custom.response
    });
    return interaction.editReply(custom.response.slice(0, 1900));
  }

  const textInput = overrideText || interaction.options.getString("text") || "";
  const answer = runCustomCode(custom.code, {
    user: interaction.user.username,
    userId: interaction.user.id,
    text: textInput,
    guildId: interaction.guildId || "",
    channelId: interaction.channelId || ""
  });

  addLog({
    ...baseLog,
    command: custom.name,
    status: "success",
    action: "custom JavaScript executed",
    code: custom.code,
    result: answer
  });

  return interaction.editReply(answer || "The custom command returned an empty reply.");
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
      return interaction.editReply(`Pong! 🏓 ${client.ws.ping}ms | Custom Commands: ${commandMap.size}`);
    }

    if (name === "help") {
      return interaction.editReply({ embeds: [getHelpEmbed()] });
    }

    if (name === "cmd") {
      const targetName = interaction.options.getString("name", true).trim().toLowerCase();
      const extraText = interaction.options.getString("text") || "";
      const found = commandMap.get(targetName);

      if (!found) {
        return interaction.editReply(`Command \`/${targetName}\` not found in ${commandMap.size} loaded commands.`);
      }

      return executeCustomCommand(found, interaction, baseLog, extraText);
    }

    if (name === "ask") {
      const answer = await askGemini(interaction.options.getString("question", true));
      addLog({ ...baseLog, status: "success", result: "AI reply generated" });
      return interaction.editReply(answer.slice(0, 1900));
    }

    if (name === "ban") {
      if (!requireGuild(interaction)) return interaction.editReply("Server only command.");
      if (!hasPermission(interaction, PermissionFlagsBits.BanMembers)) return interaction.editReply("Ban Members permission missing.");
      const target = interaction.options.getUser("user", true);
      const reason = interaction.options.getString("reason") || `Banned by ${userTag}`;
      await interaction.guild.members.ban(target.id, { reason });
      addLog({ ...baseLog, status: "success", target: `${target.tag}`, action: "member banned" });
      return interaction.editReply(`🔨 **${target.tag}** banned. Reason: ${reason}`);
    }

    if (name === "unban") {
      if (!requireGuild(interaction)) return interaction.editReply("Server only command.");
      if (!hasPermission(interaction, PermissionFlagsBits.BanMembers)) return interaction.editReply("Ban Members permission missing.");
      const userId = interaction.options.getString("userid", true);
      const reason = interaction.options.getString("reason") || `Unbanned by ${userTag}`;
      await interaction.guild.bans.remove(userId, reason);
      addLog({ ...baseLog, status: "success", targetId: userId, action: "user unbanned" });
      return interaction.editReply(`✅ User **${userId}** unbanned.`);
    }

    if (name === "kick") {
      if (!requireGuild(interaction)) return interaction.editReply("Server only command.");
      if (!hasPermission(interaction, PermissionFlagsBits.KickMembers)) return interaction.editReply("Kick Members permission missing.");
      const target = interaction.options.getMember("user");
      if (!target) return interaction.editReply("User not in server.");
      const reason = interaction.options.getString("reason") || `Kicked by ${userTag}`;
      await target.kick(reason);
      addLog({ ...baseLog, status: "success", target: target.user.tag, action: "member kicked" });
      return interaction.editReply(`👢 **${target.user.tag}** kicked.`);
    }

    if (name === "timeout") {
      if (!requireGuild(interaction)) return interaction.editReply("Server only command.");
      if (!hasPermission(interaction, PermissionFlagsBits.ModerateMembers)) return interaction.editReply("Moderate Members permission missing.");
      const member = interaction.options.getMember("user");
      if (!member) return interaction.editReply("User not in server.");
      const minutes = interaction.options.getInteger("minutes", true);
      await member.timeout(minutes * 60 * 1000);
      addLog({ ...baseLog, status: "success", action: "timed out" });
      return interaction.editReply(`🔇 **${member.user.tag}** timed out for ${minutes} minute(s).`);
    }

    if (name === "untimeout") {
      if (!requireGuild(interaction)) return interaction.editReply("Server only command.");
      if (!hasPermission(interaction, PermissionFlagsBits.ModerateMembers)) return interaction.editReply("Moderate Members permission missing.");
      const member = interaction.options.getMember("user");
      if (!member) return interaction.editReply("User not in server.");
      await member.timeout(null);
      addLog({ ...baseLog, status: "success", action: "timeout removed" });
      return interaction.editReply(`🔊 Timeout removed for **${member.user.tag}**.`);
    }

    if (name === "purge") {
      if (!requireGuild(interaction)) return interaction.editReply("Server only command.");
      if (!hasPermission(interaction, PermissionFlagsBits.ManageMessages)) return interaction.editReply("Manage Messages permission missing.");
      const amount = interaction.options.getInteger("amount", true);
      const deleted = await interaction.channel.bulkDelete(amount, true);
      addLog({ ...baseLog, status: "success", action: "messages purged" });
      return interaction.editReply(`🧹 Deleted ${deleted.size} message(s).`);
    }

    if (name === "userinfo") {
      const target = interaction.options.getUser("user") || interaction.user;
      return interaction.editReply(`**User:** ${target.tag}\n**ID:** ${target.id}`);
    }

    if (name === "serverinfo") {
      if (!guild) return interaction.editReply("Server only command.");
      return interaction.editReply(`**Server:** ${guild.name}\n**Members:** ${guild.memberCount}`);
    }

    const custom = commandMap.get(name);
    if (!custom) return interaction.editReply("Command not found.");
    return executeCustomCommand(custom, interaction, baseLog);

  } catch (error) {
    addLog({ ...baseLog, status: "error", error: safeError(error) });
    return interaction.editReply(`Command error: ${safeError(error)}`);
  }
}

// Prefix Command Handler (& prefix support for &help and 2000+ custom commands)
client.on("messageCreate", async message => {
  if (message.author.bot || !message.content.startsWith("&")) return;

  const args = message.content.slice(1).trim().split(/ +/);
  const cmdName = args.shift().toLowerCase();

  if (cmdName === "help") {
    return message.reply({ embeds: [getHelpEmbed()] });
  }

  if (cmdName === "ping") {
    return message.reply(`Pong! 🏓 ${client.ws.ping}ms`);
  }

  const custom = commandMap.get(cmdName);
  if (custom) {
    if (custom.type === "response") {
      return message.reply(custom.response.slice(0, 1900));
    } else {
      try {
        const textInput = args.join(" ");
        const answer = runCustomCode(custom.code, {
          user: message.author.username,
          userId: message.author.id,
          text: textInput,
          guildId: message.guildId || "",
          channelId: message.channelId
        });
        return message.reply(answer || "Command executed.");
      } catch (err) {
        return message.reply(`Error: ${safeError(err)}`);
      }
    }
  }
});

client.on("interactionCreate", async interaction => {
  if (!interaction.isChatInputCommand()) return;
  await handleInteraction(interaction);
});

client.once("ready", async () => {
  console.log(`Logged in as ${client.user.tag} (${commandMap.size} custom commands active)`);
  try {
    await registerCommands();
    console.log("Slash commands synchronized.");
  } catch (error) {
    console.error("Initial registration error:", error);
  }
});

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => console.log(`Dashboard running on port ${PORT}`));

client.login(process.env.DISCORD_TOKEN).catch(console.error);

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Fortex Bot Dashboard</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#0b1020;color:#e8ecf8;font:15px system-ui}
main{max-width:1050px;margin:28px auto;padding:16px}
.card{background:#141c31;border:1px solid #283451;border-radius:16px;padding:18px;margin:14px 0}
h1{margin:0 0 6px}
h2{margin-top:0}
p,.muted,small{color:#aab5cf}
label{display:block;margin:12px 0 6px}
input,textarea,select{width:100%;padding:12px;border-radius:9px;border:1px solid #354464;background:#0d1528;color:#fff}
textarea{min-height:115px;font-family:ui-monospace,monospace}
button{background:#7c5cff;color:white;border:0;border-radius:9px;padding:10px 15px;cursor:pointer;margin:8px 6px 0 0}
button.danger{background:#b83b55}
.row{display:flex;gap:12px;flex-wrap:wrap}
.row>*{flex:1;min-width:190px}
.item{border-top:1px solid #283451;padding:12px 0;overflow-wrap:anywhere}
.status{font-weight:700}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#0d1528;padding:12px;border-radius:9px;max-height:260px;overflow:auto}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
.stat{background:#0d1528;padding:14px;border-radius:10px}
.bad{color:#ff9cae}
.good{color:#9ce6b1}
</style>
</head>
<body>
<main>
<h1>⚡ Fortex Control Center</h1>
<p>Manage 1,000–2,000+ commands, connected servers & help list.</p>

<div class="card">
<label>Dashboard password</label>
<input id="password" type="password" placeholder="Your DASHBOARD_PASSWORD">
<button onclick="connect()">Connect dashboard</button>
<span id="status" class="status muted">Not connected</span>
</div>

<div id="overview" class="card">
<h2>Overview</h2>
<div class="grid">
<div class="stat">Bot: <b id="bot">Not connected</b></div>
<div class="stat">Servers: <b id="guildCount">—</b></div>
<div class="stat">Custom commands: <b id="commandCount">—</b></div>
</div>
</div>

<div class="card">
<h2>Bulk Generate Commands</h2>
<div class="row">
<div>
<label>Prefix</label>
<input id="bulkPrefix" value="c">
</div>
<div>
<label>Start number</label>
<input id="bulkStart" type="number" value="1">
</div>
<div>
<label>Count</label>
<input id="bulkCount" type="number" value="1000">
</div>
</div>
<label>Reply template ({i} = number)</label>
<input id="bulkTemplate" value="Fortex command #{i} active!">
<button onclick="bulkGenerate()">Generate Commands</button>
<span id="bulkMsg" class="muted"></span>
</div>

<div class="card">
<h2>Create / Edit Single Custom Command</h2>
<div class="row">
<div>
<label>Command name</label>
<input id="name" placeholder="hello">
</div>
<div>
<label>Description</label>
<input id="description" maxlength="100" placeholder="Say hello">
</div>
</div>
<label>Command type</label>
<select id="type" onchange="toggleType()">
<option value="response">Ready-made response</option>
<option value="code">Custom JavaScript code</option>
</select>
<div id="responseBox">
<label>Reply text</label>
<textarea id="response" placeholder="Hello from Fortex!"></textarea>
</div>
<div id="codeBox" style="display:none">
<label>JavaScript handler body</label>
<textarea id="code" placeholder='return "Hello " + input.user + "!";'></textarea>
</div>
<button onclick="saveCommand()">Save & Register Command</button>
<span id="message" class="muted"></span>
</div>
</main>
<script>
const $ = id => document.getElementById(id);
function headers() {
  return { 'Content-Type': 'application/json', 'x-dashboard-password': $('password').value };
}
async function api(url, options = {}) {
  const r = await fetch(url, { ...options, headers: { ...headers(), ...(options.headers || {}) } });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || 'Request failed');
  return d;
}
function toggleType() {
  const code = $('type').value === 'code';
  $('codeBox').style.display = code ? 'block' : 'none';
  $('responseBox').style.display = code ? 'none' : 'block';
}
async function connect() {
  try {
    const d = await api('/api/status');
    $('status').textContent = 'Connected';
    $('status').className = 'status good';
    $('bot').textContent = d.botReady ? 'Online as ' + d.botTag : 'Offline';
    $('guildCount').textContent = d.guildCount;
    $('commandCount').textContent = d.commandCount;
  } catch (e) {
    $('status').textContent = e.message;
    $('status').className = 'status bad';
  }
}
async function bulkGenerate() {
  try {
    const d = await api('/api/commands/bulk', {
      method: 'POST',
      body: JSON.stringify({
        prefix: $('bulkPrefix').value,
        start: Number($('bulkStart').value),
        count: Number($('bulkCount').value),
        responseTemplate: $('bulkTemplate').value
      })
    });
    $('bulkMsg').textContent = d.message;
    await connect();
  } catch (e) {
    $('bulkMsg').textContent = e.message;
  }
}
async function saveCommand() {
  try {
    const d = await api('/api/commands', {
      method: 'POST',
      body: JSON.stringify({
        name: $('name').value.trim(),
        description: $('description').value.trim(),
        type: $('type').value,
        response: $('response').value,
        code: $('code').value
      })
    });
    $('message').textContent = d.message;
    await connect();
  } catch (e) {
    $('message').textContent = e.message;
  }
}
</script>
</body>
</html>`;
