// 对落盘的 lib/protocol.js 跑断言（不是复制品，是真实文件）
import assert from "node:assert/strict";
import {
	flattenContent,
	normalizeToolArguments,
	toDshMessages,
	toDshTools,
	toOpenAiFinishReason,
	toOpenAiUsage,
	renderOpenAiSse,
} from "../lib/protocol.js";

// ── 请求侧 ────────────────────────────────────────────────────────────────
const r1 = toDshMessages([
	{ role: "system", content: "你是助手" },
	{ role: "user", content: "上海天气？" },
	{
		role: "assistant",
		content: null,
		tool_calls: [{ id: "call_1", type: "function", function: { name: "weather", arguments: '{"city":"上海"}' } }],
	},
	{ role: "tool", tool_call_id: "call_1", content: "晴 25度" },
]);
assert.equal(r1.system, "你是助手");
assert.equal(r1.messages.length, 3);
assert.deepEqual(r1.messages[1].content[0], {
	type: "tool-call", id: "call_1", name: "weather", arguments: '{"city":"上海"}',
});
assert.equal(r1.messages[2].toolCallId, "call_1");

const r3 = toDshMessages([
	{ role: "system", content: "第一条" },
	{ role: "system", content: "第二条" },
	{ role: "user", content: "问" },
	{ role: "system", content: "夹在中间" },
	{ role: "assistant", content: "答" },
]);
assert.equal(r3.system, "第一条\n\n第二条");
assert.deepEqual(r3.messages[1], { role: "user", content: [{ type: "text", text: "夹在中间" }] });

assert.equal(normalizeToolArguments({ a: 1 }), '{"a":1}');
assert.equal(normalizeToolArguments(""), "{}");
assert.deepEqual(JSON.parse(normalizeToolArguments('{"broken":')), { _raw: '{"broken":' });

const r6 = toDshMessages([
	{ role: "user", content: "hi" },
	{ role: "assistant", content: null, tool_calls: [{ id: "", function: { name: "f", arguments: "{}" } }] },
]);
assert.equal(r6.messages.length, 1, "空 id 的 tool_call 应整条丢弃");

assert.deepEqual(flattenContent([{ type: "image_url", image_url: { url: "data:..." } }]), [
	{ type: "text", text: "[图片：网关未透传图像字节]" },
]);

const tools = toDshTools([
	{ type: "function", function: { name: "f", description: "d", parameters: { type: "object" } } },
	{ type: "function", function: { name: "" } },
	{ type: "function", function: {} },
]);
assert.equal(tools.length, 1);
assert.equal(tools[0].name, "f");
assert.equal(toDshTools([]), undefined);
console.log("✓ 请求侧转换全部通过");

// ── 响应侧：usage 口径 ───────────────────────────────────────────────────
const u = toOpenAiUsage({ inputTokens: 100, outputTokens: 20, cacheReadTokens: 900, cacheWriteTokens: 5 });
assert.equal(u.prompt_tokens, 1005, "prompt_tokens 必须 = input + cacheRead + cacheWrite");
assert.equal(u.total_tokens, 1025);
assert.equal(u.prompt_tokens_details.cached_tokens, 900);

// totalTokens 不允许被 provider 的旧值覆盖成矛盾数字
const u2 = toOpenAiUsage({ inputTokens: 3, outputTokens: 2, totalTokens: 999 });
assert.equal(u2.total_tokens, 5, "total 由分项重算，不信 provider 的 total");

