/**
 * dsh-llm-gateway —— 把 DSH 已配置的全部模型路由，统一暴露成一个 OpenAI 兼容端点。
 *
 * ## 它是什么
 * 一条 loopback HTTP 网关：对外说 OpenAI Chat Completions 协议（幻界 / Cursor /
 * 任意 SDK 都能直接填），对内复用宿主 `ctx.llm.stream()` —— 也就是 DSH 里已经配好
 * 的 provider、key、reasoning 档位、重试策略，全部零重复配置。
 *
 * ## 安全
 * 只绑 127.0.0.1（除非显式配置 host），且强制 token：token 为空时**拒绝启动**，
 * 宁可不起也不开匿名代理。token 与上游 key 都不进日志、不进错误体；
 * 上游 4xx/5xx 的原始 body 一律不回显给客户端。
 */
import { createServer } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { renderOpenAiSse, toDshMessages, toDshTools, toOpenAiUsage, completionId } from "./protocol.js";

/** 网关自己产生的错误体：只给稳定的 code + 短消息，绝不带上游原始 body。 */
class GatewayError extends Error {
	constructor(status, code, message) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

/**
 * 常量时间比较 token，避免按字节比较泄漏前缀。
 * @param {string} given
 * @param {string} expected
 */
function tokenEquals(given, expected) {
	if (expected.length === 0) return false;
	const a = Buffer.from(String(given ?? ""), "utf8");
	const b = Buffer.from(expected, "utf8");
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

/**
 * 上游错误消息脱敏后再给客户端。
 *
 * 为什么必须做：provider 的报错常把请求头/密钥片段带进 message，原样回显等于
 * 把网关背后的 key 泄漏给任何一个能连上端口的客户端。这里做两层：
 * ① 抹掉任何 sk-/Bearer/x-api-key 形态的凭据；② 截断长度并抹掉长 base64。
 * @param {unknown} error
 * @returns {string}
 */
function redactUpstreamMessage(error) {
	const raw = String(error?.message ?? error ?? "");
	const cleaned = raw
		.replace(/\b(?:sk|pk|rk|gx|ark)-[A-Za-z0-9_\-]{2,}/g, "[redacted-key]")
		.replace(/Bearer\s+[A-Za-z0-9._\-]{6,}/gi, "Bearer [redacted]")
		.replace(/\b[A-Za-z0-9+/]{40,}={0,2}\b/g, "[redacted-blob]")
		.replace(/\s+/g, " ")
		.trim();
	return cleaned.slice(0, 200);
}

/** 从 Authorization: Bearer 或 x-api-key 取 token。 */
function readToken(req) {
	const header = String(req.headers["authorization"] ?? "");
	if (header.toLowerCase().startsWith("bearer ")) return header.slice(7).trim();
	const apiKey = req.headers["x-api-key"];
	return typeof apiKey === "string" ? apiKey.trim() : "";
}

/** 读完整请求体，带体积上限（防止无界内存增长）。 */
async function readBody(req, limitBytes) {
	const chunks = [];
	let total = 0;
	for await (const chunk of req) {
		total += chunk.length;
		if (total > limitBytes) {
			throw new GatewayError(413, "payload-too-large", `请求体超过上限 ${limitBytes} 字节`);
		}
		chunks.push(chunk);
	}
	return Buffer.concat(chunks).toString("utf8");
}

/** 统一 JSON 响应。 */
function sendJson(res, status, value) {
	const body = JSON.stringify(value);
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": Buffer.byteLength(body),
		"cache-control": "no-store",
	});
	res.end(body);
}

/** OpenAI 风格错误体。 */
function sendError(res, error) {
	const status = error instanceof GatewayError ? error.status : 500;
	const code = error instanceof GatewayError ? error.code : "internal-error";
	const message = error instanceof GatewayError ? error.message : "网关内部错误";
	sendJson(res, status, { error: { message, type: code, code } });
}

/**
 * 把 "provider/model" 或裸模型 id 解析成实际路由。
 *
 * 规则：`provider:model` 或 `provider/model` 显式指定优先；否则在全部 provider 里
 * 找第一个声明了该 model 的路由。模型 id 本身含斜杠（如 `z-ai/glm-5.3-flash`）时，
 * 只有前缀恰好是已注册 provider 才按路由解析，避免误切。
 *
 * @param {object} llm LlmRuntime
 * @param {string} requested 客户端请求体里的 model 字段
 * @param {Map<string, string[]>} catalog provider → 模型 id 列表
 * @returns {{provider: string, model: string}}
 */
