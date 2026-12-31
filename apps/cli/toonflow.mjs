#!/usr/bin/env node
// toonflow CLI 薄客户端：只调服务端事务 API，绝不直写画布 JSON。
// 画布 agent 工具与本客户端共用同一 argv 执行面（同一个 CLI）。
import { existsSync, mkdirSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";

const cliVersion = "1.3.0";
const argv = process.argv.slice(2);

// bool 开关统一解析（与服务端同一语义）：--json/--json=true 生效，--json=false 不生效，
// --json=<其他值> 报错；最后一个为准。
function boolFlagState(name, short) {
  let state = false;
  for (const item of argv) {
    if (item === `--${name}` || (short && item === short)) state = true;
    else if (item.startsWith(`--${name}=`)) {
      const value = item.slice(name.length + 3);
      if (value !== "true" && value !== "false") {
        writeSync(2, `错误 PARAM_INVALID: --${name} 是开关，只接受 --${name}、--${name}=true 或 --${name}=false（收到 =${value}）\n`);
        process.exit(2);
      }
      state = value === "true";
    }
  }
  return state;
}
const jsonMode = boolFlagState("json", "-j") || process.env.TOONFLOW_FORMAT === "json";
const fullMode = boolFlagState("full");
const helpMode = boolFlagState("help", "-h");
// --server/--workspace 是客户端绑定参数，消费后不进服务端 argv（放命令前/后都行）
const cleanArgv = [];
for (let index = 0; index < argv.length; index++) {
  const item = argv[index];
  if (item === "-j" || item === "--json") continue;
  if (item === "--server" || item === "--workspace") { index++; continue; }
  if (item.startsWith("--server=") || item.startsWith("--workspace=")) continue;
  cleanArgv.push(item);
}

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

function flagValue(name, args = argv) {
  let value;
  for (let index = 0; index < args.length; index++) {
    const item = args[index];
    if (item === `--${name}`) {
      const next = args[index + 1];
      value = next !== undefined && !next.startsWith("--") ? next : undefined;
    } else if (item.startsWith(`--${name}=`)) {
      value = item.slice(name.length + 3);
    }
  }
  return value;
}

function clientError(message) {
  writeSync(2, `错误 PARAM_INVALID: ${message}\n未扣费、未执行；跑 toonflow --help 看可用参数\n`);
  process.exit(2);
}

// --jq 表达式执行前校验（与服务端同一子集）：非法在发请求/写绑定/上传之前就报错。
function validateJq() {
  for (let index = 0; index < argv.length; index++) {
    const item = argv[index];
    let expr;
    if (item === "--jq") expr = argv[index + 1];
    else if (item.startsWith("--jq=")) expr = item.slice(5);
    else continue;
    if (!expr || expr.startsWith("--")) clientError("--jq 缺少值");
    if (!/^\.[A-Za-z_$][\w$]*(\[\d*\])*(\.[A-Za-z_$][\w$]*(\[\d*\])*)*$/.test(expr)) {
      clientError(`--jq 表达式非法：${expr}（只支持 .a.b[0].c / .a.items[].key 路径）`);
    }
  }
}

// 客户端拦截命令（init/agent dispatch/resource upload --file/--version）不经服务端校验，
// 必须在本地同等严格：未知 flag、bool 非法值、value 缺值、多余位置参数一律报错不执行。
const globalValueFlags = new Set(["server", "workspace", "jq"]);
const globalBoolFlags = new Set(["json", "full", "help"]);
function validateIntercepted(commandLabel, commandTokens, valueFlags, boolFlags = new Set(), maxPositional = 0) {
  const allowedValue = new Set([...globalValueFlags, ...valueFlags]);
  const allowedBool = new Set([...globalBoolFlags, ...boolFlags]);
  let positional = 0;
  let commandIndex = 0;
  for (let index = 0; index < argv.length; index++) {
    const item = argv[index];
    if (commandIndex < commandTokens.length && item === commandTokens[commandIndex]) { commandIndex++; continue; }
    if (item === "-j" || item === "-h") continue;
    if (item.startsWith("--")) {
      const eq = item.indexOf("=");
      const name = eq > 2 ? item.slice(2, eq) : item.slice(2);
      if (allowedBool.has(name)) {
        if (eq > 2 && !["true", "false"].includes(item.slice(eq + 1))) {
          clientError(`--${name} 是开关，只接受 --${name}、--${name}=true 或 --${name}=false（${commandLabel}）`);
        }
      } else if (allowedValue.has(name)) {
        if (eq > 2) {
          if (!item.slice(eq + 1)) clientError(`--${name} 缺少值（${commandLabel}）`);
        } else {
          const next = argv[index + 1];
          if (next === undefined || next.startsWith("--")) clientError(`--${name} 缺少值（${commandLabel}）`);
          index++;
        }
      } else {
        clientError(`未知参数 --${name}（${commandLabel}）`);
      }
    } else if (item.startsWith("-") && item !== "-") {
      clientError(`未知参数 ${item}（${commandLabel}）`);
    } else {
      positional++;
      if (positional > maxPositional) clientError(`多余参数：${item}（${commandLabel}）`);
    }
  }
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
    if (args[index] === "--prompt-file" && args[index + 1] && args[0] !== "agent") {
      out.push("--prompt", readPromptFile(args[index + 1]));
      index++;
    } else if (args[index].startsWith("--prompt-file=") && args[0] !== "agent") {
      out.push("--prompt", readPromptFile(args[index].slice("--prompt-file=".length)));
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

// --jq 子集：.data.totals / .data.items[0].key / .data.items[].key（足够取字段，不引依赖）
function applyJq(value, expr) {
  if (!expr.startsWith(".")) throw new Error(`--jq 只支持 .a.b[0].c 路径：${expr}`);
  const parts = expr.slice(1).split(".").filter(Boolean).flatMap(part => {
    const match = /^([^[]*)((?:\[[^\]]*\])*)$/.exec(part);
    const keys = match[1] ? [match[1]] : [];
    for (const bracket of match[2].matchAll(/\[([^\]]*)\]/g)) keys.push(bracket[1] === "" ? "[]" : bracket[1]);
    return keys;
  });
  let current = [value];
  for (const part of parts) {
    const next = [];
    for (const item of current) {
      if (part === "[]") {
        if (Array.isArray(item)) next.push(...item);
      } else if (item !== null && typeof item === "object" && part in item) {
        next.push(item[part]);
      }
    }
    current = next;
  }
  return current.length === 1 ? current[0] : current;
}

function printEnvelope(envelope) {
  const jq = flagValue("jq");
  if (jq) {
    console.log(JSON.stringify(applyJq(envelope, jq), null, 2));
    return;
  }
  if (jsonMode) {
    // JSON 信封永不截断：截断即坏 JSON，管道消费方（AI）无法解析。
    // 大输出靠命令本身摘要模式（如 asset completeness 默认摘要），不靠砍 JSON。
    console.log(JSON.stringify(envelope, null, 2));
    return;
  }
  if (envelope.error) {
    console.error(`错误 ${envelope.error.code}: ${envelope.error.message}`);
    console.error(`提示: ${envelope.error.hint}`);
  } else if (envelope.data?.help) {
    console.log(envelope.data.help);
  } else {
    const text = JSON.stringify(envelope.data, null, 2);
    console.log(!fullMode && text.length > 4000 ? `${text.slice(0, 4000)}\n…[截断 ${text.length - 4000} 字，加 --full 或 -j --jq 取字段]` : text);
  }
  const next = envelope.nextActions?.[0];
  if (next) console.log(`下一步: toonflow ${next.argv.join(" ")}${next.requiresApproval ? "（需批准）" : ""}`);
  console.log(`命令ID: ${envelope.context.invocationId}`);
}

async function callCli(server, workspace, args, stdinText = "") {
  const response = await fetch(`${server}/api/cli/run`, {
    method: "POST",
    headers: {
      "content-type": "application/json", "x-toonflow-workspace": "1", origin: server,
    },
    body: JSON.stringify({ directory: workspace, argv: args, stdinText }),
  });
  const body = await response.json().catch(() => null);
  if (!body?.data) {
    console.error(`错误 INTERNAL: 服务端无有效响应（HTTP ${response.status}），是否扣费未知时先 node result 续查`);
    return 6;
  }
  printEnvelope(body.data);
  return body.data.exitCode ?? (body.data.error ? 5 : 0);
}

async function main() {
  validateJq();
  const binding = findBinding();
  const server = flagValue("server") ?? binding?.config.server ?? process.env.TOONFLOW_SERVER ?? "http://127.0.0.1:3000";
  const workspace = flagValue("workspace") ?? binding?.config.workspace ?? process.cwd();

  // version 本地可答（服务端 version 命令同值），不依赖连接；未知 flag/多余参数报错不答
  if (cleanArgv[0] === "--version" || cleanArgv[0] === "-V") {
    validateIntercepted("--version", [cleanArgv[0]], new Set());
    if (flagValue("jq") !== undefined) clientError("--version 不支持 --jq");
    console.log(`toonflow ${cliVersion}（协议 1）`);
    console.log("下一步: toonflow status");
    return 0;
  }
  if (cleanArgv[0]?.startsWith("--version=") || cleanArgv[0]?.startsWith("-V=")) {
    clientError(`未知参数 ${cleanArgv[0]}（--version 是开关式命令，不接受 =值）`);
  }

  // help 任何位置只看帮助：不执行、不读 stdin（batch --help 不挂等输入）；--help=false 不触发
  if (!cleanArgv.length || helpMode || cleanArgv[0] === "help") {
    try {
      return await callCli(server, workspace, cleanArgv.length ? cleanArgv : ["--help"]);
    } catch {
      console.log("toonflow — Toonflow 画布 CLI\n工作流: init → model list → batch → credit estimate → credit approve → node run → node result\n服务端未连接，先 toonflow init --workspace <目录> --server <地址>");
      return 0;
    }
  }

  if (cleanArgv[0] === "init") {
    validateIntercepted("init", ["init"], new Set(["provider", "model"]));
    if (flagValue("jq") !== undefined) clientError("init 不支持 --jq");
    const target = resolve(flagValue("workspace") ?? process.cwd());
    mkdirSync(join(process.cwd(), ".toonflow"), { recursive: true });
    const config = { server, workspace: target, providerId: flagValue("provider"), modelId: flagValue("model") };
    writeFileSync(join(process.cwd(), ".toonflow", "config.json"), `${JSON.stringify(config, null, 2)}\n`);
    console.log(`已绑定: workspace=${target} server=${server}`);
    console.log("下一步: toonflow canvas get");
    return 0;
  }

  if (cleanArgv[0] === "agent" && cleanArgv[1] === "dispatch") {
    validateIntercepted("agent dispatch", ["agent", "dispatch"],
      new Set(["prompt-file", "prompt", "budget", "budget-rh", "budget-local", "provider", "model"]));
    if (flagValue("jq") !== undefined) clientError("agent dispatch 不支持 --jq");
    const promptFile = flagValue("prompt-file");
    const prompt = promptFile ? readPromptFile(promptFile) : flagValue("prompt");
    // 派单预算三币种都计：至少给一个币种上限；未给上限的币种在派单内按 0（未授权）拦截。
    const budget = {};
    for (const [flagName, capName] of [["budget", "maxCredits"], ["budget-rh", "maxRhCoins"], ["budget-local", "maxLocalSeconds"]]) {
      const raw = flagValue(flagName);
      if (raw === undefined) continue;
      const amount = Number(raw);
      if (!Number.isFinite(amount) || amount <= 0) clientError(`--${flagName} 须为正数（收到 ${raw}）`);
      budget[capName] = amount;
    }
    if (!prompt || !Object.keys(budget).length) {
      console.error("错误 PARAM_INVALID: agent dispatch 须 --prompt-file 与预算上限（--budget 积分 / --budget-rh RH币 / --budget-local 本地秒，至少一个）");
      console.error("下一步: toonflow agent dispatch --help");
      return 2;
    }
    const runId = randomUUID();
    console.log(`dispatchId: ${runId}`);
    console.log(`下一步: toonflow agent status ${runId}（另开终端查进度/用量）`);
    const response = await fetch(`${server}/api/agent`, {
      method: "POST", headers: { "content-type": "application/json", "x-toonflow-workspace": "1", origin: server },
      body: JSON.stringify({
        prompt, directory: workspace, runId,
        providerId: flagValue("provider") ?? binding?.config.providerId ?? "deepSeek",
        modelId: flagValue("model") ?? binding?.config.modelId ?? "deepseek-v4-pro",
        budget,
      }),
    });
    const text = await response.text();
    console.log(text.trim().split("\n").slice(-20).join("\n"));
    console.log(`下一步: toonflow agent status ${runId}`);
    return response.ok ? 0 : 5;
  }

  // resource upload --file：本地文件先传工作区 assets/uploads，再走 CLI 登记校验
  if (cleanArgv[0] === "resource" && cleanArgv[1] === "upload" && flagValue("file")) {
    validateIntercepted("resource upload", ["resource", "upload"], new Set(["file", "target"]));
    const localFile = resolve(process.cwd(), flagValue("file"));
    const target = flagValue("target") ?? `assets/uploads/${basename(localFile)}`;
    const content = readFileSync(localFile);
    const query = new URLSearchParams({ directory: workspace, path: target, exclusive: "true" });
    const upload = await fetch(`${server}/api/workspaces/files/write?${query}`, {
      method: "PUT",
      headers: { "content-type": "application/octet-stream", "x-toonflow-workspace": "1", origin: server },
      body: content,
    });
    if (!upload.ok) {
      console.error(`错误 INTERNAL: 文件上传失败（HTTP ${upload.status}），目标 ${target} 可能已存在，换 --target 重试`);
      return 5;
    }
    return callCli(server, workspace, ["resource", "upload", "--path", target]);
  }

  const stdinText = cleanArgv[0] === "batch" ? expandBatchPromptFiles(await readStdin()) : "";
  return callCli(server, workspace, expandPromptFiles(cleanArgv), stdinText);
}

function expandBatchPromptFiles(text) {
  return text.split(/\r?\n/).map(line => {
    const match = /--prompt-file\s+(\S+)/.exec(line);
    if (!match) return line;
    const prompt = readPromptFile(match[1]).replace(/"/g, "'");
    return line.replace(match[0], `--prompt "${prompt}"`);
  }).join("\n");
}

// 不用 process.exit：大输出写管道是异步的，exit 会截断在 64KB 处成坏 JSON 且 rc 假成功。
// 只设 exitCode，Node 等 stdout/stderr drain 完自然退出，退出码保持信封 exitCode。
main().then(code => { process.exitCode = code; }).catch(error => {
  console.error(`错误 INTERNAL: ${error.message}；是否扣费未知时先 node result 续查，绝不重提`);
  process.exitCode = 6;
});
