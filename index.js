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

app.get("/", (_req, res) =>
  res.type("html").send(DASHBOARD_HTML)
);

app.get("/api/status", requireDashboardAuth, (_req, res) => {
  const allCommands = [...commandMap.values()];
  res.json({
    botReady: client.isReady(),
    botTag: client.user?.tag || null,
    guildCount: client.guilds.cache.size,
    totalCommandCount: allCommands.length,
    commands: allCommands.slice(0, 200)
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
  return typeof name === "string" &&
    /^[a-z0-9_-]{1,32}$/.test(name);
}

function validDescription(description) {
  return typeof description === "string" &&
    description.trim().length >= 1 &&
    description.trim().length <= 100;
}

const BUILTIN_NAMES = new Set([
  "ask", "ban", "unban", "kick", "timeout", "untimeout",
  "purge", "userinfo", "serverinfo", "ping", "help", "cmd"
]);

const BUILTIN_HELP_ITEMS = [
  { name: "ask", desc: "Ask Fortex AI a question" },
  { name: "ban", desc: "Ban a member from this server" },
  { name: "unban", desc: "Unban a user by Discord ID" },
  { name: "kick", desc: "Kick a member from this server" },
  { name: "timeout", desc: "Timeout a member for given minutes" },
  { name: "untimeout", desc: "Remove a member's timeout" },
  { name: "purge", desc: "Delete recent messages (1-100)" },
  { name: "userinfo", desc: "Show information about a server member" },
  { name: "serverinfo", desc: "Show information about this server" },
  { name: "ping", desc: "Check Fortex latency and loaded command count" },
  { name: "help", desc: "Show all commands and what each command does" },
  { name: "cmd", desc: "Run any custom command by name (supports 1000-2000+ commands)" }
];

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

  if (type === "response" &&
      (typeof response !== "string" || !response.trim() || response.length > 1800)) {
    return res.status(400).json({
      error: "Response must be 1-1800 characters."
    });
  }

  if (type === "code" &&
      (typeof code !== "string" || !code.trim() || code.length > 3000)) {
    return res.status(400).json({
      error: "Code must be 1-3000 characters."
    });
  }

  const existing = commandMap.has(cleanName);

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
      action: existing
        ? "custom-command-updated"
        : "custom-command-created",
      command: cleanName,
      code: type === "code" ? code : null,
      status: "success"
    });

    res.json({
      ok: true,
      message: `Command saved (${commandMap.size} total). Use &${cleanName} or /cmd name:${cleanName}.`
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
    new SlashCommandBuilder().setName("ask").setDescription("Ask Fortex AI a question")
      .addStringOption(o => o.setName("question").setDescription("Your question").setRequired(true)),

    new SlashCommandBuilder().setName("ban").setDescription("Ban a member from this server")
      .addUserOption(o => o.setName("user").setDescription("Member to ban").setRequired(true))
      .addStringOption(o => o.setName("reason").setDescription("Reason for the ban").setMaxLength(400).setRequired(false)),

    new SlashCommandBuilder().setName("unban").setDescription("Unban a user by Discord ID")
      .addStringOption(o => o.setName("userid").setDescription("User ID to unban").setRequired(true))
      .addStringOption(o => o.setName("reason").setDescription("Reason for the unban").setMaxLength(400).setRequired(false)),

    new SlashCommandBuilder().setName("kick").setDescription("Kick a member from this server")
      .addUserOption(o => o.setName("user").setDescription("Member to kick").setRequired(true))
      .addStringOption(o => o.setName("reason").setDescription("Reason for the kick").setMaxLength(400).setRequired(false)),

    new SlashCommandBuilder().setName("timeout").setDescription("Timeout a member")
      .addUserOption(o => o.setName("user").setDescription("Member to timeout").setRequired(true))
      .addIntegerOption(o => o.setName("minutes").setDescription("Duration in minutes (1-40320)").setMinValue(1).setMaxValue(40320).setRequired(true))
      .addStringOption(o => o.setName("reason").setDescription("Reason").setMaxLength(400).setRequired(false)),

    new SlashCommandBuilder().setName("untimeout").setDescription("Remove a member's timeout")
      .addUserOption(o => o.setName("user").setDescription("Member to untimeout").setRequired(true))
      .addStringOption(o => o.setName("reason").setDescription("Reason").setMaxLength(400).setRequired(false)),

    new SlashCommandBuilder().setName("purge").setDescription("Delete recent messages (up to 100)")
      .addIntegerOption(o => o.setName("amount").setDescription("Number of messages (1-100)").setMinValue(1).setMaxValue(100).setRequired(true)),

    new SlashCommandBuilder().setName("userinfo").setDescription("Show information about a server member")
      .addUserOption(o => o.setName("user").setDescription("User to inspect").setRequired(false)),

    new SlashCommandBuilder().setName("serverinfo").setDescription("Show information about this server"),
    new SlashCommandBuilder().setName("ping").setDescription("Check Fortex latency"),
    new SlashCommandBuilder().setName("help").setDescription("Show Fortex commands"),
    new SlashCommandBuilder().setName("cmd").setDescription("Run custom command by name (1000-2000+)")
      .addStringOption(o => o.setName("name").setDescription("Command name").setRequired(true))
      .addStringOption(o => o.setName("text").setDescription("Optional text input").setRequired(false).setMaxLength(1000))
  ];

  // Discord global slash command limit is 100 per PUT request
  const remainingSlots = Math.max(0, 100 - commands.length);

  const custom = [...commandMap.values()]
    .slice(0, remainingSlots)
    .map(c => {
      const builder = new SlashCommandBuilder()
        .setName(c.name)
        .setDescription(c.description);

      if (c.type === "code") {
        builder.addStringOption(o =>
          o.setName("text")
            .setDescription("Optional text input")
            .setRequired(false)
            .setMaxLength(1000)
        );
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
    const rest = new REST({ version: "10" })
      .setToken(process.env.DISCORD_TOKEN);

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

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": process.env.GEMINI_API_KEY
    },
    body: JSON.stringify({
      contents: [{ parts: [{ text: question }] }]
    })
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.error?.message || "Gemini API request failed");
  }

  return (data.candidates?.[0]?.content?.parts || [])
    .map(p => p.text || "")
    .join("") || "I couldn't generate a reply.";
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

  const wrapped =
    `"use strict"; result = (function(input) { ${source}\n})(input);`;

  vm.runInNewContext(wrapped, sandbox, {
    timeout: 500,
    contextCodeGeneration: {
      strings: false,
      wasm: false
    }
  });

  if (typeof sandbox.result !== "string") {
    throw new Error("Your code must return a string.");
  }

  return sandbox.result.slice(0, 1800);
}

function buildHelpText(page = 1) {
  const customList = [...commandMap.values()];
  const builtInLines = BUILTIN_HELP_ITEMS.map(
    item => `• \`&${item.name}\` / \`/${item.name}\` — ${item.desc}`
  );

  const pageSize = 25;
  const totalPages = Math.max(1, Math.ceil(customList.length / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const startIdx = (safePage - 1) * pageSize;
  const slicedCustom = customList.slice(startIdx, startIdx + pageSize);

  const customLines = slicedCustom.length
    ? slicedCustom.map(
        c => `• \`&${c.name}\` (${c.type}) — ${c.description}`
      )
    : ["• No custom commands added yet."];

  const text = [
    "**⚡ Fortex Commands & What They Do**",
    "",
    "**Built-in Commands:**",
    ...builtInLines,
    "",
    `**Custom Commands (${customList.length} total | Page ${safePage}/${totalPages}):**`,
    ...customLines,
    "",
    "Tip: Use `&help 2` to see more custom commands, or `&<name>` / `/cmd name:<name>` to run any command."
  ].join("\n");

  return text.slice(0, 1950);
}

function hasPermission(interaction, permission) {
  return Boolean(interaction.memberPermissions?.has(permission));
}

function requireGuild(interaction) {
  return interaction.inGuild() && interaction.guild;
}

async function runCustomCommandEntry(custom, userObj, guildId, channelId, textInput) {
  if (custom.type === "response") {
    return custom.response.slice(0, 1900);
  }

  const answer = runCustomCode(custom.code, {
    user: userObj.username,
    userId: userObj.id,
    text: textInput || "",
    guildId: guildId || "",
    channelId: channelId || ""
  });

  return answer || "The custom command returned an empty reply.";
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
    ephemeral: [
      "ban", "unban", "kick",
      "timeout", "untimeout", "purge"
    ].includes(name)
  });

  try {
    if (name === "ping") {
      return interaction.editReply(
        `Pong! 🏓 ${client.ws.ping}ms | Loaded custom commands: ${commandMap.size}`
      );
    }

    if (name === "help") {
      return interaction.editReply(buildHelpText(1));
    }

    if (name === "cmd") {
      const targetName = interaction.options.getString("name", true).trim().toLowerCase();
      const extraText = interaction.options.getString("text") || "";
      const found = commandMap.get(targetName);

      if (!found) {
        return interaction.editReply(`Command \`${targetName}\` not found.`);
      }

      const replyText = await runCustomCommandEntry(
        found,
        interaction.user,
        interaction.guildId,
        interaction.channelId,
        extraText
      );

      addLog({
        ...baseLog,
        command: found.name,
        status: "success",
        action: `custom ${found.type} command via /cmd`,
        result: replyText
      });

      return interaction.editReply(replyText);
    }

    if (name === "ask") {
      const answer = await askGemini(
        interaction.options.getString("question", true)
      );

      addLog({
        ...baseLog,
        status: "success",
        result: "AI reply generated"
      });

      return interaction.editReply(answer.slice(0, 1900));
    }

    if (name === "ban") {
      if (!requireGuild(interaction)) {
        return interaction.editReply("This command only works in a server.");
      }

      if (!hasPermission(interaction, PermissionFlagsBits.BanMembers)) {
        return interaction.editReply("You need the **Ban Members** permission.");
      }

      const target = interaction.options.getUser("user", true);
      const reason =
        interaction.options.getString("reason") || `Banned by ${userTag}`;

      await interaction.guild.members.ban(target.id, { reason });

      addLog({
        ...baseLog,
        status: "success",
        target: `${target.tag} (${target.id})`,
        reason,
        action: "member banned"
      });

      return interaction.editReply(
        `🔨 **${target.tag}** has been banned.\nReason: ${reason}`
      );
    }

    if (name === "unban") {
      if (!requireGuild(interaction)) {
        return interaction.editReply("This command only works in a server.");
      }

      if (!hasPermission(interaction, PermissionFlagsBits.BanMembers)) {
        return interaction.editReply("You need the **Ban Members** permission.");
      }

      const userId = interaction.options.getString("userid", true);

      if (!/^\d{17,20}$/.test(userId)) {
        return interaction.editReply("Please enter a valid Discord user ID.");
      }

      const reason =
        interaction.options.getString("reason") || `Unbanned by ${userTag}`;

      await interaction.guild.bans.remove(userId, reason);

      addLog({
        ...baseLog,
        status: "success",
        targetId: userId,
        reason,
        action: "user unbanned"
      });

      return interaction.editReply(
        `✅ User **${userId}** has been unbanned.`
      );
    }

    if (name === "kick") {
      if (!requireGuild(interaction)) {
        return interaction.editReply("This command only works in a server.");
      }

      if (!hasPermission(interaction, PermissionFlagsBits.KickMembers)) {
        return interaction.editReply("You need the **Kick Members** permission.");
      }

      const target = interaction.options.getMember("user");
      const targetUser = interaction.options.getUser("user", true);

      if (!target) {
        return interaction.editReply("That user is not a member of this server.");
      }

      const reason =
        interaction.options.getString("reason") || `Kicked by ${userTag}`;

      await target.kick(reason);

      addLog({
        ...baseLog,
        status: "success",
        target: `${targetUser.tag} (${targetUser.id})`,
        reason,
        action: "member kicked"
      });

      return interaction.editReply(
        `👢 **${targetUser.tag}** has been kicked.\nReason: ${reason}`
      );
    }

    if (name === "timeout") {
      if (!requireGuild(interaction)) {
        return interaction.editReply("This command only works in a server.");
      }

      if (!hasPermission(interaction, PermissionFlagsBits.ModerateMembers)) {
        return interaction.editReply("You need the **Moderate Members** permission.");
      }

      const member = interaction.options.getMember("user");
      const targetUser = interaction.options.getUser("user", true);

      if (!member) {
        return interaction.editReply("That user is not a member of this server.");
      }

      const minutes = interaction.options.getInteger("minutes", true);
      const reason =
        interaction.options.getString("reason") || `Timed out by ${userTag}`;

      await member.timeout(minutes * 60 * 1000, reason);

      addLog({
        ...baseLog,
        status: "success",
        target: `${targetUser.tag} (${targetUser.id})`,
        reason,
        action: "member timed out",
        durationMinutes: minutes
      });

      return interaction.editReply(
        `🔇 **${targetUser.tag}** timed out for ${minutes} minute(s).`
      );
    }

    if (name === "untimeout") {
      if (!requireGuild(interaction)) {
        return interaction.editReply("This command only works in a server.");
      }

      if (!hasPermission(interaction, PermissionFlagsBits.ModerateMembers)) {
        return interaction.editReply("You need the **Moderate Members** permission.");
      }

      const member = interaction.options.getMember("user");
      const targetUser = interaction.options.getUser("user", true);

      if (!member) {
        return interaction.editReply("That user is not a member of this server.");
      }

      const reason =
        interaction.options.getString("reason") || `Timeout removed by ${userTag}`;

      await member.timeout(null, reason);

      addLog({
        ...baseLog,
        status: "success",
        target: `${targetUser.tag} (${targetUser.id})`,
        reason,
        action: "timeout removed"
      });

      return interaction.editReply(
        `🔊 Timeout removed for **${targetUser.tag}**.`
      );
    }

    if (name === "purge") {
      if (!requireGuild(interaction)) {
        return interaction.editReply("This command only works in a server.");
      }

      if (!hasPermission(interaction, PermissionFlagsBits.ManageMessages)) {
        return interaction.editReply("You need the **Manage Messages** permission.");
      }

      const amount = interaction.options.getInteger("amount", true);
      const deleted = await interaction.channel.bulkDelete(amount, true);

      addLog({
        ...baseLog,
        status: "success",
        action: "messages purged",
        requested: amount,
        deleted: deleted.size
      });

      return interaction.editReply(
        `🧹 Deleted ${deleted.size} message(s). Messages older than 14 days cannot be bulk deleted.`
      );
    }

    if (name === "userinfo") {
      const target =
        interaction.options.getUser("user") || interaction.user;

      const member = guild
        ? await guild.members.fetch(target.id).catch(() => null)
        : null;

      const joined = member?.joinedAt
        ? `<t:${Math.floor(member.joinedAt.getTime() / 1000)}:R>`
        : "Unknown";

      addLog({
        ...baseLog,
        status: "success",
        action: "user info viewed",
        targetId: target.id
      });

      return interaction.editReply(
        `**User:** ${target.tag}\n**ID:** ${target.id}\n**Created:** <t:${Math.floor(target.createdAt.getTime() / 1000)}:R>\n**Joined:** ${joined}`
      );
    }

    if (name === "serverinfo") {
      if (!guild) {
        return interaction.editReply("This command only works in a server.");
      }

      addLog({
        ...baseLog,
        status: "success",
        action: "server info viewed"
      });

      return interaction.editReply(
        `**${guild.name}**\n**Server ID:** ${guild.id}\n**Members:** ${guild.memberCount}\n**Owner ID:** ${guild.ownerId}\n**Created:** <t:${Math.floor(guild.createdTimestamp / 1000)}:R>`
      );
    }

    const custom = commandMap.get(name);

    if (!custom) {
      return interaction.editReply(
        "Command not found. Refresh commands from the dashboard."
      );
    }

    const replyText = await runCustomCommandEntry(
      custom,
      interaction.user,
      interaction.guildId,
      interaction.channelId,
      interaction.options.getString("text") || ""
    );

    addLog({
      ...baseLog,
      status: "success",
      action: custom.type === "response" ? "custom response command" : "custom JavaScript executed",
      code: custom.type === "code" ? custom.code : undefined,
      result: replyText
    });

    return interaction.editReply(replyText);

  } catch (error) {
    addLog({
      ...baseLog,
      status: "error",
      error: safeError(error)
    });

    console.error(`Command /${name} failed:`, error);

    return interaction.editReply(
      `Command failed: ${safeError(error)}`.slice(0, 1900)
    );
  }
}

client.on("messageCreate", async message => {
  if (message.author.bot || !message.content.startsWith("&")) return;

  const parts = message.content.slice(1).trim().split(/\s+/);
  const cmdName = (parts.shift() || "").toLowerCase();
  if (!cmdName) return;

  if (cmdName === "help") {
    const pageNum = Number(parts[0]) || 1;
    return message.reply(buildHelpText(pageNum));
  }

  if (cmdName === "ping") {
    return message.reply(`Pong! 🏓 ${client.ws.ping}ms | Loaded custom commands: ${commandMap.size}`);
  }

  const custom = commandMap.get(cmdName);
  if (!custom) return;

  try {
    const textInput = parts.join(" ");
    const replyText = await runCustomCommandEntry(
      custom,
      message.author,
      message.guildId,
      message.channelId,
      textInput
    );

    addLog({
      kind: "prefix-command",
      command: custom.name,
      user: message.author.tag,
      userId: message.author.id,
      guild: message.guild?.name || "DM",
      guildId: message.guildId || null,
      channelId: message.channelId,
      status: "success",
      result: replyText
    });

    return message.reply(replyText);
  } catch (error) {
    addLog({
      kind: "prefix-command",
      command: custom.name,
      user: message.author.tag,
      userId: message.author.id,
      guild: message.guild?.name || "DM",
      guildId: message.guildId || null,
      channelId: message.channelId,
      status: "error",
      error: safeError(error)
    });

    return message.reply(`Command failed: ${safeError(error)}`.slice(0, 1900));
  }
});

client.on("interactionCreate", async interaction => {
  if (!interaction.isChatInputCommand()) return;
  await handleInteraction(interaction);
});

client.on("guildCreate", guild => {
  addLog({
    kind: "server",
    action: "bot-added-to-server",
    guild: guild.name,
    guildId: guild.id,
    status: "success"
  });
});

client.on("guildDelete", guild => {
  addLog({
    kind: "server",
    action: "bot-removed-from-server",
    guild: guild.name,
    guildId: guild.id,
    status: "info"
  });
});

client.once("ready", async () => {
  console.log(`Logged in as ${client.user.tag}`);

  addLog({
    kind: "system",
    action: "bot-started",
    bot: client.user.tag,
    status: "success"
  });

  try {
    await registerCommands();

    console.log("Slash commands registered.");

    addLog({
      kind: "system",
      action: "slash-commands-registered",
      status: "success"
    });

  } catch (error) {
    console.error("Initial command registration failed:", error);

    addLog({
      kind: "system",
      action: "slash-command-registration-failed",
      status: "error",
      error: safeError(error)
    });
  }
});

client.on("error", error => {
  console.error("Discord client error:", error);

  addLog({
    kind: "system",
    action: "discord-client-error",
    status: "error",
    error: safeError(error)
  });
});

const PORT = Number(process.env.PORT || 3000);

app.listen(PORT, () => {
  console.log(`Dashboard listening on port ${PORT}`);
});

client.login(process.env.DISCORD_TOKEN).catch(error => {
  console.error("Discord login failed:", error);

  addLog({
    kind: "system",
    action: "discord-login-failed",
    status: "error",
    error: safeError(error)
  });
});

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
textarea{min-height:125px;font-family:ui-monospace,monospace}
button{background:#7c5cff;color:white;border:0;border-radius:9px;padding:10px 15px;cursor:pointer;margin:8px 6px 0 0}
button.danger{background:#b83b55}
.row{display:flex;gap:12px;flex-wrap:wrap}
.row>*{flex:1;min-width:190px}
.item{border-top:1px solid #283451;padding:12px 0;overflow-wrap:anywhere}
.pill{color:#9ce6b1}
.status{font-weight:700}
pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#0d1528;padding:12px;border-radius:9px;max-height:260px;overflow:auto}
.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:10px}
.stat{background:#0d1528;padding:14px;border-radius:10px}
.bad{color:#ff9cae}
.good{color:#9ce6b1}
.tiny{font-size:12px}
</style>
</head>

<body>
<main>

<h1>⚡ Fortex Control Center</h1>
<p>Manage commands, connected servers and activity history.</p>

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
<h2>Create / Edit Custom Command</h2>

<div class="row">
<div>
<label>Command name (lowercase)</label>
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

<small>
Available: input.user, input.userId, input.text, input.guildId, input.channelId.
Code must return a string. Custom JavaScript is risky: only use code you wrote and keep this dashboard private.
</small>
</div>

<button onclick="saveCommand()">Save & Register Command</button>
<span id="message" class="muted"></span>
</div>

<div class="card">
<h2>Built-in commands</h2>
<p>
/ask /ban /unban /kick /timeout /untimeout /purge /userinfo /serverinfo /ping /help
</p>
<p class="tiny">
Moderation commands require the matching Discord permissions.
The bot also needs the matching permissions and role position.
</p>
</div>

<div class="card">
<h2>Custom commands</h2>
<div id="commands" class="muted">Connect to load commands.</div>
</div>

<div class="card">
<h2>Connected Discord servers</h2>
<button onclick="loadGuilds()">Refresh servers</button>
<div id="guilds" class="muted">Connect to load servers.</div>
</div>

<div class="card">
<h2>Activity & execution logs</h2>
<button onclick="loadLogs()">Refresh logs</button>
<div id="logs" class="muted">Connect to load logs.</div>
</div>

</main>

<script>
const $ = id => document.getElementById(id);

function headers() {
  return {
    'Content-Type': 'application/json',
    'x-dashboard-password': $('password').value
  };
}

async function api(url, options = {}) {
  const r = await fetch(url, {
    ...options,
    headers: {
      ...headers(),
      ...(options.headers || {})
    }
  });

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

    $('bot').textContent = d.botReady
      ? 'Online as ' + d.botTag
      : 'Starting / offline';

    $('guildCount').textContent = d.guildCount;
    $('commandCount').textContent = d.commands.length;

    renderCommands(d.commands);

    await Promise.all([
      loadGuilds(),
      loadLogs()
    ]);

  } catch (e) {
    $('status').textContent = e.message;
    $('status').className = 'status bad';
  }
}

function renderCommands(items) {
  $('commands').innerHTML = '';

  if (!items.length) {
    $('commands').textContent = 'No custom commands yet.';
    return;
  }

  items.forEach(c => {
    const div = document.createElement('div');
    div.className = 'item';

    const title = document.createElement('strong');
    title.textContent = '/' + c.name + ' — ' + c.description;

    const type = document.createElement('div');
    type.className = 'muted';

    type.textContent = 'Type: ' + c.type +
      (c.updatedAt
        ? ' | Updated: ' + new Date(c.updatedAt).toLocaleString()
        : '');

    div.append(title, type);

    if (c.type === 'code') {
      const pre = document.createElement('pre');
      pre.textContent = c.code || '';
      div.append(pre);
    }

    const edit = document.createElement('button');
    edit.textContent = 'Edit';

    edit.onclick = () => {
      $('name').value = c.name;
      $('description').value = c.description;
      $('type').value = c.type;
      $('response').value = c.response || '';
      $('code').value = c.code || '';

      toggleType();

      window.scrollTo({
        top: 0,
        behavior: 'smooth'
      });
    };

    const del = document.createElement('button');
    del.textContent = 'Delete';
    del.className = 'danger';

    del.onclick = async () => {
      if (!confirm('Delete /' + c.name + '?')) return;

      try {
        await api('/api/commands/' + encodeURIComponent(c.name), {
          method: 'DELETE'
        });

        await connect();

      } catch (e) {
        alert(e.message);
      }
    };

    div.append(edit, del);
    $('commands').append(div);
  });
}

async function saveCommand() {
  try {
    const type = $('type').value;

    const body = {
      name: $('name').value.trim(),
      description: $('description').value.trim(),
      type,
      response: $('response').value,
      code: $('code').value
    };

    const d = await api('/api/commands', {
      method: 'POST',
      body: JSON.stringify(body)
    });

    $('message').textContent = d.message;

    await connect();

  } catch (e) {
    $('message').textContent = e.message;
  }
}

async function loadGuilds() {
  try {
    const d = await api('/api/guilds');

    $('guilds').innerHTML = '';

    if (!d.guilds.length) {
      $('guilds').textContent = 'Bot is not in any servers.';
      return;
    }

    d.guilds.forEach(g => {
      const div = document.createElement('div');
      div.className = 'item';

      const b = document.createElement('b');
      b.textContent = g.name;

      const p = document.createElement('div');
      p.className = 'muted';

      p.textContent =
        'ID: ' + g.id +
        ' | Members: ' + (g.memberCount ?? 'Unknown') +
        ' | Owner ID: ' + g.ownerId;

      div.append(b, p);
      $('guilds').append(div);
    });

  } catch (e) {
    $('guilds').textContent = e.message;
  }
}

async function loadLogs() {
  try {
    const d = await api('/api/logs');

    $('logs').innerHTML = '';

    if (!d.logs.length) {
      $('logs').textContent = 'No activity yet.';
      return;
    }

    d.logs.forEach(l => {
      const div = document.createElement('div');
      div.className = 'item';

      const head = document.createElement('b');

      head.textContent =
        (l.status || 'info').toUpperCase() +
        ' — ' +
        (l.action || l.command || l.kind || 'event');

      const meta = document.createElement('div');
      meta.className = 'muted';

      meta.textContent =
        new Date(l.time).toLocaleString() +
        ' | User: ' + (l.user || 'system/dashboard') +
        ' | Server: ' + (l.guild || '—') +
        ' (' + (l.guildId || '—') + ')';

      div.append(head, meta);

      if (l.command) {
        const c = document.createElement('div');
        c.textContent = 'Command: /' + l.command;
        div.append(c);
      }

      if (l.target || l.targetId) {
        const t = document.createElement('div');
        t.textContent = 'Target: ' + (l.target || l.targetId);
        div.append(t);
      }

      if (l.reason) {
        const r = document.createElement('div');
        r.textContent = 'Reason: ' + l.reason;
        div.append(r);
      }

      if (l.code) {
        const pre = document.createElement('pre');
        pre.textContent = 'Code executed:\n' + l.code;
        div.append(pre);
      }

      if (l.result) {
        const pre = document.createElement('pre');
        pre.textContent = 'Result: ' + l.result;
        div.append(pre);
      }

      if (l.error) {
        const er = document.createElement('div');
        er.className = 'bad';
        er.textContent = 'Error: ' + l.error;
        div.append(er);
      }

      $('logs').append(div);
    });

  } catch (e) {
    $('logs').textContent = e.message;
  }
}
</script>
</body>
</html>`;
