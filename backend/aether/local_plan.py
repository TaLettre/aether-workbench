"""Transparent offline rules. Same authorization and computation path as model tools."""

import re

from .storage import ident


def decide(spec, ctx, body):
    text = spec.plan or spec.prompt
    done = body["outputs"]
    has = {r["tool"] for r in done}
    fields = ctx["fields"]
    numeric = [k for k, t in fields.items() if re.search("INT|FLOAT|DECIMAL|DOUBLE", t)]
    dims = [k for k in fields if k not in numeric and not re.search("编号|单号|代码", k)]
    prior = ctx["current"]["chart"]
    y = next(
        (k for k in numeric if k in text),
        prior.get("y") or (numeric[0] if len(numeric) == 1 else None),
    )
    x = next((k for k in dims if k in text), prior.get("x") or (dims[0] if dims else None))
    chart = bool(re.search("图|可视化|排名|美化", text))
    report = "报告" in text
    cleaning = bool(re.search("清洗|去重|重复|缺失", text))
    sales = bool(re.search("汇总|合计|统计|sql|分析|总额|求和", text, re.I))
    python = "python" in text.lower()
    if (
        re.search("原因|为什么|预测|同比|环比|中位数|平均|只看|排除|不含|不要|指定|过滤", text)
        or ctx["project"]["memory"]
    ):
        return dict(
            tool="reply",
            text="本地规则无法可靠理解该条件或项目规则。请使用模型，或在表格中先筛选再汇总。",
        )
    if not (chart or report or cleaning or sales or python or re.search("概览|质量|字段", text)):
        return dict(
            tool="reply",
            text="本地规则支持质量检查、去重、金额求和、分组图表和报告。其他问题请连接模型。",
        )
    if not y and (sales or report or chart):
        return dict(tool="reply", text="请明确一个数值指标。")
    if not x and (chart or report):
        return dict(tool="reply", text="请提供一个分类字段后再制图。")
    steps = ["检查字段、空值与完全重复行"]
    if cleaning and spec.mode != "Ask":
        steps.append("预览清洗并等待确认")
    if sales:
        steps.append("执行 SQL 汇总并核对总额")
    if python:
        steps.append("用 Python 检查样本")
    if chart or report:
        steps.append("生成图表")
    if report:
        steps.append("撰写报告")
    if spec.mode == "Plan":
        return dict(tool="plan", text=text + "\n" + " → ".join(steps))
    if "profile" not in has:
        return dict(tool="profile", text=steps[0], steps=steps, more=len(steps) > 1)
    if cleaning and "clean" not in has and spec.mode == "Agent":
        if spec.filters or spec.search:
            return dict(tool="reply", text="清洗仅支持全表，请清除筛选后重试。")
        if "缺失" in text and "删除" in text and y:
            rule = dict(op="drop", field=y)
        elif "补零" in text and y:
            rule = dict(op="fill", field=y, value="0")
        else:
            rule = dict(op="duplicate")
        return dict(
            tool="clean",
            rule=rule,
            text="清洗仅按明确规则执行，默认只移除完全重复行。",
            more=sales or python or chart or report,
        )
    more = spec.mode == "Agent" and (chart or report)
    if sales and "sql" not in has:
        col = ident(y)
        sql = f"SELECT COUNT(*) AS 记录数, COUNT({col}) AS 有效行, SUM({col}) AS 合计 FROM data"
        if x and x in text:
            sql = f"SELECT {ident(x)}, COUNT(*) AS 记录数, SUM({col}) AS 合计 FROM data GROUP BY 1 ORDER BY 3 DESC"
        return dict(
            tool="sql",
            name=y + "汇总",
            text=f"对{ctx['scope']}的{y}求和，空值不计。",
            sql=sql,
            more=spec.mode == "Agent",
        )
    if sales and "verify" not in has:
        col = ident(y)
        group = ident(x) if x else "1+0"
        sql = f"WITH t AS (SELECT {group} AS dim, SUM({col}) AS amount, COUNT(*) AS n FROM data GROUP BY 1) SELECT (coalesce(sum(n),0)=(SELECT COUNT(*) FROM data)) AND (SUM(amount) IS NOT DISTINCT FROM (SELECT SUM({col}) FROM data)) AS ok FROM t"
        return dict(
            tool="verify", sql=sql, text="按组重算，核对记录数与金额合计。", more=more or python
        )
    if python and "python" not in has and spec.mode == "Agent":
        return dict(
            tool="python",
            text="核对样本行数与缺失值，不推断全表。",
            code='print("样本行数", len(rows))\nprint("空值", sum(v is None for row in rows for v in row.values()))',
            more=more,
        )
    if more and "chart" not in has:
        kind = next(
            (
                v
                for k, v in [
                    ("排名", "horizontal"),
                    ("横", "horizontal"),
                    ("折线", "line"),
                    ("环形", "donut"),
                    ("面积", "area"),
                    ("饼", "pie"),
                    ("柱", "bar"),
                ]
                if k in text
            ),
            prior.get("kind", "bar"),
        )
        top = re.search(r"(?:前|top\s*)(\d+|十)", text, re.I)
        cfg = dict(x=x, y=y, kind=kind, agg="sum", title=f"按{x}汇总{y}")
        if top:
            cfg["top"] = 10 if top[1] == "十" else min(int(top[1]), 300)
        if "美化" in text:
            cfg.update(color="#086bcb", theme="ocean")
        return dict(
            tool="chart",
            text=f"按{x}比较{y}。",
            chart=cfg,
            target=spec.current if ctx["current"]["kind"] == "chart" else None,
            more=report,
        )
    if report and spec.mode == "Agent":
        return dict(
            tool="report",
            text="汇编本地计算结果和统计口径。",
            name=y + "分析报告",
            conclusion="\n".join(
                r["summary"] for r in done if r["tool"] in ("sql", "verify", "clean", "profile")
            ),
        )
    return dict(tool="reply", text="检查完成，请查看本地执行记录。")
