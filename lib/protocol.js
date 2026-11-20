/**
 * OpenAI Chat Completions ⇄ DSH 内部消息/流块的双向转换。
 *
 * 网关对外只暴露 OpenAI 协议（幻界 / Cursor / 任意 SDK 都吃的公共面），
 * 对内把请求摊平成 DSH `llm.stream()` 吃的 GenerateOptions，再把
 * StreamChunk 序列翻译回 OpenAI 的 SSE 帧。
 *
 * 这里的每个函数都是纯函数，断言见 plugin 根的 tests/protocol.test.mjs。
 */

/** 图片在网关层统一降级成文本引用：不搬运 base64 大对象，也不假设下游认 image_url。 */
const IMAGE_PLACEHOLDER = "[图片：网关未透传图像字节]";

/**
 * OpenAI `content`（string | 块数组）拍平成 DSH 文本块数组。
 * @param {unknown} content
 * @returns {{type:'text', text:string}[]}
 */
export function flattenContent(content) {
	if (typeof content === "string") {
		return content.length === 0 ? [] : [{ type: "text", text: content }];
	}
	if (!Array.isArray(content)) return [];
	const blocks = [];
	for (const part of content) {
		if (part === null || typeof part !== "object") continue;
		const kind = String(part.type ?? "");
		if (kind === "text" && typeof part.text === "string") {
			blocks.push({ type: "text", text: part.text });
		} else if (kind === "image_url" || kind === "image") {
			blocks.push({ type: "text", text: IMAGE_PLACEHOLDER });
		} else if (typeof part.text === "string") {
			blocks.push({ type: "text", text: part.text });
		}
	}
	return blocks;
}

/**
 * 一个 tool_call 的 arguments 归一成**合法 JSON 字符串**。
 * 上游可能给对象也可能给半截字符串；空串会让部分 provider 解析失败，兜底成 `{}`。
 * @param {unknown} args
 * @returns {string}
 */
export function normalizeToolArguments(args) {
	if (typeof args === "string") {
		const trimmed = args.trim();
		if (trimmed.length === 0) return "{}";
		try {
			JSON.parse(trimmed);
			return trimmed;
		} catch {
			return JSON.stringify({ _raw: trimmed });
		}
	}
	if (args === null || typeof args !== "object") return "{}";
	try {
		return JSON.stringify(args);
	} catch {
		return "{}";
	}
}

/**
 * OpenAI `messages` → DSH `RequestMessage[]`，并把**开头连续**的 system/developer 抽到 `system`。
 *
 * 语义依据（不是发明）：pi-ai `splitSystemPrompt()` 与 deepseek `serialize()` 都只把
 * 「`options.system` + 开头连续的 system 消息」合并成一次 systemPrompt，
 * 中途出现的 system 会走各自的 in-history 分支。所以这里同样只抽首部连续段，
 * 夹在中间的 system 降级为 user 文本**原位**保留 —— 前移会静默改变模型行为。
 *
 * @param {unknown[]} messages
 * @returns {{ messages: object[], system?: string, error?: string }}
 */