function resolveRoute(llm, requested, catalog) {
	const raw = String(requested ?? "").trim();
	if (raw.length === 0) throw new GatewayError(400, "missing-model", "必须提供 model");

	for (const separator of [":", "/"]) {
		const at = raw.indexOf(separator);
		if (at <= 0) continue;
		const provider = raw.slice(0, at);
		const model = raw.slice(at + 1);
		if (model.length === 0) continue;
		if (!catalog.has(provider)) continue;
		// 显式路由：模型可以不在目录里（adapter 可能接受未广告的 id），但 provider 必须在。
		return { provider, model };
	}

	for (const [provider, models] of catalog) {
		if (models.includes(raw)) return { provider, model: raw };
	}

	const known = [...catalog.keys()];
	throw new GatewayError(
		404,
		"unknown-model",
		`没有 provider 声明模型 "${raw}"；可用 provider: ${known.join(", ") || "（无）"}。` +
			`也可用 "provider:model" 显式指定路由。`,
	);
}

/**
 * 建网关。
 * @param {object} options
 * @param {object} options.llm LlmRuntime
 * @param {string} options.token 访问令牌（空字符串 = 拒绝启动）
 * @param {string} [options.host]
 * @param {number} [options.port] 0 = 由系统分配
 * @param {(provider:string)=>Promise<object[]>} [options.listModels]
 * @param {(msg:string, extra?:object)=>void} [options.log]
 * @returns {Promise<{url:string, port:number, close:()=>Promise<void>}>}
 */
