import { Router } from "express";
import { z } from "zod";
import type { CanvasInfo } from "@toonflow/tools-scaffold/runtime";
import type { AgentEvent } from "@/agent/runtime/types";
import { validateFields } from "@/lib/middleware";
import u from "@/utils";
import { translateMessage } from "@/lib/i18n";
import { errorFromCause } from "@/lib/responseFormat";
import { thinkingLevels } from "@/lib/modelReasoning";
import { getAgentModelConfiguration } from "@/agent/runtime/model";
import { timeZoneSchema } from "@/agent/runtime/schedule";
import { createHeadlessCanvasContext, isHeadlessCanvasEnabled, promptRequestsCanvas } from "@/utils/canvas/headless";
import { finishDispatch, registerDispatch } from "@/utils/cli/service";

const inputSchema = z.object({
  prompt: z.string().trim(), directory: z.string().min(1),
  operation: z.literal("compact").optional(),
  runId: z.uuid().optional(),
  expectedRunId: z.uuid().optional(),
  attachments: u.agent.agentAttachmentsSchema.optional(),
  mentions: u.agent.agentMentionsSchema.optional(),
  providerId: z.string().min(1), modelId: z.string().min(1),
  thinkingLevel: z.enum(thinkingLevels).optional(),
  timeZone: timeZoneSchema.optional(),
  sessionFile: z.string().regex(/^[\w-]+\.jsonl$/).optional(),
  goalStart: z.strictObject({ id: z.uuid(), revision: z.number().int().positive() }).optional(),
  resendFrom: z.string().min(1).max(128).optional(),
  streamingBehavior: z.enum(["steer", "followUp"]).optional(),
  canvas: z.strictObject({
    // 允许空 id：尚未打开画布时前端仍会带上画布上下文，Agent 可据此调用 addCanvas/getCanvas。
    id: z.string().max(256),
    tools: z.array(z.strictObject({
      nodeId: z.string().min(1).max(256),
      name: z.string().max(101).regex(/^node:[a-z][a-zA-Z0-9]*$/),
      nodeLabel: z.string().max(200).optional(),
      description: z.string().max(4000),
      parameters: z.record(z.string(), z.json()).refine(value => value.type === "object", "函数参数必须是 object JSON Schema"),
    })).max(1000),
  }).optional(),
  budget: z.strictObject({
    maxCalls: z.number().int().min(1).max(100000).optional(),
    maxCredits: z.number().positive().optional(),
    maxRhCoins: z.number().positive().optional(),
    maxLocalSeconds: z.number().positive().optional(),
  }).optional(),
});

export default Router().post("/", validateFields(inputSchema.shape), async (req, res) => {
  const { directory, canvas, budget, runId = crypto.randomUUID(), ...options } = inputSchema.parse(req.body);
  if (options.operation === "compact" && (!options.sessionFile || options.prompt.trim().length > 8000 || options.resendFrom || options.streamingBehavior ||
    options.expectedRunId || options.goalStart || options.attachments?.length || options.mentions?.length || canvas)) {
    throw Object.assign(new Error("请在空闲的主对话中单独压缩上下文"), { status: 400 });
  }
  if (options.goalStart && (!options.sessionFile || options.streamingBehavior || options.expectedRunId || options.resendFrom)) {
    throw Object.assign(new Error("请在空闲的目标会话中开始新一轮"), { status: 400 });
  }
  if (options.streamingBehavior && !options.expectedRunId) {
    throw Object.assign(new Error("排队或引导需要指定当前任务标识，请刷新对话后重试"), { status: 400 });
  }
  const controller = new AbortController();
  let dispatchCwd: string | undefined;
  let bridge: ReturnType<typeof u.canvas.createCanvasContext> | undefined;
  let headless: Awaited<ReturnType<typeof createHeadlessCanvasContext>> | undefined;
  let questions: ReturnType<typeof u.question.createQuestionContext> | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let send: ((event: AgentEvent) => void) | undefined;
  let unregister = () => {};
  const finished = Promise.withResolvers<void>();
  const close = () => { clearInterval(heartbeat); bridge?.dispose(); headless?.dispose(); questions?.dispose(); controller.abort(); };
  const stop = () => { controller.abort(new DOMException("已停止生成", "AbortError")); close(); };
  res.once("close", close);
  req.once("aborted", close);
  req.socket.once("close", close);
  try {
    if (req.aborted || res.destroyed || req.socket.destroyed) close();
    controller.signal.throwIfAborted();
    const workspace = u.workspace.resolveWorkspace(req, directory);
    const run = { runId, directory: workspace.then(cwd => cwd, () => undefined), abort: stop, finished: finished.promise };
    unregister = u.agent.registerAgentRun(run);
    const cwd = await workspace;
    controller.signal.throwIfAborted();
    // 对话可以写文件：多租户下项目空间已满时不再开始新的一轮。
    await u.workspace.assertStorageAvailable(req);
    if (options.operation !== "compact") await getAgentModelConfiguration(options.providerId, options.modelId, options.thinkingLevel);
    // 无浏览器桥时由服务端无头画布执行器直接读写画布 JSON；停用时画布任务直接报错，不静默降级为没有画布工具。
    if (!canvas) {
      if (!isHeadlessCanvasEnabled()) {
        if (promptRequestsCanvas(options.prompt)) {
          throw Object.assign(new Error("当前没有可用的画布执行器：请打开画布页面，或启用服务端无头画布执行器（环境变量 TOONFLOW_CANVAS_HEADLESS）"), { status: 400 });
        }
      } else {
        headless = await createHeadlessCanvasContext(cwd, { budget });
      }
    }
    res.set({ "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" });
    res.flushHeaders();
    send = (event: AgentEvent) => {
      if (event.type === "error") event = { ...event, message: translateMessage(event.message) };
      if (event.type === "session") options.sessionFile = event.file;
      u.agent.trackAgentEvent(cwd, options.sessionFile, event);
      if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(event)}\n`);
    };
    // 派单登记：预算绑 CLI 路径（agent 的 toonflow_* 工具调用带 dispatchId，服务端核对上限），
    // agent status/log --dispatch <runId> 可查本次派单全部 CLI 调用与用量。
    if (options.operation !== "compact") { dispatchCwd = cwd; await registerDispatch(cwd, runId, budget); }
    bridge = canvas ? u.canvas.createCanvasContext(cwd, canvas as CanvasInfo, send, reason => controller.abort(reason)) : undefined;
    questions = u.question.createQuestionContext(cwd, send, stop);
    heartbeat = setInterval(() => {
      if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) res.write("\n");
    }, 20000);
    await u.agent.run({ ...options, runId, cwd, canvas: bridge?.context ?? headless?.context, question: questions.context, cliDispatchId: runId, signal: controller.signal, onCancel: stop }, send);
    send({ type: "done" });
  } catch (error) {
    if (!res.headersSent) throw error;
    // 响应头已发出，报错写进流里，说明与 JSON 报错同一套（文件错误码换成中文，多租户下不带服务端路径）。
    send?.({ type: "error", message: error instanceof Error ? errorFromCause(error).message : translateMessage("Agent 运行失败") });
  } finally {
    // 派单结束摘除活跃预算绑定：浏览器桥生成只在派单期间绑该派单预算。
    if (dispatchCwd) finishDispatch(dispatchCwd, runId);
    clearInterval(heartbeat);
    res.off("close", close);
    req.off("aborted", close);
    req.socket.off("close", close);
    bridge?.dispose();
    headless?.dispose();
    questions?.dispose();
    unregister();
    finished.resolve();
    if (res.headersSent && !res.writableEnded) res.end();
  }
});