export function toDshMessages(messages) {
	if (!Array.isArray(messages) || messages.length === 0) {
		return { messages: [], error: "messages 不能为空" };
	}
	/** @type {string[]} */
	const systemParts = [];
	/** @type {object[]} */
	const out = [];
	let seenNonSystem = false;

	for (const raw of messages) {
		if (raw === null || typeof raw !== "object") continue;
		const role = String(raw.role ?? "");
		if (role === "system" || role === "developer") {
			const text = flattenContent(raw.content)
				.map((block) => block.text)
				.join("\n");
			if (!seenNonSystem) {
				if (text.length > 0) systemParts.push(text);
				continue;
			}
			if (text.length > 0) out.push({ role: "user", content: [{ type: "text", text }] });
			continue;
		}
		seenNonSystem = true;
		if (role === "user") {
			out.push({ role: "user", content: flattenContent(raw.content) });
			continue;
		}
		if (role === "assistant") {
			/** @type {object[]} */
			const blocks = [...flattenContent(raw.content)];
			for (const call of Array.isArray(raw.tool_calls) ? raw.tool_calls : []) {
				if (call === null || typeof call !== "object") continue;
				const fn = call.function ?? {};
				const name = String(fn.name ?? "");
				const id = String(call.id ?? "");
				// id 或 name 为空：下游 tool 消息无法配对，留着必炸，直接跳过。
				if (name.length === 0 || id.length === 0) continue;
				blocks.push({
					type: "tool-call",
					id,
					name,
					arguments: normalizeToolArguments(fn.arguments),
				});
			}
			// 空 assistant（既无文本也无调用）会被部分上游 400，直接丢弃。
			if (blocks.length === 0) continue;
			out.push({
				role: "assistant",
				// source 只是类型必需字段，不参与任何校验：LlmRuntime.forAdapter() 只在
				// replayState !== undefined 时才读 source.provider，而网关构造的消息永远没有
				// replayState；两个 adapter 也都不读 message.source。填调用方给的原值即可。
				source: { kind: "model", provider: "", model: "" },
				content: blocks,
			});
			continue;
		}
		if (role === "tool") {
			const callId = String(raw.tool_call_id ?? "");
			if (callId.length === 0) continue;
			const content = flattenContent(raw.content);
			out.push({
				role: "tool",
				source: { kind: "tool", callId },
				toolCallId: callId,
				content: content.length === 0 ? [{ type: "text", text: "" }] : content,
				isError: raw.is_error === true,
			});
			continue;
		}
		// 未知角色：当作用户文本，比静默丢弃更有诊断价值。
		const text = flattenContent(raw.content)
			.map((block) => block.text)
			.join("\n");
		if (text.length > 0) out.push({ role: "user", content: [{ type: "text", text }] });
	}

	const system = systemParts.length === 0 ? undefined : systemParts.join("\n\n");
	return system === undefined ? { messages: out } : { messages: out, system };
}

/**
 * OpenAI `tools` → DSH `ToolSchema[]`。
 * @param {unknown} tools
 * @returns {object[]|undefined}
 */
export function toDshTools(tools) {
	if (!Array.isArray(tools) || tools.length === 0) return undefined;
	const out = [];
	for (const tool of tools) {
		if (tool === null || typeof tool !== "object") continue;
		const fn = tool.function ?? null;
		if (fn === null || typeof fn !== "object") continue;
		const name = String(fn.name ?? "");
		if (name.length === 0) continue;
		out.push({
			name,
			description: String(fn.description ?? ""),
			parameters:
				fn.parameters !== null && typeof fn.parameters === "object"
					? fn.parameters
					: { type: "object", properties: {} },
		});
	}
	return out.length === 0 ? undefined : out;
}

/** DSH finish reason → OpenAI `finish_reason`。取值域见 llm/src/types.ts FinishReasonMap。 */
export function toOpenAiFinishReason(reason) {
	const kind = reason !== null && typeof reason === "object" ? String(reason.kind ?? "") : "";
	if (kind === "tool-calls") return "tool_calls";
	if (kind === "max-tokens") return "length";
	if (kind === "error" || kind === "aborted") return "error";
	return "stop";
}

/**
 * DSH TokenUsage → OpenAI `usage`。
 *
 * 口径差异必须显式补偿：llm/src/types.ts 对 TokenUsage 的注释写明
 * 「Counts are DISJOINT: inputTokens is uncached input only」，而 OpenAI 的
 * `prompt_tokens` 是**含缓存的总量**。直接搬运会漏计缓存命中，客户端却看不出错。
 * @param {unknown} usage
 */
