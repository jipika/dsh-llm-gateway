// 网关端到端测试：真起 HTTP server + mock llm，覆盖鉴权/路由/流式/非流式/错误。
import assert from "node:assert/strict";
import { startGateway } from "../lib/gateway.js";

const TOKEN = "test-token-0123456789abcdef";

/** 可编程的假 llm：listProviders/listModels 固定，stream 按脚本产块。 */
function makeLlm(script, calls = []) {
	return {
		listProviders: () => [
			{ id: "alpha", name: "Alpha" },
			{ id: "beta", name: "Beta" },
		],
		listModels: async (provider) =>
			provider === "alpha"
				? [{ provider: "alpha", id: "alpha-model", name: "Alpha Model" }]
				: [{ provider: "beta", id: "z-ai/glm-5.3-flash", name: "GLM" }],
		stream: (options) => {
			calls.push(options);
			return (async function* () {
				await Promise.resolve();
				for (const chunk of script) {
					if (chunk instanceof Error) throw chunk;
					yield chunk;
				}
			})();
		},
	};
}

async function post(url, path, body, { token = TOKEN, raw = false } = {}) {
	const response = await fetch(url + path, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			...(token === null ? {} : { authorization: `Bearer ${token}` }),
		},
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
	const text = await response.text();
	return { status: response.status, text, headers: response.headers };
}

async function get(url, path, { token = TOKEN } = {}) {
	const response = await fetch(url + path, {
		headers: token === null ? {} : { authorization: `Bearer ${token}` },
	});
	return { status: response.status, text: await response.text() };
}

// ── 1) 鉴权：无 token / 错 token 一律 401 ────────────────────────────────
{
	const llm = makeLlm([]);
	const gw = await startGateway({ llm, token: TOKEN });
	try {
		const noToken = await get(gw.url, "/v1/models", { token: null });
		assert.equal(noToken.status, 401, "无 token 必须 401");
		assert.ok(!noToken.text.includes(TOKEN), "错误体绝不能回显 token");

		const wrong = await get(gw.url, "/v1/models", { token: "wrong-token-xxxxxxxxxxxx" });
		assert.equal(wrong.status, 401);

		// health 不需要 token（只暴露计数，不含敏感信息）
		const health = await get(gw.url, "/health", { token: null });
		assert.equal(health.status, 200);
		assert.equal(JSON.parse(health.text).service, "dsh-llm-gateway");
	} finally {
		await gw.close();
	}
	console.log("✓ 1 鉴权：无/错 token 401，health 免鉴权，错误体不含 token");
}

// ── 2) token 缺失时拒绝启动（不开匿名代理）──────────────────────────────
{
	for (const bad of ["", "short", undefined, null]) {
		await assert.rejects(
			() => startGateway({ llm: makeLlm([]), token: bad }),
			/insecure-config|token/,
			`token=${JSON.stringify(bad)} 必须拒绝启动`,
		);
	}
	console.log("✓ 2 token 为空/过短时拒绝启动");
}

// ── 3) /v1/models：供应商必须进 id（幻界不解析 owned_by）───────────────
{
	const gw = await startGateway({ llm: makeLlm([]), token: TOKEN });
	try {
		const res = await get(gw.url, "/v1/models");
		assert.equal(res.status, 200);
		const data = JSON.parse(res.text).data;
		const ids = data.map((m) => m.id);

		// 带 vendor 的写法必须在，且排在同名裸别名之前
		assert.ok(ids.includes("alpha:alpha-model"), "provider:id 必须在");
		assert.ok(ids.includes("beta:z-ai/glm-5.3-flash"), "含斜杠的模型 id 不能被误切");
		assert.ok(ids.includes("alpha-model"), "裸别名必须保留（客户端已存的就是裸名）");
		assert.ok(ids.includes("z-ai/glm-5.3-flash"), "含斜杠的裸别名也要保留");

		assert.ok(
			ids.indexOf("alpha:alpha-model") < ids.indexOf("alpha-model"),
			"带 vendor 的写法要排在裸别名前面",
		);

		// 列表内不得有重复 id（每条写法只出现一次）
		const counts = {};
		for (const id of ids) counts[id] = (counts[id] ?? 0) + 1;
		const dupes = Object.entries(counts).filter(([, n]) => n > 1);
		assert.deepEqual(dupes, [], "列表内不得有重复 id");

		// 每条都必须带 owned_by（即使幻界不读，别的客户端会读）
		for (const m of data) assert.ok(typeof m.owned_by === "string" && m.owned_by.length > 0);
	} finally {
		await gw.close();
	}
	console.log("✓ 3 /v1/models：每条都有 vendor 写法，裸别名保留，vendor 写法排前");
}

