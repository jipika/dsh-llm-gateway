/**
 * dsh-llm-gateway 宿主半边：把网关挂到 DSH 生命周期上。
 *
 * 设计取舍：
 * - 自己起 HTTP server 而不是用 `webServer.register` —— 网关要能被**别的客户端**
 *   （幻界、Cursor、任意脚本）从 127.0.0.1 直达，且不该随 GUI 的 fallback 路由
 *   一起暴露 401/HTML；独立端口也更便于单独放行/收回。
 * - token 落盘 `~/.dsh/llm-gateway/api-key`（0600），首次启动自动生成；配置里显式
 *   给 `token` 时以配置为准。token 为空一律拒绝启动。
 * - 上游 key 从不经过这里：`ctx.llm.stream()` 内部走各 provider 自己的凭据。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, chmodSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";
import { startGateway } from "./gateway.js";

export const name = "@jipika/dsh-llm-gateway";

/**
 * cordis 顶层 inject 是硬前置：缺 llm 就卡 pending。
 * 只声明 llm —— webServer 用不到（网关闭口自管），少一个依赖少一处卡死。
 */
export const inject = ["llm"];

const TOKEN_DIR = join(homedir(), ".dsh", "llm-gateway");
const TOKEN_FILE = join(TOKEN_DIR, "api-key");

/**
 * 读或生成 token。
 * 已存在的文件必须 0600；权限过宽就收紧（不静默接受过宽权限）。
 * @returns {string}
 */
function resolveToken(configured) {
	if (typeof configured === "string" && configured.trim().length > 0) return configured.trim();
	mkdirSync(TOKEN_DIR, { recursive: true, mode: 0o700 });
	if (existsSync(TOKEN_FILE)) {
		const text = readFileSync(TOKEN_FILE, "utf8").trim();
		if (text.length >= 16) {
			const mode = statSync(TOKEN_FILE).mode & 0o777;
			if (mode !== 0o600) chmodSync(TOKEN_FILE, 0o600);
			return text;
		}
	}
	const token = randomBytes(24).toString("hex");
	writeFileSync(TOKEN_FILE, token + "\n", { mode: 0o600 });
	chmodSync(TOKEN_FILE, 0o600);
	return token;
}

const DEFAULTS = {
	enabled: true,
	host: "127.0.0.1",
	port: 0,
	token: "",
	maxBodyBytes: 32 * 1024 * 1024,
};

/**
 * @param {object} ctx cordis context
 * @param {object} [rawConfig]
 */
export async function apply(ctx, rawConfig) {
	const config = { ...DEFAULTS, ...(rawConfig ?? {}) };
	if (process.env.DSH_LLM_GATEWAY_ENABLED === "0") config.enabled = false;
	if (config.enabled === false) {
		ctx.logger?.info?.("[dsh-llm-gateway] 已禁用（config.enabled=false）");
		return;
	}

	// 放开到非 loopback 时必须显式给 token，且配置里不能是空串。
	const loopback = config.host === "127.0.0.1" || config.host === "::1" || config.host === "localhost";
	let token;
	try {
		token = resolveToken(config.token);
	} catch (error) {
		ctx.logger?.warn?.(`[dsh-llm-gateway] token 不可用，网关未启动：${String(error?.message ?? error)}`);
		return;
	}
	if (!loopback && (typeof config.token !== "string" || config.token.trim().length < 16)) {
		ctx.logger?.warn?.(
			`[dsh-llm-gateway] host=${config.host} 不是 loopback，必须在 config.token 显式提供 token；网关未启动`,
		);
		return;
	}

	const log = (event, extra = {}) => {
		// 只记结构信息：绝不记 token、Authorization、上游 key 或请求正文。
		const detail = Object.entries(extra)
			.map(([key, value]) => `${key}=${String(value).slice(0, 120)}`)
			.join(" ");
		ctx.logger?.info?.(`[dsh-llm-gateway] ${event}${detail.length === 0 ? "" : " " + detail}`);
	};

	/** 网关句柄；cordis effect 负责在插件卸载时关掉监听。 */
	const handle = await startGateway({
		llm: ctx.llm,
		token,
		host: config.host,
		port: Number(config.port) || 0,
		maxBodyBytes: Number(config.maxBodyBytes) || undefined,
		log,
	});

	ctx.effect(() => () => {
		void handle.close();
		log("closed");
	});

	// 把实际地址写给用户看：端口为 0 时是系统分配的，只有这里能拿到真值。
	ctx.logger?.info?.(
		`[dsh-llm-gateway] OpenAI 兼容端点就绪：${handle.url}/v1  ` +
			`（base_url 填 ${handle.url}/v1；key 见 ${TOKEN_FILE}）`,
	);
}
