/**
 * spia - "Brain & Hands" model routing for pi.
 *
 * 主模型是大脑:主循环永远路由到强模型(PLANNER),从不降级——
 * prompt cache 整个会话保持温热,推理质量不打折。
 * 机械活交给便宜模型:注册 `delegate` 工具,把批量、机械的任务
 * (大段改写、样板代码、批量检索)外包给便宜模型的子代理
 * (独立 pi 进程、独立上下文窗口),结果摘要回传给大脑。
 *
 * Registers `spia/auto`:
 * - Main loop: PLANNER (default glm-5.4) for every request. Sticky by construction.
 * - `delegate` tool: spawns a worker pi process on EXECUTOR (default glm-5.3-flash),
 *   streams its progress, and returns the final output to the brain.
 * - Direct requests (compaction summaries) go to the cheap EXECUTOR.
 *
 * Manual override still available:
 * - /spia:plan  — main loop on the strong model (default, brain mode)
 * - /spia:build — pin the main loop to the cheap model (money-saving mode)
 *
 * Usage: /model -> spia/auto
 * Env overrides (provider/model format):
 *   PI_SPIA_PLANNER=zai-coding-cn/glm-5.4
 *   PI_SPIA_EXECUTOR=zai-coding-cn/glm-5.3-flash
 *   PI_SPIA_WORKER_THINKING=high        (worker 默认思考等级 off/minimal/low/medium/high/xhigh/max)
 *   PI_SPIA_MAX_WORKER_CHARS=30000      (delegate 结果截断长度,默认 30000)
 */

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { StringEnum, type Message } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext, ModelRouteRequest } from "@earendil-works/pi-coding-agent";

// ============================ 配置区 ============================
// 大脑(主循环,负责思考与决策)。任何机器上都可用环境变量覆盖(格式 provider/model)
const DEFAULT_PLANNER = { provider: "zai-coding-cn", id: "glm-5.4" };
// 双手(子代理 worker,负责机械性批量工作)
const DEFAULT_EXECUTOR = { provider: "zai-coding-cn", id: "glm-5.3-flash" };
// delegate 结果回传大脑前的截断长度
const MAX_WORKER_CHARS = Number.parseInt(process.env.PI_SPIA_MAX_WORKER_CHARS ?? "30000", 10) || 30000;
// worker 默认思考等级(delegate 的 thinking 参数可单次覆盖)
const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
const DEFAULT_WORKER_THINKING = (THINKING_LEVELS as readonly string[]).includes(process.env.PI_SPIA_WORKER_THINKING ?? "")
	? (process.env.PI_SPIA_WORKER_THINKING as (typeof THINKING_LEVELS)[number])
	: "high";
// ================================================================

type Phase = "plan" | "build";

function parseModelSpec(spec: string | undefined, fallback: { provider: string; id: string }) {
	if (!spec) return fallback;
	const slash = spec.indexOf("/");
	if (slash <= 0 || slash === spec.length - 1) {
		throw new Error(`spia: 模型格式应为 provider/model,收到 "${spec}"`);
	}
	return { provider: spec.slice(0, slash), id: spec.slice(slash + 1) };
}

const PLANNER = parseModelSpec(process.env.PI_SPIA_PLANNER, DEFAULT_PLANNER);
const EXECUTOR = parseModelSpec(process.env.PI_SPIA_EXECUTOR, DEFAULT_EXECUTOR);

function resolveModel(ctx: ExtensionContext, phase: Phase) {
	const target = phase === "plan" ? PLANNER : EXECUTOR;
	const model = ctx.modelRegistry.find(target.provider, target.id);
	if (!model) {
		throw new Error(
			`spia: 找不到模型 ${target.provider}/${target.id}。请用环境变量 PI_SPIA_PLANNER / PI_SPIA_EXECUTOR(provider/model 格式)指定该机器上可用的模型,或检查凭据。`,
		);
	}
	return model;
}

const PHASE_MESSAGE_TYPE = "spia:phase";

/** messages 里最后一条 /spia:plan|build 命令写入的相位指令(没有则 undefined) */
function forcedPhase(messages: readonly Message[]): Phase | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i] as (typeof messages)[number] & { customType?: string; details?: { phase?: string } };
		if (message.customType === PHASE_MESSAGE_TYPE) {
			return message.details?.phase === "plan" || message.details?.phase === "build" ? (message.details.phase as Phase) : undefined;
		}
	}
	return undefined;
}

interface WorkerOutcome {
	text: string;
	cost: number | undefined;
	code: number | null;
	stderrTail: string;
}

/** 起一个便宜模型的 pi 子代理 worker,跑完任务并把最终文本带回大脑 */
function runWorker(task: string, thinking: string, signal: AbortSignal | undefined): Promise<WorkerOutcome> {
	const args = [
		"--mode", "json", "-p", "--no-session",
		"--model", `${EXECUTOR.provider}/${EXECUTOR.id}`,
		"--thinking", thinking,
		task,
	];
	return new Promise((resolve, reject) => {
		const proc = spawn("pi", args, { cwd: process.cwd(), signal, stdio: ["ignore", "pipe", "pipe"] });
		let finalText = "";
		let cost: number | undefined;
		let stderrTail = "";
		const rl = createInterface({ input: proc.stdout });
		rl.on("line", (line) => {
			let event: any;
			try {
				event = JSON.parse(line);
			} catch {
				return;
			}
			if (event.type === "agent_end" && Array.isArray(event.messages)) {
				const assistant = [...event.messages].reverse().find((m: any) => m?.role === "assistant");
				if (assistant) {
					const content = assistant.content;
					finalText =
						typeof content === "string"
							? content
							: Array.isArray(content)
								? content.flatMap((b: any) => (b?.type === "text" ? [b.text] : [])).join("\n")
								: "";
				}
			}
			if (event.type === "message_update" && event.usage?.cost) cost = event.usage.cost.total ?? cost;
		});
		proc.stderr.on("data", (chunk: Buffer) => {
			stderrTail = (stderrTail + chunk.toString()).slice(-4000);
		});
		proc.on("error", reject);
		proc.on("close", (code) => resolve({ text: finalText, cost, code, stderrTail }));
	});
}