export function toOpenAiUsage(usage) {
	if (usage === null || typeof usage !== "object") {
		return { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
	}
	const cacheRead = Number(usage.cacheReadTokens ?? 0);
	const cacheWrite = Number(usage.cacheWriteTokens ?? 0);
	const prompt = Number(usage.inputTokens ?? 0) + cacheRead + cacheWrite;
	const completion = Number(usage.outputTokens ?? 0);
	return {
		prompt_tokens: prompt,
		completion_tokens: completion,
		total_tokens: prompt + completion,
		...(cacheRead === 0 ? {} : { prompt_tokens_details: { cached_tokens: cacheRead } }),
		...(usage.reasoningTokens === undefined
			? {}
			: { completion_tokens_details: { reasoning_tokens: Number(usage.reasoningTokens) } }),
	};
}

/**
 * 把一段 StreamChunk 序列渲染成 OpenAI SSE 文本。
 *
 * 帧语义按 OpenAI 实际约定：`usage` 走 choices 为空的独立帧（stream_options.include_usage），
 * `finish` 单独成帧且 delta 为空对象，最后必须发 `data: [DONE]`。
 *
 * @param {AsyncIterable<object>} chunks
 * @param {{ id: string, model: string, created: number, includeUsage: boolean, onUsage?: (usage:object)=>void }} options
 * @returns {AsyncGenerator<string>} SSE 文本片段
 */
export async function* renderOpenAiSse(chunks, options) {
	const { id, model, created, includeUsage } = options;
	const base = () => ({ id, object: "chat.completion.chunk", created, model });
	let toolIndex = 0;
	/** callId → 已分配的 tool_calls index。 */
	const toolIndexById = new Map();
	/** 已发过 id/name 的 callId：后续 delta 只送 arguments。 */
	const announced = new Set();
	let usageSent = false;

	yield "data: " + JSON.stringify({ ...base(), choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }] }) + "\n\n";

	for await (const chunk of chunks) {
		const t = chunk?.type;
		if (t === "reasoning-delta") {
			const text = String(chunk.text ?? "");
			if (text.length === 0) continue;
			yield "data: " + JSON.stringify({ ...base(), choices: [{ index: 0, delta: { reasoning_content: text }, finish_reason: null }] }) + "\n\n";
			continue;
		}
		if (t === "text-delta") {
			const text = String(chunk.text ?? "");
			if (text.length === 0) continue;
			yield "data: " + JSON.stringify({ ...base(), choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }) + "\n\n";
			continue;
		}
		if (t === "tool-call-delta") {
			const callId = String(chunk.id ?? "");
			if (!toolIndexById.has(callId)) toolIndexById.set(callId, toolIndex++);
			const entry = {
				index: toolIndexById.get(callId),
				function: { arguments: String(chunk.argumentsDelta ?? "") },
			};
			if (chunk.name !== undefined) entry.function.name = String(chunk.name);
			if (!announced.has(callId)) {
				announced.add(callId);
				entry.id = callId;
				entry.type = "function";
			}
			yield "data: " + JSON.stringify({ ...base(), choices: [{ index: 0, delta: { tool_calls: [entry] }, finish_reason: null }] }) + "\n\n";
			continue;
		}
		if (t === "usage") {
			usageSent = true;
			options.onUsage?.(chunk.usage);
			yield "data: " + JSON.stringify({ ...base(), choices: [], usage: toOpenAiUsage(chunk.usage) }) + "\n\n";
			continue;
		}
		if (t === "finish") {
			options.onUsage?.(chunk.usage);
			yield "data: " + JSON.stringify({
				...base(),
				choices: [{ index: 0, delta: {}, finish_reason: toOpenAiFinishReason(chunk.reason) }],
			}) + "\n\n";
			continue;
		}
		// block-start / block-end 不直接出帧：内容已由上面三类 delta 覆盖。
	}

	if (includeUsage && !usageSent) {
		yield "data: " + JSON.stringify({ ...base(), choices: [], usage: toOpenAiUsage(null) }) + "\n\n";
	}
	yield "data: [DONE]\n\n";
}

/** 生成 OpenAI 风格的 chatcmpl id。 */
export function completionId() {
	return "chatcmpl-" + Math.random().toString(36).slice(2, 14);
}
