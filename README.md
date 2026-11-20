# dsh-llm-gateway

把 DSH 里**已经配好的全部模型路由**，统一暴露成一个 OpenAI 兼容端点。任何别的客户端（幻界 / Reveric、Cursor、Cherry Studio、脚本）只要填 base_url + key 就能用，不需要在那边再录一遍各家 API key。

## 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 免鉴权的健康检查，只返回 provider 数量与时间戳 |
| GET | `/v1/models` | 模型列表，同时给裸 id 与 `provider:id` 两种写法 |
| POST | `/v1/chat/completions` | 聊天补全，`stream` 默认 true |

鉴权：`Authorization: Bearer <token>` 或 `x-api-key: <token>`。
token 首次启动自动生成在 `~/.dsh/llm-gateway/api-key`（0600）。

```bash
PORT=38765   # 实际端口看宿主日志里的 listening 行
curl -s http://127.0.0.1:$PORT/v1/models \
  -H "authorization: Bearer $(cat ~/.dsh/llm-gateway/api-key)"
```

## 模型寻址与「供应商不显示」的坑

`/v1/models` 会**为同一个模型输出两条**：一条 `provider:model`，一条裸名。这不是重复，是有意的：

- **`provider:model`**（如 `deepseek-official:deepseek-v4-pro`）：供应商名直接写在 id 里。**排在前面的就是这条**，所以面板里看到的是带供应商的写法。
- **裸名**（如 `deepseek-v4-pro`）：保留是为了兼容已保存的配置。裸名会落到 catalog 里**第一个**声明它的 provider（官方 provider 通常在前）。

> 为什么非得把供应商塞进 id：**幻界根本不解析 `owned_by`**（Reveric.app 的 AOT 产物里该字符串出现 0 次），它把 `id` 当模型名原样展示、原样存进 `ai_providers.models`。供应商写在 `owned_by` 里等于没写，面板上就是看不见。这是 2026-10-26 实测结论，不是推测。

后果：同名模型跨 provider 时，面板里会有两条（`a:xxx` 和 `b:xxx`），这是好事——能区分。裸名那条只能指向其中一个。

模型 id 自带斜杠时（如 `z-ai/glm-5.3-flash`）不会被误切——只有前缀恰好是已注册 provider 才按路由解析。

## 配置

改 `cordis.patch.yml` 那一段：

```yaml
config:
  enabled: true      # false 整体关掉
  host: 127.0.0.1    # 非 loopback 必须显式给 token，否则拒绝启动
  port: 0            # 0 = 系统分配，真值看宿主日志
  token: ''          # 留空 = 自动生成
  maxBodyBytes: 33554432   # 请求体上限，默认 32MB
```

环境变量 `DSH_LLM_GATEWAY_ENABLED=0` 可强制关掉。

## 安全边界

- **默认只绑 127.0.0.1**。改成 `0.0.0.0` 之类等于把一个能花你钱的代理开放到局域网，配置里必须同时给非空 token，否则插件拒绝启动。
- token 为空或短于 16 字符时**拒绝启动**——宁可不起，也不开匿名代理。
- 上游错误消息经脱敏后才回给客户端（抹 `sk-*`/`Bearer`/长 base64），不会把你背后的 key 泄漏给调用方。
- 上游 4xx/5xx 的原始响应体不回显。
- 请求体上限 32MB，超限 413。
- 日志只记结构信息，不记 token、Authorization、密钥或请求正文。
- 客户端断开连接会 abort 上游调用，不让模型继续计费。

## 与直接填 key 的区别

在幻界里直接填 DeepSeek key 也能用，但那意味着 key 再存一份在幻界的 sqlite 里。走网关的好处是：**key 只有一份（在 DSH 凭据库里），换 key 只改一处，所有下游立刻跟着变**；而且能复用 DSH 的重试策略与 reasoning 档位。

代价是多一跳进程间 HTTP（本机回环，开销可忽略），以及网关不搬运图片字节（图片一律降级成文本占位）。

## 测试

```bash
node tests/protocol.test.mjs   # 协议转换 + SSE 帧 + usage 口径
node tests/gateway.test.mjs    # 真起 HTTP：鉴权/路由/流式/非流式/错误/脱敏
```

## 回滚

删掉 `cordis.patch.yml` 里 `dsh-llm-gateway` 那段 insert，或把 `enabled` 改 `false`，重启宿主。