export default function (pi: ExtensionAPI) {
	// 手动切换:/spia:plan(大脑,默认)、/spia:build(省钱模式,主循环用便宜模型)
	pi.registerCommand("spia:plan", {
		description: "spia: 主循环用强模型(大脑模式,默认)",
		handler: async (_args, ctx) => {
			pi.sendMessage({ customType: PHASE_MESSAGE_TYPE, content: "[spia] 主循环 → 强模型(大脑)", display: true, details: { phase: "plan" } });
			ctx.ui.notify("spia → 大脑模式(强模型)", "info");
		},
	});
	pi.registerCommand("spia:build", {
		description: "spia: 主循环固定用便宜模型(省钱模式)",
		handler: async (_args, ctx) => {
			pi.sendMessage({ customType: PHASE_MESSAGE_TYPE, content: "[spia] 主循环 → 便宜模型(省钱)", display: true, details: { phase: "build" } });
			ctx.ui.notify("spia → 省钱模式(主循环用便宜模型)", "info");
		},
	});

	// 子代理工具:大脑把机械活外包给便宜模型
	pi.registerTool({
		name: "delegate",
		label: "Delegate (cheap worker)",
		description:
			"Delegate mechanical, self-contained work to a cheap-model worker agent running in an isolated pi process. " +
			"The worker cannot see this conversation; it only knows the task you write. " +
			"Returns the worker's final report text.",
		promptSnippet: "Delegate bulk mechanical tasks to a cheap worker agent",
		promptGuidelines: [
			"Use `delegate` for mechanical bulk work: large multi-file rewrites, boilerplate generation, mass file reading/summarizing, repetitive formatting or migrations.",
			"Write self-contained `task` descriptions: exact file paths, what to change, constraints, and acceptance criteria. The worker has tools (read/edit/write/bash/grep) and runs in this repository.",
			"Do NOT use `delegate` for design decisions, subtle debugging, or anything requiring conversation context — do that yourself.",
			"After the worker finishes, verify its diff yourself before reporting done.",
		],
		parameters: Type.Object({
			task: Type.String({ description: "Self-contained instructions for the worker, including exact file paths and acceptance criteria." }),
			thinking: Type.Optional(
				StringEnum(THINKING_LEVELS, {
					description: `Worker thinking level. Omit for default (${DEFAULT_WORKER_THINKING}); lower it (e.g. "low" or "off") for trivial bulk work to save tokens.`,
				}),
			),
		}),
		async execute(_toolCallId, params, signal, onUpdate) {
			const thinking = params.thinking ?? DEFAULT_WORKER_THINKING;
			onUpdate?.({ content: [{ type: "text", text: `worker(${EXECUTOR.id}, thinking:${thinking}) 启动: ${params.task.slice(0, 120)}` }], details: { status: "running" } });
			let outcome: WorkerOutcome;
			try {
				outcome = await runWorker(params.task, thinking, signal);
			} catch (err) {
				const aborted = signal?.aborted ?? false;
				return {
					content: [{ type: "text", text: aborted ? "worker 已取消。" : `worker 启动失败: ${err instanceof Error ? err.message : String(err)}` }],
					details: { status: aborted ? "aborted" : "failed" },
				};
			}
			const failed = outcome.code !== 0 && !outcome.text;
			const costLine = outcome.cost != null ? `\n(worker cost: $${outcome.cost.toFixed(4)})` : "";
			const truncated = outcome.text.length > MAX_WORKER_CHARS ? `${outcome.text.slice(0, MAX_WORKER_CHARS)}\n…[已截断 ${outcome.text.length - MAX_WORKER_CHARS} 字符]` : outcome.text;
			const body = failed
				? `worker 失败 (exit ${outcome.code})。\n${outcome.stderrTail}`
				: truncated || "(worker 无文本输出,请自行检查工作区)";
			return {
				content: [{ type: "text", text: body + costLine }],
				details: { status: failed ? "failed" : "done", cost: outcome.cost },
			};
		},
	});

	// 虚拟模型:主循环永远 = 大脑(强模型);省钱模式或后台请求用便宜模型
	pi.registerVirtualModel<{ phase: Phase }>({
		provider: "spia",
		id: "auto",
		name: "spia (brain)",
		thinkingLevels: ["off", "low", "medium", "high"],
		route(request, ctx) {
			// 压缩摘要等后台请求:固定便宜模型(无状态)
			if (request.reason === "direct") {
				return { model: resolveModel(ctx, "build"), thinkingLevel: request.thinkingLevel };
			}
			// 大脑模式:默认永远强模型;/spia:build 显式省钱才降级。sticky by construction,cache 永不 miss
			const phase = forcedPhase(request.messages) ?? "plan";
			return { model: resolveModel(ctx, phase), thinkingLevel: request.thinkingLevel, state: { phase } };
		},
	});
}
