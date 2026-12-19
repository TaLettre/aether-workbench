"""OpenAI-compatible SSE adapter. No credential enters a persisted project."""

import asyncio
import json
import os
from typing import Literal
from urllib.parse import urlsplit

import httpx
import keyring
from pydantic import Field, SecretStr

from .models import Strict
from .storage import Problem, db, dump

PRESETS = {
    "DeepSeek": ("https://api.deepseek.com/v1", "deepseek-flash", "DEEPSEEK_API_KEY"),
    "智谱 GLM": ("https://open.bigmodel.cn/api/paas/v4", "glm-5.4", "ZHIPUAI_API_KEY"),
    "Kimi": ("https://api.moonshot.cn/v1", "kimi-k3.1-pro", "MOONSHOT_API_KEY"),
    "MiniMax": ("https://api.minimax.cn/v1", "MiniMax-M4", "MINIMAX_API_KEY"),
    "Qwen": ("https://dashscope.aliyuncs.com/compatible-mode/v1", "qwen-plus", "DASHSCOPE_API_KEY"),
    "OpenAI": ("https://api.openai.com/v1", "gpt-4o-mini", "OPENAI_API_KEY"),
}


def presets():
    return [dict(provider=k, base=v[0], model=v[1]) for k, v in PRESETS.items()]


class Model(Strict):
    protocol: Literal["auto", "tools", "json", "prompt"] = "auto"
    share: bool = False
    sampleLimit: int = Field(default=5, ge=0, le=20)
    excluded: str = Field(default="password,密码,手机号,身份证,token", max_length=1500)
    timeout: int = Field(default=60, ge=5, le=300)
    retries: int = Field(default=2, ge=0, le=3)
    provider: str = Field(min_length=1, max_length=80)
    base: str = Field(min_length=1, max_length=512)
    model: str = Field(min_length=1, max_length=150)
    key: SecretStr | None = None
    local: bool = False


def check(m: Model):
    u = urlsplit(m.base)
    loopback = u.hostname in ("127.0.0.1", "localhost", "::1")
    if (
        not u.hostname
        or u.username
        or u.password
        or u.query
        or u.fragment
        or (u.scheme != "https" and not (loopback and u.scheme == "http"))
    ):
        raise Problem("请填写 HTTPS 接口地址，本机服务也可使用 HTTP")
    if m.local and not loopback:
        raise Problem("免密模式只允许本机模型")


def config():
    with db() as cx:
        item = cx.execute("SELECT body FROM settings WHERE key='model'").fetchone()
    if item:
        return Model(**json.loads(item[0]))
    name = os.getenv("AETHER_PROVIDER", "DeepSeek")
    base, model, _ = PRESETS.get(name, PRESETS["DeepSeek"])
    return Model(
        provider=name,
        base=os.getenv("AETHER_BASE_URL", base),
        model=os.getenv("AETHER_MODEL", model),
    )


def service(m):
    import hashlib

    return hashlib.sha256((m.provider + "\n" + m.base.rstrip("/")).encode()).hexdigest()


def credential(m):
    check(m)
    if m.local:
        return ""
    if m.key and m.key.get_secret_value().strip():
        return m.key.get_secret_value().strip()
    preset = PRESETS.get(m.provider)
    configured = os.getenv("AETHER_PROVIDER", "DeepSeek")
    address = os.getenv("AETHER_BASE_URL", PRESETS.get(configured, PRESETS["DeepSeek"])[0])
    if (
        configured == m.provider
        and m.base.rstrip("/") == address.rstrip("/")
        and os.getenv("AETHER_API_KEY")
    ):
        return os.environ["AETHER_API_KEY"]
    if preset and m.base.rstrip("/") == preset[0] and os.getenv(preset[2]):
        return os.environ[preset[2]]
    if os.getenv("AETHER_TEST") == "isolated":
        raise Problem("隔离测试禁止使用系统模型凭据")
    try:
        key = keyring.get_password("Aether", service(m))
    except Exception:
        key = None
    if not key:
        raise Problem("未配置 API Key，请打开模型设置，或为本地模型启用免密模式")
    return key


def status():
    m = config()
    try:
        credential(m)
        ready = True
    except Problem:
        ready = False
    return {**m.model_dump(exclude={"key"}), "ready": ready}


