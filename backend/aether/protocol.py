"""Single action contract used by native tools and structured JSON clients."""

import json
import re

from pydantic import ValidationError

from . import charts, clean
from .storage import Problem

# description, mandatory arguments, optional arguments, result fields, permission
TOOLS = {
    "plan": ("制定待确认计划", "text", "", "text", "Plan"),
    "reply": ("回答或请求澄清", "text", "", "text", "read"),
    "profile": ("计算行数、缺失及重复", "", "input", "profile", "read"),
    "sql": (
        "DuckDB 查询，data 指向 input",
        "sql",
        "input name save target",
        "data",
        "read/approval",
    ),
    "verify": ("单个布尔值校验", "sql", "input", "summary", "read"),
    "python": ("隔离 Python，result 为字典列表", "code", "input name target", "script", "Agent"),
    "clean": ("预览清洗", "rule", "", "rule", "approval"),
    "chart": ("基于数据对象制图", "", "input chart target name", "chart metrics", "Agent"),
    "report": (
        "汇编已验证图表",
        "",
        "input chart target name conclusion",
        "chart metrics",
        "Agent",
    ),
    "dashboard": ("组装图表为仪表盘", "", "charts name", "chart", "Agent"),
    "use_dataset": ("切换项目表", "name", "", "dataset", "read"),
    "list_data_sources": ("列出活动连接", "", "", "metadata", "read"),
    "list_schemas": ("列出数据库或模式", "", "source", "metadata", "read"),
    "list_tables": ("列出可访问表", "", "source schema", "metadata", "read"),
    "describe_table": ("获取字段及结构", "table", "source schema", "metadata", "read"),
    "preview_table": ("只读抽样", "table", "source schema", "data", "read"),
    "execute_readonly_sql": ("外部只读查询", "sql", "source", "data", "read/approval"),
    "import_database_snapshot": ("导入数据库快照", "sql", "source name", "dataset", "approval"),
}
types = {"more": bool, "save": bool, "rule": dict, "chart": dict, "steps": list, "charts": list}


def contract(names):
    labels = {str: "string", list: "array", bool: "boolean", dict: "object"}
    return {
        k: dict(
            description=d,
            required=req.split(),
            args={field: labels[types.get(field, str)] for field in (req + " " + opt).split()},
            returns=out.split(),
            permission=perm,
        )
        for k, (d, req, opt, out, perm) in TOOLS.items()
        if k in names
    }


def parse(raw, mode):
    raw = raw.split("\n<action>")[-1].strip()
    if raw.startswith(("\x60\x60\x60json", "\x60\x60\x60\n")):
        raw = raw.split("\n", 1)[-1].removesuffix("\x60\x60\x60").strip()
    if not raw:
        raise Problem("协议错误，模型返回空响应")
    if not raw.startswith(("{", "[")) and not re.search(r'\{\s*"|\x60\x60\x60json', raw):
        return dict(tool="plan" if mode == "Plan" else "reply", text=raw)
    try:
        return json.loads(raw, parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
    except ValueError:
        raise Problem("协议错误，JSON 不完整或含额外说明，请返回单个完整动作") from None


def check(action, available, mode):
    if not isinstance(action, dict):
        raise Problem("协议错误，动作必须为 JSON 对象")
    name = action.get("tool")
    if not isinstance(name, str) or not name:
        raise Problem("协议错误，缺少有效的字符串 tool")
    if name not in TOOLS:
        raise Problem("工具不存在，请从 availableTools 选择")
    if name not in available:
        if mode == "Plan" or mode == "Ask" and TOOLS[name][4] in ("approval", "Agent", "Plan"):
            raise Problem(f"{mode} 模式未授权 {name}，请使用当前可用工具")
        raise Problem(f"{name} 所需的数据对象或活动连接不可用，请检查来源")
    _, req, opt, _, _ = TOOLS[name]
    for key in req.split():
        if not action.get(key):
            raise Problem(f"{name} 缺少必填参数 {key}")
    for key, value in action.items():
        if key not in (req + " " + opt + " tool more text steps").split():
            raise Problem(f"{name} 参数与工具不匹配，请遵循 contracts")
        if value is None and key == "target":
            continue
        if type(value) is not types.get(key, str) or (
            isinstance(value, list) and not all(isinstance(x, str) for x in value)
        ):
            raise Problem(f"{name} 参数 {key} 类型错误")
    if "input" in action and not action["input"].strip():
        raise Problem("数据对象 ID 不能为空")
    if name == "chart" and not (action.get("chart") or action.get("target")):
        raise Problem("chart 需要 chart 配置")
    try:
        if "rule" in action:
            clean.Rule.model_validate(action["rule"], strict=True)
        if "chart" in action:
            cfg = action["chart"]
            if set(cfg) & {"filters", "version", "search"}:
                raise Problem("图表的版本和筛选由绑定对象提供")
            charts.Chart.model_validate({"version": 1, "x": "", "y": "", **cfg}, strict=True)
    except ValidationError as exc:
        raise Problem(f"{name} 参数 {exc.errors()[0]['loc'][0]} 无效，请检查类型和允许值") from None


def check_result(out, pending):
    if pending or out.get("decision") == "reject":
        return
    for k in TOOLS[out["tool"]][3].split():
        kind = str if k in ("summary", "dataset", "text") else (dict, list)
        if not isinstance(out.get(k), kind):
            raise Problem(f"工具返回的 {k} 不符合协议")
