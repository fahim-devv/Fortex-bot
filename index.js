require("dotenv").config();
const express = require("express");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const {
  Client, GatewayIntentBits, REST, Routes,
  SlashCommandBuilder
} = require("discord.js");

const required = ["DISCORD_TOKEN", "CLIENT_ID", "DASHBOARD_PASSWORD"];
for (const key of required) {
  if (!process.env[key]) {
    console.error(`Missing ${key}. Add it to your hosting environment variables.`);
    process.exit(1);
  }
}

const DATA_DIR = path.join(__dirname, "data");
const COMMANDS_FILE = path.join(DATA_DIR, "commands.json");
fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(COMMANDS_FILE)) fs.writeFileSync(COMMANDS_FILE, "[]");

function loadCommands() {
  try { return JSON.parse(fs.readFileSync(COMMANDS_FILE, "utf8")); }
  catch { return []; }
}
function saveCommands(commands) {
  fs.writeFileSync(COMMANDS_FILE, JSON.stringify(commands, null, 2));
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
const app = express();
app.use(express.json({ limit: "40kb" }));

// Simple password-protected dashboard. Use HTTPS on your hosting provider.
function requireDashboardAuth(req, res, next) {
  const supplied = req.get("x-dashboard-password") || req.query.password;
  if (supplied !== process.env.DASHBOARD_PASSWORD) {
    return res.status(401).json({ error: "Unauthorized. Check dashboard password." });
  }
  next();
}

app.get("/", (_req, res) => res.type("html").send(DASHBOARD_HTML));
app.get("/api/status", requireDashboardAuth, (_req, res) => {
  res.json({
    botReady: client.isReady(),
    botTag: client.user?.tag || null,
    commands: loadCommands()
  });
});

function validName(name) {
  return typeof name === "string" && /^[a-z0-9_-]{1,32}$/.test(name);
}
function validDescription(description) {
  return typeof description === "string" && description.trim().length >= 1 &&
    description.trim().length <= 100;
}

// Command types:
// response = safe text response
// code = owner-written JavaScript expression that must return a string.
// Code runs in a restricted VM context with a timeout. Do not expose dashboard access.
app.post("/api/commands", requireDashboardAuth, async (req, res) => {
  const { name, description, type, response, code } = req.body || {};
  if (!validName(name) || !validDescription(description)) {
    return res.status(400).json({ error: "Use a lowercase command name (1-32 chars) and description (1-100 chars)." });
  }
  if (!["response", "code"].includes(type)) {
    return res.status(400).json({ error: "Type must be response or code." });
  }
  if (type === "response" && (typeof response !== "string" || !response.trim() || response.length > 1800)) {
    return res.status(400).json({ error: "Response must be 1-1800 characters." });
  }
  if (type === "code" && (typeof code !== "string" || !code.trim() || code.length > 3000)) {
    return res.status(400).json({ error: "Code must be 1-3000 characters." });
  }

  const commands = loadCommands();
  const existing = commands.findIndex(c => c.name === name);
  const item = { name, description: description.trim(), type,
    response: type === "response" ? response : "",
    code: type === "code" ? code : "" };
  if (existing >= 0) commands[existing] = item;
  else commands.push(item);
  saveCommands(commands);
  try {
    await registerCommands();
    res.json({ ok: true, message: "Command saved and registered. It may take a short time to appear in Discord." });
  } catch (err) {
    console.error("Command registration failed:", err);
    res.status(500).json({ error: "Saved, but registration failed: " + err.message });
  }
});

app.delete("/api/commands/:name", requireDashboardAuth, async (req, res) => {
  const commands = loadCommands().filter(c => c.name !== req.params.name);
  saveCommands(commands);
  try {
    await registerCommands();
    res.json({ ok: true, message: "Command deleted and Discord commands refreshed." });
  } catch (err) {
    res.status(500).json({ error: "Deleted locally, but Discord refresh failed: " + err.message });
  }
});

function buildSlashCommands() {
  const builtins = [
    new SlashCommandBuilder().setName("ask")
      .setDescription("Ask the AI a question")
      .addStringOption(o => o.setName("question").setDescription("Your question").setRequired(true))
  ];
  const custom = loadCommands().map(c =>
    new SlashCommandBuilder().setName(c.name).setDescription(c.description)
  );
  return [...builtins, ...custom].map(c => c.toJSON());
}

let registering = false;
async function registerCommands() {
  if (registering) return;
  registering = true;
  try {
    const rest = new REST({ version: "10" }).setToken(process.env.DISCORD_TOKEN);
    await rest.put(Routes.applicationCommands(process.env.CLIENT_ID), {
      body: buildSlashCommands()
    });
  } finally { registering = false; }
}

async function askGemini(question) {
  if (!process.env.GEMINI_API_KEY) return "AI is not configured yet. Add GEMINI_API_KEY in hosting environment variables.";
  const model = process.env.GEMINI_MODEL || "gemini-2.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({ contents: [{ parts: [{ text: question }] }] })
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error?.message || "Gemini API request failed");
  return (data.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("") || "I couldn't generate a reply.";
}

function runCustomCode(source, input) {
  // This is a convenience restriction, NOT a hardened security sandbox.
  // Only the bot owner should be allowed to use the dashboard.
  const sandbox = Object.create(null);
  sandbox.input = Object.freeze({ user: input.user, text: input.text });
  sandbox.result = "";
  const wrapped = `"use strict"; result = (function(input) { ${source}\n})(input);`;
  vm.runInNewContext(wrapped, sandbox, {
    timeout: 500,
    contextCodeGeneration: { strings: false, wasm: false }
  });
  if (typeof sandbox.result !== "string") throw new Error("Your code must return a string.");
  return sandbox.result.slice(0, 1800);
}

client.on("interactionCreate", async interaction => {
  if (!interaction.isChatInputCommand()) return;
  await interaction.deferReply();
  try {
    if (interaction.commandName === "ask") {
      const question = interaction.options.getString("question", true);
      const answer = await askGemini(question);
      return interaction.editReply(answer.slice(0, 1900));
    }
    const command = loadCommands().find(c => c.name === interaction.commandName);
    if (!command) return interaction.editReply("This command no longer exists. Refresh commands from the dashboard.");
    if (command.type === "response") return interaction.editReply(command.response.slice(0, 1900));
    const answer = runCustomCode(command.code, {
      user: interaction.user.username,
      text: ""
    });
    return interaction.editReply(answer || "The custom command returned an empty reply.");
  } catch (err) {
    console.error(err);
    return interaction.editReply("Sorry, something went wrong while running that command.");
  }
});

client.once("ready", async () => {
  console.log(`Logged in as ${client.user.tag}`);
  try { await registerCommands(); console.log("Slash commands registered."); }
  catch (err) { console.error("Initial command registration failed:", err); }
});

const PORT = Number(process.env.PORT || 3000);
app.listen(PORT, () => console.log(`Dashboard listening on port ${PORT}`));
client.login(process.env.DISCORD_TOKEN);

const DASHBOARD_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Flexi AI Dashboard</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#0b1020;color:#e8ecf8;font:15px system-ui}
main{max-width:900px;margin:35px auto;padding:20px}.card{background:#141c31;border:1px solid #283451;border-radius:16px;padding:20px;margin:16px 0}
h1{margin:0 0 6px}p,.muted{color:#aab5cf}label{display:block;margin:12px 0 6px}
input,textarea,select{width:100%;padding:12px;border-radius:9px;border:1px solid #354464;background:#0d1528;color:#fff}
textarea{min-height:120px;font-family:ui-monospace,monospace}button{background:#7c5cff;color:white;border:0;border-radius:9px;padding:11px 16px;cursor:pointer;margin:8px 6px 0 0}
button.danger{background:#b83b55}.row{display:flex;gap:12px;flex-wrap:wrap}.row>*{flex:1;min-width:180px}
.item{border-top:1px solid #283451;padding:12px 0}.pill{color:#9ce6b1}.status{font-weight:700}
small{color:#aab5cf}pre{white-space:pre-wrap;background:#0d1528;padding:12px;border-radius:9px}
</style></head><body><main>
<h1>⚡ Flexi AI Dashboard</h1><p>Manage slash commands for your Discord bot.</p>
<div class="card"><label>Dashboard password</label><input id="password" type="password" placeholder="Your DASHBOARD_PASSWORD">
<button onclick="loadStatus()">Connect dashboard</button><span id="status" class="status muted">Not connected</span></div>
<div class="card"><h2>Create / Edit Command</h2>
<div class="row"><div><label>Command name</label><input id="name" placeholder="hello"></div><div><label>Description</label><input id="description" maxlength="100" placeholder="Say hello"></div></div>
<label>Command type</label><select id="type" onchange="toggleType()"><option value="response">Ready-made response</option><option value="code">Custom JavaScript code</option></select>
<div id="responseBox"><label>Reply text</label><textarea id="response" placeholder="Hello from Flexi AI!"></textarea></div>
<div id="codeBox" style="display:none"><label>JavaScript handler body</label><textarea id="code" placeholder='return "Hello " + input.user + "!";'></textarea>
<small>Available: input.user. Your code must return a string. Do not use require, process, network, or secrets. Only trusted bot owners should access this dashboard.</small></div>
<button onclick="saveCommand()">Save & Register Command</button><span id="message" class="muted"></span>
</div>
<div class="card"><h2>Commands</h2><div id="commands" class="muted">Connect to load commands.</div></div>
<div class="card"><h2>Bot status</h2><div id="botstatus" class="muted">Not connected</div></div>
</main><script>
const $=id=>document.getElementById(id);
function headers(){return {'Content-Type':'application/json','x-dashboard-password':$('password').value}}
function toggleType(){const code=$('type').value==='code';$('codeBox').style.display=code?'block':'none';$('responseBox').style.display=code?'none':'block'}
async function api(url,options={}){const r=await fetch(url,{...options,headers:{...headers(),...(options.headers||{})}});const d=await r.json();if(!r.ok)throw new Error(d.error||'Request failed');return d}
async function loadStatus(){try{const d=await api('/api/status');$('status').textContent='Connected';$('status').className='status pill';$('botstatus').textContent=d.botReady?'Online as '+d.botTag:'Bot is starting / offline';render(d.commands)}catch(e){$('status').textContent=e.message}}
function render(items){$('commands').innerHTML='';if(!items.length){$('commands').textContent='No custom commands yet.';return}
items.forEach(c=>{const div=document.createElement('div');div.className='item';const title=document.createElement('strong');title.textContent='/'+c.name+' — '+c.description;const type=document.createElement('div');type.className='muted';type.textContent='Type: '+c.type;const edit=document.createElement('button');edit.textContent='Edit';edit.onclick=()=>{ $('name').value=c.name;$('description').value=c.description;$('type').value=c.type;$('response').value=c.response||'';$('code').value=c.code||'';toggleType();window.scrollTo({top:0,behavior:'smooth'})};const del=document.createElement('button');del.textContent='Delete';del.className='danger';del.onclick=async()=>{if(!confirm('Delete /'+c.name+'?'))return;try{await api('/api/commands/'+encodeURIComponent(c.name),{method:'DELETE'});await loadStatus()}catch(e){alert(e.message)}};div.append(title,type,edit,del);$('commands').append(div)})}
async function saveCommand(){try{const type=$('type').value;const body={name:$('name').value.trim(),description:$('description').value.trim(),type,response:$('response').value,code:$('code').value};const d=await api('/api/commands',{method:'POST',body:JSON.stringify(body)});$('message').textContent=d.message;await loadStatus()}catch(e){$('message').textContent=e.message}}
</script></body></html>`;