def save_model(m: Model):
    check(m)
    if not m.local and m.key and m.key.get_secret_value().strip():
        try:
            keyring.set_password("Aether", service(m), m.key.get_secret_value().strip())
        except Exception:
            raise Problem("系统凭据库不可用，请通过环境变量配置密钥") from None
    credential(m)
    with db(True) as cx:
        cx.execute(
            "INSERT OR REPLACE INTO settings VALUES('model',?)",
            (dump(m.model_dump(exclude={"key"})),),
        )
    return status()


def headers(m):
    key = credential(m)
    return {"Authorization": "Bearer " + key} if key else {}


async def models(m: Model):
    try:
        async with httpx.AsyncClient(timeout=15, trust_env=False) as client:
            resp = await client.get(m.base.rstrip("/") + "/models", headers=headers(m))
            resp.raise_for_status()
            ids = [r["id"] for r in resp.json()["data"] if isinstance(r.get("id"), str)]
            if not ids:
                raise ValueError
            return {"models": ids}
    except (httpx.HTTPError, KeyError, ValueError, TypeError, AttributeError):
        raise Problem("当前接口未返回可用列表，请检查凭据或手动填写模型 ID") from None


def payload(m, messages, protocol):
    obj = dict(model=m.model, messages=messages, stream=True)
    if m.provider in ("DeepSeek", "智谱 GLM") and not m.local:
        obj["thinking"] = {"type": "disabled"}
    if m.provider == "Qwen":
        obj["enable_thinking"] = False
    if m.provider in ("Qwen", "DeepSeek", "Kimi", "MiniMax", "OpenAI") and not m.local:
        obj["stream_options"] = {"include_usage": True}
    if protocol == "json":
        obj["response_format"] = {"type": "json_object"}
    if protocol == "tools":
        props = {
            k: {"type": "string"}
            for k in (
                "text",
                "sql",
                "code",
                "name",
                "conclusion",
                "target",
                "input",
                "source",
                "schema",
                "table",
            )
        }
        props.update(
            tool={
                "type": "string",
                "enum": [
                    "plan",
                    "reply",
                    "profile",
                    "sql",
                    "python",
                    "clean",
                    "chart",
                    "report",
                    "verify",
                ],
            },
            save={"type": "boolean"},
            charts={"type": "array", "items": {"type": "string"}},
            more={"type": "boolean"},
            chart={"type": "object"},
            rule={"type": "object"},
            steps={"type": "array", "items": {"type": "string"}},
        )
        try:
            props["tool"]["enum"] = json.loads(messages[-1]["content"])["availableTools"]
        except (IndexError, ValueError, KeyError, TypeError):
            pass
        obj["tools"] = [
            {
                "type": "function",
                "function": {
                    "name": "aether_action",
                    "description": "按系统说明选择一个动作，参数是完整 JSON 决策。",
                    "parameters": {
                        "type": "object",
                        "properties": props,
                        "required": ["tool", "text"],
                    },
                },
            }
        ]
        try:
            state = json.loads(messages[-1]["content"])
            schemas = state.get("contracts")
        except (IndexError, ValueError, TypeError, AttributeError):
            schemas = None
        if schemas:
            from . import charts, clean

            fields = charts.Chart.model_json_schema()["properties"]
            props["chart"] = dict(
                type="object",
                properties={
                    k: v
                    for k, v in fields.items()
                    if k not in ("version", "filters", "search", "engine")
                },
                additionalProperties=False,
            )
            props["rule"] = clean.Rule.model_json_schema()
            props["input"]["description"] = (
                "准确复制 objects 中的对象 ID；原始数据填 data。只在外层参数指定"
            )
            props["more"]["description"] = "尚未完成用户目标才设 true。最后一步必须 false"
            obj["tools"] = []
            for name, spec in schemas.items():
                args = {k: props[k] for k in [*spec["args"], "text", "more", "steps"]}
                obj["tools"].append(
                    dict(
                        type="function",
                        function=dict(
                            name=name,
                            description=spec["description"],
                            parameters=dict(
                                type="object",
                                properties=args,
                                required=spec["required"],
                                additionalProperties=False,
                            ),
                        ),
                    )
                )
            state.pop("contracts")
            from .storage import dump

            obj["messages"] = [
                {
                    **messages[0],
                    "content": messages[0]["content"]
                    + "\n使用原生函数调用时，函数名即为工具名，参数仅填该工具的参数，无需 tool 字段。只调用一个函数。",
                },
                {**messages[-1], "content": dump(state)},
            ]
    return obj


