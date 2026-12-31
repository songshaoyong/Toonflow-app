#!/usr/bin/env node
// toonflow CLI 薄客户端：只调服务端事务 API，绝不直写画布 JSON。
// 画布 agent 工具与本客户端共用同一 argv 执行面（同一个 CLI）。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

const argv = process.argv.slice(2);
const jsonMode = argv.includes("-j") || argv.includes("--json") || process.env.TOONFLOW_FORMAT === "json";
const cleanArgv = argv.filter(item => item !== "-j" && item !== "--json");

function findBinding(start = process.cwd()) {
  let dir = resolve(start);
  for (;;) {
    const file = join(dir, ".toonflow", "config.json");
    if (existsSync(file)) {
      try { return { dir, config: JSON.parse(readFileSync(file, "utf8")) }; } catch { /* 继续向上 */ }
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function flagValue(name) {
  const index = cleanArgv.indexOf(`--${name}`);
  if (index >= 0) return cleanArgv[index + 1];
  const inline = cleanArgv.find(item => item.startsWith(`--${name}=`));
  return inline ? inline.slice(name.length + 3) : undefined;
}

function readPromptFile(spec) {
  const [file, anchor] = spec.split("#");
  const text = readFileSync(resolve(process.cwd(), file), "utf8");
  if (!anchor) return text.trim();
  const pattern = new RegExp(`^#{1,6}\\s*${anchor}\\s*$`, "m");
  const match = pattern.exec(text);
  if (!match) throw new Error(`prompt-file 找不到锚点 #${anchor}：${file}`);
  const rest = text.slice(match.index + match[0].length);
  const next = /^#{1,6}\s+/m.exec(rest);
  return (next ? rest.slice(0, next.index) : rest).trim();
}

// --prompt-file 本地文件即状态：客户端读内容提交，服务端账本权威
function expandPromptFiles(args) {
  const out = [];
  for (let index = 0; index < args.length; index++) {
    if (args[index] === "--prompt-file" && args[index + 1]) {
      out.push("--prompt", readPromptFile(args[index + 1]));
      index++;
    } else {
      out.push(args[index]);
    }
  }
  return out;
}

async function readStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

function printEnvelope(envelope) {
  if (jsonMode) {
    console.log(JSON.stringify(envelope, null, 2));
    return;
  }
  if (envelope.error) {
    console.error(`错误 ${envelope.error.code}: ${envelope.error.message}`);
    console.error(`提示: ${envelope.error.hint}`);
    console.error(`命令ID: ${envelope.context.invocationId}`);
    return;
  }
  const data = envelope.data;
  if (data?.help) console.log(data.help);
  else console.log(JSON.stringify(data, null, 2));
  console.log(`命令ID: ${envelope.context.invocationId}`);
}

async function main() {
  if (!cleanArgv.length || cleanArgv[0] === "--help" || cleanArgv[0] === "help") {
    // help 也走服务端注册表，保证与 agent 工具同一事实源；连不上时给本地简版
    const binding = findBinding();
    const server = flagValue("server") ?? binding?.config.server ?? process.env.TOONFLOW_SERVER ?? "http://127.0.0.1:3000";
    try {
      const response = await fetch(`${server}/api/cli/run`, {
        method: "POST", headers: { "content-type": "application/json", "x-toonflow-workspace": "1", origin: server },
        body: JSON.stringify({ directory: binding?.config.workspace ?? process.cwd(), argv: ["--help"] }),
      });
      const body = await response.json();
      printEnvelope(body.data);
      return body.data.exitCode ?? 0;
    } catch {
      console.log("toonflow — Toonflow 画布 CLI\n工作流: init → model list → batch → credit estimate → credit approve → node run → node result\n服务端未连接，先 toonflow init --workspace <目录> --server <地址>");
      return 0;
    }
  }

  if (cleanArgv[0] === "init") {
    const workspace = resolve(flagValue("workspace") ?? process.cwd());
    const server = flagValue("server") ?? process.env.TOONFLOW_SERVER ?? "http://127.0.0.1:3000";
    mkdirSync(join(process.cwd(), ".toonflow"), { recursive: true });
    const config = { server, workspace, providerId: flagValue("provider"), modelId: flagValue("model") };
    writeFileSync(join(process.cwd(), ".toonflow", "config.json"), `${JSON.stringify(config, null, 2)}\n`);
    console.log(`已绑定: workspace=${workspace} server=${server}`);
    console.log("下一步: toonflow canvas get");
    return 0;
  }

  const binding = findBinding();
  const server = flagValue("server") ?? binding?.config.server ?? process.env.TOONFLOW_SERVER ?? "http://127.0.0.1:3000";
  const workspace = flagValue("workspace") ?? binding?.config.workspace ?? process.cwd();

  if (cleanArgv[0] === "agent" && cleanArgv[1] === "dispatch") {
    const promptFile = flagValue("prompt-file");
    const prompt = promptFile ? readPromptFile(promptFile) : flagValue("prompt");
    const budget = Number(flagValue("budget") ?? 0);
    if (!prompt || !budget) {
      console.error("错误 PARAM_INVALID: agent dispatch 须 --prompt-file 与 --budget（积分上限必填）");
      return 2;
    }
    const response = await fetch(`${server}/api/agent`, {
      method: "POST", headers: { "content-type": "application/json", "x-toonflow-workspace": "1", origin: server },
      body: JSON.stringify({
        prompt, directory: workspace,
        providerId: flagValue("provider") ?? binding?.config.providerId ?? "deepSeek",
        modelId: flagValue("model") ?? binding?.config.modelId ?? "deepseek-v4-pro",
        budget: { maxCredits: budget },
      }),
    });
    const text = await response.text();
    console.log(text.trim().split("\n").slice(-20).join("\n"));
    return response.ok ? 0 : 5;
  }

  const stdinText = cleanArgv[0] === "batch" ? expandBatchPromptFiles(await readStdin()) : "";
  const response = await fetch(`${server}/api/cli/run`, {
    method: "POST", headers: { "content-type": "application/json", "x-toonflow-workspace": "1", origin: server },
    body: JSON.stringify({ directory: workspace, argv: expandPromptFiles(cleanArgv), stdinText, actor: "external-ai" }),
  });
  const body = await response.json().catch(() => null);
  if (!body?.data) {
    console.error(`错误 INTERNAL: 服务端无有效响应（HTTP ${response.status}），是否扣费未知时先 node result 续查`);
    return 6;
  }
  printEnvelope(body.data);
  return body.data.exitCode ?? (body.data.error ? 5 : 0);
}

function expandBatchPromptFiles(text) {
  return text.split(/\r?\n/).map(line => {
    const match = /--prompt-file\s+(\S+)/.exec(line);
    if (!match) return line;
    const prompt = readPromptFile(match[1]).replace(/"/g, "'");
    return line.replace(match[0], `--prompt "${prompt}"`);
  }).join("\n");
}

main().then(code => process.exit(code)).catch(error => {
  console.error(`错误 INTERNAL: ${error.message}；是否扣费未知时先 node result 续查，绝不重提`);
  process.exit(6);
});