export async function startGateway(options) {
	const { llm, token, host = "127.0.0.1", port = 0, listModels, log = () => {} } = options;
	// 请求体上限：配置可覆盖，未给或非法时回落 32MB（防止无界吃内存）。
	const maxBodyBytes =
		Number.isFinite(options.maxBodyBytes) && options.maxBodyBytes > 0
			? Number(options.maxBodyBytes)
			: 32 * 1024 * 1024;
	if (typeof token !== "string" || token.length < 16) {
		throw new GatewayError(500, "insecure-config", "拒绝启动：网关 token 缺失或过短（至少 16 字符）");
	}
	if (typeof llm?.stream !== "function") {
		throw new GatewayError(500, "no-llm", "拒绝启动：宿主未提供 llm 服务");
	}

	/** 缓存 provider → 模型 id 列表；模型目录变化不频繁，按需刷新。 */
	let catalogCache = { at: 0, value: /** @type {Map<string,string[]>} */ (new Map()) };
	const CATALOG_TTL_MS = 60_000;

	async function catalog() {
		const now = Date.now();
		if (now - catalogCache.at < CATALOG_TTL_MS) return catalogCache.value;
		const providers = typeof llm.listProviders === "function" ? llm.listProviders() : [];
		const value = new Map();
		for (const provider of providers) {
			let models = [];
			try {
				const listed = await llm.listModels(provider.id);
				models = (Array.isArray(listed) ? listed : []).map((entry) => String(entry.id));
			} catch (error) {
				// 单个 provider 目录探测失败不能拖垮整个网关。
				log("catalog-probe-failed", { provider: provider.id, message: String(error?.message ?? error).slice(0, 120) });
				models = [];
			}
			value.set(provider.id, models);
		}
		catalogCache = { at: now, value };
		return value;
	}

	/**
	 * 模型列表。
	 *
	 * ## 两条实测事实（2026-10-26，检查 Reveric.app 的 AOT 产物得到）
	 * ① 幻界**完全不解析 `owned_by`**（整个二进制里该字符串出现 0 次）。它把 `id` 当模型名
	 * 原样展示、原样存进 `ai_providers.models`（当前值就是裸名 `["deepseek-flash","deepseek-v4-pro"]`）。
	 * 所以「供应商」只能写在 `id` 里 —— 写在 `owned_by` 里等于没写，面板上看不见。
	 * ② 因此裸名必须继续存在：删掉裸名会让幻界已保存的模型选择失效。
	 *
	 * ## 输出形态
	 * 先出全部 `provider:model`（供应商在 id 里，可显示、可精确寻址），再出裸别名
	 * （兼容已保存的配置，也方便手填）。同一个模型因此可能出现两条 —— 这是有意的：
	 * 一条带 vendor 便于辨认，一条是历史兼容名。两条都能正常路由。
	 */
	async function handleModels(res) {
		const map = await catalog();
		/** 模型名 → 声明它的 provider 列表（按 catalog 顺序，第一个即裸名实际落点）。 */
		const owners = new Map();
		for (const [provider, models] of map) {
			for (const id of models) {
				if (!owners.has(id)) owners.set(id, []);
				const list = owners.get(id);
				if (!list.includes(provider)) list.push(provider);
			}
		}

		const data = [];
		const seen = new Set();
		const push = (id, provider) => {
			if (seen.has(id)) return;
			seen.add(id);
			data.push({ id, object: "model", created: 0, owned_by: provider });
		};

		// ① 带 vendor 的写法（排前面：客户端只取同名第一条时优先看到它）
		for (const [provider, models] of map) {
			for (const id of models) push(`${provider}:${id}`, provider);
		}
		// ② 裸别名（兼容已保存的配置）；owned_by 标注它实际会落到的 provider
		for (const [id, providers] of owners) push(id, providers[0]);

		sendJson(res, 200, { object: "list", data });
	}

	async function handleChat(req, res) {
		const raw = await readBody(req, maxBodyBytes);
		let body;
		try {
			body = JSON.parse(raw || "{}");
		} catch {
			throw new GatewayError(400, "bad-json", "请求体不是合法 JSON");
		}
		if (body === null || typeof body !== "object") {
			throw new GatewayError(400, "bad-json", "请求体必须是 JSON 对象");
		}

		const map = await catalog();
		const route = resolveRoute(llm, body.model, map);
		// 请求日志：只记路由、消息条数、是否流式——足以判断「谁在调用」，不含任何正文/密钥。
		log("chat-request", {
			provider: route.provider,
			model: route.model,
			messages: Array.isArray(body.messages) ? body.messages.length : 0,
			stream: body.stream !== false,
		});

		const converted = toDshMessages(body.messages);
		if (converted.error !== undefined) throw new GatewayError(400, "bad-messages", converted.error);

		/** @type {object} */
		const streamOptions = {
			provider: route.provider,
			model: route.model,
			messages: converted.messages,
		};
		if (converted.system !== undefined) streamOptions.system = converted.system;
		const tools = toDshTools(body.tools);
		if (tools !== undefined) streamOptions.tools = tools;
		if (typeof body.temperature === "number") streamOptions.temperature = body.temperature;
		const maxTokens = body.max_completion_tokens ?? body.max_tokens;
		if (typeof maxTokens === "number" && maxTokens > 0) streamOptions.maxTokens = maxTokens;
		if (Array.isArray(body.stop)) {
			const stop = body.stop.filter((item) => typeof item === "string");
			if (stop.length > 0) streamOptions.stop = stop;
		}
		if (typeof body.reasoning_effort === "string" && body.reasoning_effort.length > 0) {
			streamOptions.reasoningEffort = body.reasoning_effort;
		}

		const ac = new AbortController();
		res.on("close", () => {
			// 客户端断开 → 取消上游，别让模型继续烧钱。
			if (!res.writableEnded) ac.abort();
		});
		streamOptions.signal = ac.signal;

		const id = completionId();
		const created = Math.floor(Date.now() / 1000);
		const includeUsage =
			body.stream_options !== null && typeof body.stream_options === "object" && body.stream_options.include_usage === true;
		const wantsStream = body.stream !== false;

		if (!wantsStream) {
			await respondNonStreaming(res, streamOptions, { id, created, model: body.model });
			return;
		}

		res.writeHead(200, {
			"content-type": "text/event-stream; charset=utf-8",
			"cache-control": "no-store",
			connection: "keep-alive",
			"x-accel-buffering": "no",
		});

		let finished = false;
		try {
			for await (const frame of renderOpenAiSse(llm.stream(streamOptions), {
				id,
				model: String(body.model ?? route.model),
				created,
				includeUsage,
			})) {
				if (res.writableEnded) break;
				res.write(frame);
			}
			finished = true;
		} catch (error) {
			// 已经把 200 头写出去了，只能把错误表达成帧：绝不让它看起来像正常结束。
			// 客户端已收到 200 头，只能把错误表达成帧；消息必须先脱敏。
			const message = redactUpstreamMessage(error);
			log("stream-failed", { provider: route.provider, model: route.model, message });
			if (!res.writableEnded) {
				res.write(
					"data: " +
						JSON.stringify({
							id,
							object: "chat.completion.chunk",
							created,
							model: String(body.model ?? route.model),
							choices: [{ index: 0, delta: {}, finish_reason: "error" }],
							error: { message, type: "upstream-error" },
						}) +
						"\n\n",
				);
				res.write("data: [DONE]\n\n");
			}
		} finally {
			if (!res.writableEnded) res.end();
			if (!finished) log("stream-ended-unclean", { provider: route.provider });
		}
	}

	/** 非流式：把整段流收齐后一次性返回。 */
	async function respondNonStreaming(res, streamOptions, meta) {
		let text = "";
		let reasoning = "";
		/** callId → {id, name, arguments} */
		const calls = new Map();
		let finishReason = "stop";
		let usage = null;
		try {
			for await (const chunk of llm.stream(streamOptions)) {
				const t = chunk?.type;
				if (t === "text-delta") text += String(chunk.text ?? "");
				else if (t === "reasoning-delta") reasoning += String(chunk.text ?? "");
				else if (t === "tool-call-delta") {
					const callId = String(chunk.id ?? "");
					const entry = calls.get(callId) ?? { id: callId, name: "", arguments: "" };
					if (chunk.name !== undefined) entry.name = String(chunk.name);
					entry.arguments += String(chunk.argumentsDelta ?? "");
					calls.set(callId, entry);
				} else if (t === "usage") usage = chunk.usage;
				else if (t === "finish") {
					const kind = String(chunk.reason?.kind ?? "stop");
					finishReason =
						kind === "tool-calls" ? "tool_calls" : kind === "max-tokens" ? "length" : kind === "stop" ? "stop" : "error";
					if (chunk.usage !== undefined) usage = chunk.usage;
				}
			}
		} catch (error) {
			throw new GatewayError(502, "upstream-error", "上游模型调用失败：" + redactUpstreamMessage(error));
		}
		const message = { role: "assistant", content: text.length === 0 && calls.size > 0 ? null : text };
		if (reasoning.length > 0) message.reasoning_content = reasoning;
		if (calls.size > 0) {
			message.tool_calls = [...calls.values()]
				.filter((entry) => entry.name.length > 0)
				.map((entry) => ({
					id: entry.id,
					type: "function",
					function: { name: entry.name, arguments: entry.arguments.length === 0 ? "{}" : entry.arguments },
				}));
		}
		sendJson(res, 200, {
			id: meta.id,
			object: "chat.completion",
			created: meta.created,
			model: meta.model,
			choices: [{ index: 0, message, finish_reason: finishReason }],
			usage: toOpenAiUsage(usage),
		});
	}

	const server = createServer((req, res) => {
		const url = new URL(req.url ?? "/", "http://localhost");
		const pathname = url.pathname.replace(/\/+$/, "");

		const run = async () => {
			if (req.method === "GET" && (pathname === "" || pathname === "/health")) {
				sendJson(res, 200, {
					ok: true,
					service: "dsh-llm-gateway",
					providers: llm.listProviders().length,
					at: new Date().toISOString(),
				});
				return;
			}
			if (!tokenEquals(readToken(req), token)) {
				sendJson(res, 401, {
					error: { message: "缺少或错误的访问令牌", type: "unauthorized", code: "unauthorized" },
				});
				return;
			}
			if (req.method === "GET" && (pathname === "/v1/models" || pathname.endsWith("/v1/models"))) {
				await handleModels(res);
				return;
			}
			if (req.method === "POST" && (pathname === "/v1/chat/completions" || pathname.endsWith("/v1/chat/completions"))) {
				await handleChat(req, res);
				return;
			}
			sendJson(res, 404, {
				error: { message: `未知路由：${req.method} ${pathname}`, type: "not-found", code: "not-found" },
			});
		};

		void run().catch((error) => {
			log("request-failed", { pathname, message: String(error?.message ?? error).slice(0, 200) });
			if (!res.headersSent) sendError(res, error);
			else if (!res.writableEnded) res.end();
		});
	});

	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			server.off("error", reject);
			resolve();
		});
	});
	const address = server.address();
	const actualPort = typeof address === "object" && address !== null ? address.port : port;
	log("listening", { host, port: actualPort });

	return {
		url: `http://${host}:${actualPort}`,
		port: actualPort,
		close: () =>
			new Promise((resolve) => {
				server.closeAllConnections?.();
				server.close(() => resolve());
			}),
	};
}