async def stream(m: Model, messages, usage=None, protocol=None):
    auth = headers(m)
    mode = protocol or (
        m.protocol
        if m.protocol != "auto"
        else "tools"
        if m.provider in PRESETS and not m.local
        else "prompt"
    )
    body = payload(m, messages, mode)
    for attempt in range(m.retries + 1):
        received = False
        try:
            async with httpx.AsyncClient(
                timeout=m.timeout, follow_redirects=False, trust_env=False
            ) as client:
                async with client.stream(
                    "POST", m.base.rstrip("/") + "/chat/completions", headers=auth, json=body
                ) as r:
                    if r.status_code != 200:
                        if (r.status_code == 429 or r.status_code >= 500) and attempt < m.retries:
                            await asyncio.sleep(0.4 * 2**attempt)
                            continue
                        raise Problem(
                            f"模型请求失败（HTTP {r.status_code}），请检查模型、权限与协议设置"
                        )
                    tool = ""
                    args = ""
                    async for line in r.aiter_lines():
                        if not line.startswith("data:"):
                            continue
                        if line[5:].strip() == "[DONE]":
                            break
                        data = json.loads(line[5:])
                        if "error" in data:
                            raise Problem("供应商报告请求失败")
                        if usage is not None and data.get("usage"):
                            for k in ("prompt_tokens", "completion_tokens", "total_tokens"):
                                usage[k] = int(data["usage"].get(k) or 0)
                        choices = data.get("choices") or []
                        if not choices:
                            continue
                        if choices[0].get("finish_reason") in ("length", "content_filter"):
                            raise Problem("协议错误，响应被截断或过滤，请缩短单次调用")
                        delta = choices[0].get("delta") or {}
                        for call in delta.get("tool_calls") or []:
                            if call.get("index", 0) != 0:
                                raise Problem("每轮只允许一个工具")
                            fn = call.get("function") or {}
                            tool += fn.get("name") or ""
                            part = fn.get("arguments") or ""
                            if part:
                                yield ("\n<action>" if not args else "") + part
                                args += part
                                received = True
                            if len(args) > 24000:
                                raise Problem("工具参数过长")
                        if delta.get("content") and not tool:
                            received = True
                            yield delta["content"]
                    if args and not tool:
                        raise Problem("协议错误，缺少函数名称")
                    if tool:
                        if tool != "aether_action":
                            if tool not in [t["function"]["name"] for t in body.get("tools", [])]:
                                raise Problem("协议错误，模型返回未知函数")
                            if usage is not None:
                                usage["native"] = tool
                        if usage is not None:
                            usage["function"] = True
                        if not args:
                            raise Problem("缺少函数参数")
                        return
                    if not received:
                        raise Problem("未收到有效的流式回复")
                    return
        except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError) as exc:
            if received or attempt >= m.retries or not isinstance(exc, httpx.HTTPError):
                raise Problem("模型连接中断或响应格式无效") from None
            await asyncio.sleep(0.4 * 2**attempt)


async def test_model(m: Model):
    async for _ in stream(m, [{"role": "user", "content": "Reply OK."}], protocol="prompt"):
        pass
    return {"stream": True, "chat": True, "message": "连接成功，支持流式对话"}


async def detect(m: Model):
    flags = {}
    for mode in ("tools", "json"):
        meta = {}
        msg = (
            'Call aether_action with {"tool":"reply","text":"OK"}.'
            if mode == "tools"
            else 'Return JSON {"tool":"reply","text":"OK"}.'
        )
        try:
            raw = "".join(
                [s async for s in stream(m, [{"role": "user", "content": msg}], meta, mode)]
            )
            parsed = json.loads(raw.split("\n<action>")[-1])
            flags[mode] = parsed.get("tool") == "reply" and (
                mode != "tools" or bool(meta.get("function"))
            )
        except (Problem, ValueError, AttributeError):
            flags[mode] = False
    return flags