// ── 3b) 重名模型：裸别名照样保留（否则旧配置失效），owned_by 指向实际落点 ──
{
	const dupLlm = {
		listProviders: () => [
			{ id: "p1", name: "P1" },
			{ id: "p2", name: "P2" },
		],
		listModels: async (provider) => [{ provider, id: "same-model", name: "Same" }],
		stream: () => (async function* () {})(),
	};
	const gw = await startGateway({ llm: dupLlm, token: TOKEN });
	try {
		const data = JSON.parse((await get(gw.url, "/v1/models")).text).data;
		const ids = data.map((m) => m.id);
		assert.ok(ids.includes("p1:same-model"));
		assert.ok(ids.includes("p2:same-model"));
		// 关键：裸名仍在（幻界已存的可能是它），且 owned_by 如实标注会落到 p1
		assert.ok(ids.includes("same-model"), "重名也必须保留裸别名，否则旧配置失效");
		const bare = data.find((m) => m.id === "same-model");
		assert.equal(bare.owned_by, "p1", "裸名落点必须如实标注为 catalog 里第一个 provider");
		// 三条：两个带前缀 + 一个裸名
		assert.equal(ids.length, 3, "两前缀 + 一裸名，不多不少");
	} finally {
		await gw.close();
	}
	console.log("✓ 3b 重名模型保留裸别名，owned_by 如实标注实际落点");
}

// ── 4) 流式：SSE 帧完整、[DONE] 结尾、usage 口径正确 ────────────────────
{
	const calls = [];
	const llm = makeLlm(
		[
			{ type: "text-delta", index: 0, text: "你" },
			{ type: "text-delta", index: 0, text: "好" },
			{ type: "usage", usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 90 } },
			{ type: "finish", reason: { kind: "stop" } },
		],
		calls,
	);
	const gw = await startGateway({ llm, token: TOKEN });
	try {
		const res = await post(gw.url, "/v1/chat/completions", {
			model: "alpha-model",
			messages: [{ role: "user", content: "hi" }],
			stream: true,
			stream_options: { include_usage: true },
		});
		assert.equal(res.status, 200);
		assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);

		const events = res.text.split("\n\n").filter(Boolean);
		assert.equal(events.at(-1), "data: [DONE]", "[DONE] 必须是最后事件");

		const frames = events
			.filter((e) => e !== "data: [DONE]")
			.map((e) => JSON.parse(e.replace(/^data: /, "")));
		const text = frames
			.filter((f) => f.choices[0]?.delta?.content)
			.map((f) => f.choices[0].delta.content)
			.join("");
		assert.equal(text, "你好", "文本增量必须完整");

		const usage = frames.find((f) => f.choices.length === 0 && f.usage);
		assert.equal(usage.usage.prompt_tokens, 100, "prompt_tokens 必须含缓存 90+10");
		assert.equal(usage.usage.prompt_tokens_details.cached_tokens, 90);

		const finish = frames.find((f) => f.choices[0]?.finish_reason);
		assert.equal(finish.choices[0].finish_reason, "stop");

		// 路由确实落到 alpha
		assert.equal(calls.length, 1);
		assert.equal(calls[0].provider, "alpha");
		assert.equal(calls[0].model, "alpha-model");
	} finally {
		await gw.close();
	}
	console.log("✓ 4 流式：SSE 完整、[DONE] 结尾、usage 含缓存、路由正确");
}

// ── 5) 非流式：整段收集后一次返回 ───────────────────────────────────────
{
	const llm = makeLlm([
		{ type: "text-delta", index: 0, text: "Hello" },
		{ type: "text-delta", index: 0, text: " world" },
		{ type: "usage", usage: { inputTokens: 5, outputTokens: 2 } },
		{ type: "finish", reason: { kind: "stop" } },
	]);
	const gw = await startGateway({ llm, token: TOKEN });
	try {
		const res = await post(gw.url, "/v1/chat/completions", {
			model: "alpha-model",
			messages: [{ role: "user", content: "hi" }],
			stream: false,
		});
		assert.equal(res.status, 200);
		const body = JSON.parse(res.text);
		assert.equal(body.object, "chat.completion");
		assert.equal(body.choices[0].message.content, "Hello world");
		assert.equal(body.choices[0].finish_reason, "stop");
		assert.equal(body.usage.prompt_tokens, 5);
	} finally {
		await gw.close();
	}
	console.log("✓ 5 非流式：整段返回，内容与 usage 正确");
}