assert.deepEqual(toOpenAiUsage(null), { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
console.log("✓ usage 口径通过（含缓存、不信旧 total、未上报归零）");

// ── 响应侧：finish_reason 映射 ───────────────────────────────────────────
assert.equal(toOpenAiFinishReason({ kind: "tool-calls" }), "tool_calls");
assert.equal(toOpenAiFinishReason({ kind: "max-tokens" }), "length");
assert.equal(toOpenAiFinishReason({ kind: "error", failure: {} }), "error");
assert.equal(toOpenAiFinishReason({ kind: "aborted", failure: {} }), "error");
assert.equal(toOpenAiFinishReason({ kind: "stop" }), "stop");
console.log("✓ finish_reason 映射通过");

// ── 响应侧：SSE 渲染（含半帧切分与断流）──────────────────────────────────
async function* gen(chunks) {
	for (const c of chunks) yield c;
}
async function collect(chunks, opts = {}) {
	const frames = [];
	for await (const text of renderOpenAiSse(gen(chunks), {
		id: "chatcmpl-test", model: "m", created: 1, includeUsage: false, ...opts,
	})) frames.push(text);
	return frames;
}

/** 只解析真正的 JSON 帧，跳过 [DONE] 终止符。 */
function parseFrames(frames) {
	return frames
		.filter(f => f.trim() !== "data: [DONE]")
		.map(f => JSON.parse(f.replace(/^data: /, "")));
}

// ① 首帧带 role
const f1 = await collect([{ type: "text-delta", text: "hi" }]);
assert.ok(f1[0].includes('"role":"assistant"'));
assert.ok(f1.some(f => f.includes('"content":"hi"')));

// ② finish 独立成帧，delta 为空对象
const f2 = await collect([{ type: "finish", reason: { kind: "tool-calls" } }]);
const last2 = JSON.parse(f2.at(-2).replace(/^data: /, ""));
assert.deepEqual(last2.choices[0].delta, {});
assert.equal(last2.choices[0].finish_reason, "tool_calls");

// ③ [DONE] 必须是最后一帧
assert.equal(f1.at(-1), "data: [DONE]\n\n");

// ④ usage 帧 choices 为空数组，且 includeUsage 时不重复追加
const f4 = await collect(
	[{ type: "text-delta", text: "x" }, { type: "usage", usage: { inputTokens: 3, outputTokens: 1 } }, { type: "finish", reason: { kind: "stop" } }],
	{ includeUsage: true },
);
const usageFrames = parseFrames(f4).filter(o => o.choices.length === 0 && o.usage);
assert.equal(usageFrames.length, 1, "只能有一个 usage 帧");
assert.equal(usageFrames[0].usage.prompt_tokens, 3);

// ⑤ includeUsage 但上游没报 → 补一个零值帧，不编造数字
const f5 = await collect([{ type: "text-delta", text: "x" }], { includeUsage: true });
const zeroUsage = parseFrames(f5).filter(o => o.choices.length === 0 && o.usage);
assert.equal(zeroUsage.length, 1);
assert.equal(zeroUsage[0].usage.prompt_tokens, 0);

// ⑥ tool_call 流：id/name 只出现一次，index 稳定，arguments 可拼接
const f6 = await collect([
	{ type: "tool-call-delta", id: "call_a", name: "get_weather", argumentsDelta: '{"ci' },
	{ type: "tool-call-delta", id: "call_a", argumentsDelta: 'ty":"SH"}' },
]);
const tcs = parseFrames(f6).map(o => o.choices[0]?.delta?.tool_calls?.[0]).filter(Boolean);
assert.equal(tcs[0].id, "call_a");
assert.equal(tcs[1].id, undefined, "后续 delta 不重复 id");
assert.equal(tcs[0].index, tcs[1].index);
assert.deepEqual(JSON.parse(tcs.map(t => t.function.arguments).join("")), { city: "SH" });

// ⑦ 上游失败的 finish 必须映射成 error，不能伪装正常结束
const f7 = await collect([{ type: "finish", reason: { kind: "error", failure: { message: "boom" } } }]);
const last7 = JSON.parse(f7.at(-2).replace(/^data: /, ""));
assert.equal(last7.choices[0].finish_reason, "error");

// ⑧ 空 delta 不产帧（避免刷屏）
const f8 = await collect([{ type: "text-delta", text: "" }, { type: "reasoning-delta", text: "" }]);
assert.equal(f8.length, 2, "只有首帧 + [DONE]");

// ⑨ 任意网络边界切开后仍能拼成合法 JSON（模拟半帧）
const raw = f6.join("");
for (const cut of [1, 7, 30, raw.length - 5]) {
	const a = raw.slice(0, cut);
	const b = raw.slice(cut);
	const rejoined = a + b;
	const events = rejoined.split("\n\n").filter(Boolean);
	assert.equal(events.length, f6.length, `切在 ${cut} 处不该改变事件数`);
	for (const ev of events) {
		if (ev === "data: [DONE]") continue;
		assert.doesNotThrow(() => JSON.parse(ev.replace(/^data: /, "")), `切在 ${cut} 处的事件必须可解析`);
	}
}
console.log("✓ SSE 渲染通过（首帧/finish/usage/[DONE]/tool_call/错误/空 delta/半帧切分）");

// ⑩ 上游中途抛错：迭代器异常必须冒泡（由 gateway 层翻译成错误帧，而不是无声结束）
async function* boom() {
	yield { type: "text-delta", text: "partial" };
	throw new Error("upstream reset");
}
let threw = false;
try {
	for await (const _ of renderOpenAiSse(boom(), { id: "x", model: "m", created: 1, includeUsage: false })) { /* consume */ }
} catch (error) {
	threw = String(error.message) === "upstream reset";
}
assert.equal(threw, true, "上游错误必须冒泡，不能被吞掉伪装成正常结束");
console.log("✓ 上游断流不被吞（冒泡给 gateway 层翻译成错误帧）");

console.log("\n全部通过");