// ── 6) 上游失败：非流式 502，流式给 error 帧（不伪装正常结束）────────────
{
	const llm = makeLlm([new Error("upstream exploded with secret sk-LEAK")]);
	const gw = await startGateway({ llm, token: TOKEN });
	try {
		const res = await post(gw.url, "/v1/chat/completions", {
			model: "alpha-model",
			messages: [{ role: "user", content: "hi" }],
			stream: false,
		});
		assert.equal(res.status, 502, "非流式上游失败应 502");
		assert.ok(!res.text.includes("sk-LEAK"), "错误体不得回显上游原始内容");

		const streamed = await post(gw.url, "/v1/chat/completions", {
			model: "alpha-model",
			messages: [{ role: "user", content: "hi" }],
			stream: true,
		});
		assert.equal(streamed.status, 200);
		const events = streamed.text.split("\n\n").filter(Boolean);
		assert.equal(events.at(-1), "data: [DONE]", "流式错误也必须有 [DONE]");
		const frames = events.filter((e) => e !== "data: [DONE]").map((e) => JSON.parse(e.replace(/^data: /, "")));
		const failed = frames.find((f) => f.choices?.[0]?.finish_reason === "error");
		assert.ok(failed, "流式错误必须体现为 finish_reason:error");
		assert.ok(!streamed.text.includes("sk-LEAK"), "流式错误帧不得回显上游密钥");
	} finally {
		await gw.close();
	}
	console.log("✓ 6 上游失败：非流式 502 / 流式 error 帧，且都不回显上游内容");
}

// ── 7) 未知模型 / 坏 JSON / 未知路由 ────────────────────────────────────
{
	const gw = await startGateway({ llm: makeLlm([]), token: TOKEN });
	try {
		const unknown = await post(gw.url, "/v1/chat/completions", {
			model: "no-such-model",
			messages: [{ role: "user", content: "hi" }],
		});
		assert.equal(unknown.status, 404);
		assert.match(unknown.text, /unknown-model/);

		const badJson = await post(gw.url, "/v1/chat/completions", "{not json");
		assert.equal(badJson.status, 400);
		assert.match(badJson.text, /bad-json/);

		const noMessages = await post(gw.url, "/v1/chat/completions", { model: "alpha-model" });
		assert.equal(noMessages.status, 400);
		assert.match(noMessages.text, /bad-messages/);

		const notFound = await post(gw.url, "/v1/nope", {});
		assert.equal(notFound.status, 404);
	} finally {
		await gw.close();
	}
	console.log("✓ 7 未知模型 404 / 坏 JSON 400 / 空 messages 400 / 未知路由 404");
}

// ── 8) 显式 provider:model 路由 + 请求参数透传 ───────────────────────────
{
	const calls = [];
	const llm = makeLlm([{ type: "text-delta", text: "ok" }, { type: "finish", reason: { kind: "stop" } }], calls);
	const gw = await startGateway({ llm, token: TOKEN });
	try {
		const res = await post(gw.url, "/v1/chat/completions", {
			model: "beta:z-ai/glm-5.3-flash",
			messages: [
				{ role: "system", content: "你是助手" },
				{ role: "user", content: "hi" },
			],
			temperature: 0.3,
			max_tokens: 128,
			stop: ["END"],
			reasoning_effort: "high",
			tools: [{ type: "function", function: { name: "f", description: "d", parameters: { type: "object", properties: {} } } }],
			stream: false,
		});
		assert.equal(res.status, 200);
		const options = calls[0];
		assert.equal(options.provider, "beta");
		assert.equal(options.model, "z-ai/glm-5.3-flash", "显式路由要保留完整模型 id");
		assert.equal(options.system, "你是助手", "system 要抽到 options.system");
		assert.equal(options.temperature, 0.3);
		assert.equal(options.maxTokens, 128);
		assert.deepEqual(options.stop, ["END"]);
		assert.equal(options.reasoningEffort, "high");
		assert.equal(options.tools.length, 1);
		assert.ok(options.signal !== undefined, "必须带 AbortSignal 以便客户端断开时取消");
	} finally {
		await gw.close();
	}
	console.log("✓ 8 显式 provider:model 路由 + system/temperature/max_tokens/stop/effort/tools 全部透传");
}

// ── 9) 请求体超限 → 413 ─────────────────────────────────────────────────
{
	const gw = await startGateway({ llm: makeLlm([]), token: TOKEN });
	try {
		const huge = "x".repeat(33 * 1024 * 1024);
		const res = await post(gw.url, "/v1/chat/completions", { model: "alpha-model", messages: [{ role: "user", content: huge }] });
		assert.equal(res.status, 413, "超过 32MB 必须 413");
	} finally {
		await gw.close();
	}
	console.log("✓ 9 请求体超限返回 413，不无界吃内存");
}

console.log("\n全部通过");
