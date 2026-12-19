"""Build reports solely from versioned computations. No model-provided quantities."""

import json
import re
from datetime import datetime
from decimal import Decimal

from sqlglot import exp

from . import charts, objects, query
from .data import where
from .models import Scope
from .storage import Problem, connection, db, ident, one, source, uid


def dashboard(spec, action, ctx, body):
    ids = action.get("charts") or [
        o["resource"] for o in body["outputs"] if o.get("resource") and o["tool"] == "chart"
    ]
    if len(ids) < 2 and not action.get("charts"):
        ids = [o["id"] for o in ctx["resources"] if o["kind"] == "chart"]
    tiles = []
    with db() as cx:
        for rid in dict.fromkeys(ids):
            r = one(
                cx,
                "SELECT * FROM resources WHERE id=? AND project=? AND kind='chart' AND state='active'",
                rid,
                spec.project,
            )
            obj = json.loads(r["body"])
            if obj.get("tiles"):
                continue
            objects.validate(cx, r["dataset"], spec.project, r["version"])
            i = len(tiles)
            cfg = {**obj["config"], "version": r["version"]}
            charts.chart(r["dataset"], charts.Chart(**cfg))
            tiles.append(
                dict(
                    key=uid(),
                    did=r["dataset"],
                    resource=rid,
                    config=cfg,
                    x=(i % 2) * 50,
                    y=(i // 2) * 335,
                    w=49,
                    h=320,
                )
            )
            if len(tiles) == 12:
                break
    if len(tiles) < 2:
        raise Problem("仪表盘需要至少两张有效图表，请检查 charts 列表")
    return dict(config=tiles[0]["config"], tiles=tiles)


def facts(ds, cfg):
    with db() as cx, connection() as con:
        q = source(cx, ds)[0] + where(ds["fields"], cfg)
        con.execute(f"CREATE VIEW scope AS {q}")
        y = ident(cfg.y)
        total, valid, missing, unique = con.execute(f"""SELECT count(*),count({y}),
          {"+".join("count(*)-count(" + ident(k) + ")" for k in ds["fields"])},
          (SELECT count(*) FROM (SELECT DISTINCT * EXCLUDE (__aether_row_id) FROM scope)) FROM scope""").fetchone()
        details = [
            f"{ds['name']} · v{ds['version']} · 来源对象 {ds['n']} 行，分析范围 {total} 行，{cfg.y} 非空 {valid} 行。缺失单元格 {missing} 个，完全重复 {total - unique} 行。"
        ]
        if charts.numeric(ds["fields"][cfg.y]) and valid:
            a, b, c, d, e, abnormal = (
                con.execute(f"""WITH stats AS (SELECT min({y}) a,quantile_cont({y},0.25) __q1,median({y}) c,
                quantile_cont({y},0.75) __q3,max({y}) e FROM scope)
                SELECT *,(SELECT count(*) FROM scope WHERE {y}<stats.__q1-1.5*(stats.__q3-stats.__q1) OR {y}>stats.__q3+1.5*(stats.__q3-stats.__q1)) FROM stats""").fetchone()
            )
            details.append(
                f"{cfg.y} 分布 · 最小值 {a}，中位数 {c}，最大值 {e}。四分位区间 {b} 至 {d}，按 1.5 倍四分位距检出 {abnormal} 行潜在异常。"
            )
        for field, typ in ds["fields"].items():
            if typ.startswith(("DATE", "TIMESTAMP")):
                start, end = con.execute(
                    f"SELECT MIN({ident(field)}),MAX({ident(field)}) FROM scope"
                ).fetchone()
                if start is not None:
                    details.append(f"{field} 范围 · {start} 至 {end}。")
        return details


def reconcile(cx, ds, cfg, total):
    """Compare additive, unfiltered grouped results to the original versioned input."""
    rule = json.loads(ds["rule"] or "{}")
    if (
        not isinstance(rule, dict)
        or rule.get("object") != "sql"
        or not rule.get("aggregated")
        or cfg.filters
        or cfg.search
        or cfg.agg not in ("sum", "raw")
    ):
        return ""
    tree = query.parse(rule["sql"])[0]
    if (
        not isinstance(tree, exp.Select)
        or not tree.args.get("group")
        or any(
            tree.args.get(key)
            for key in (
                "with_",
                "joins",
                "where",
                "having",
                "limit",
                "offset",
                "qualify",
                "distinct",
                "sample",
            )
        )
    ):
        return ""
    refs = list(tree.find_all(exp.Table))
    if len(refs) != 1 or refs[0].name.lower() != "data" or tree.find(exp.Subquery, exp.Unnest):
        return ""
    expr = next((e.unalias() for e in tree.expressions if e.alias_or_name == cfg.y), None)
    if isinstance(expr, exp.Round):
        expr = expr.this
    if not isinstance(expr, exp.Sum) or not isinstance(expr.this, exp.Column):
        return ""
    key = rule["input"]
    parent = objects.validate(cx, key, ds["project"], rule["dependencies"][key])
    field = expr.this.name
    if field not in parent["fields"]:
        return ""
    sql = source(cx, parent)[0] + where(parent["fields"], Scope(**rule["scope"]))
    col = ident(field)
    with connection() as con:
        n, valid, value = con.execute(
            f"SELECT count(*),count({col}),sum({col}) FROM ({sql})"
        ).fetchone()
    if value is None:
        return ""
    delta = Decimal(str(total)) - Decimal(str(value))
    status = (
        "分组汇总与源表合计一致"
        if abs(delta) <= max(Decimal("1e-9"), abs(Decimal(str(value))) * Decimal("1e-12"))
        else f"分组合计与源表相差 {delta}，请核对舍入精度和分组口径"
    )
    return f"源表复核 · {parent['name']} v{parent['version']}，范围 {n} 行，{field} 非空 {valid} 行，合计 {value}。{status}。"


def assemble(did, spec, body, out, action):
    images = []
    notes = [datetime.now().astimezone().strftime("分析时间 · %Y-%m-%d %H:%M %z")]
    limits = ["仅描述对应版本与筛选范围，不推断因果。各图独立计算，不能将各图指标相加。"]
    seen = set()
    first = charts.Chart(**out["chart"])
    with db() as cx:
        ds = objects.validate(cx, did, spec.project, first.version)
        notes.extend(facts(ds, first))
        inputs = [
            out,
            *[o for o in body["outputs"] if o["tool"] == "chart" and o.get("decision") != "reject"],
        ]
        if len(inputs) < 3 and not action.get("target"):
            # Supplement only comparable dimensions of the same source and measure.
            with connection() as con:
                q = source(cx, ds)[0] + where(ds["fields"], first)
                for k, typ in ds["fields"].items():
                    if k in (first.x, first.y) or not typ.startswith(
                        ("VARCHAR", "DATE", "TIMESTAMP", "BOOLEAN")
                    ):
                        continue
                    n = con.execute(f"SELECT count(distinct {ident(k)}) FROM ({q})").fetchone()[0]
                    if not 2 <= n <= 40 or first.agg == "raw":
                        continue
                    inputs.append(
                        dict(
                            input=did,
                            chart={
                                **first.model_dump(),
                                "x": k,
                                "kind": "line"
                                if typ.startswith(("DATE", "TIMESTAMP"))
                                else "horizontal",
                                "title": f"{first.y} · 按{k}对比",
                                "group": "",
                                "z": "",
                                "top": None,
                            },
                        )
                    )
                    if len(inputs) >= 4:
                        break
        for item in inputs:
            key = item.get("sourceId") or item.get("input") or did
            cfg = charts.Chart(**item["chart"])
            marker = (
                key,
                cfg.version,
                cfg.x,
                cfg.y,
                cfg.agg,
                cfg.kind,
                cfg.group,
                cfg.z,
                cfg.search,
                str(cfg.filters),
            )
            if marker in seen:
                continue
            seen.add(marker)
            d = objects.validate(cx, key, spec.project, cfg.version)
            result = charts.chart(key, cfg)
            m = result["metrics"]
            pts = result["points"]
            peak = max(pts, key=lambda p: Decimal(p["metric"]))
            caption = f"{cfg.title} · {d['name']} v{cfg.version} · {cfg.x} / {cfg.y}（{cfg.agg}）"
            text = (
                f"{caption}\n输入 {m['n']} 行，非空 {m['valid']} 行，"
                + ("非空计数" if cfg.agg == "count" else "输入列合计")
                + f" {m['total']}。"
            )
            if cfg.kind not in charts.RAW and cfg.kind != "correlation":
                text += f"展示范围最高点为 {peak['dim']}（{peak['metric']}）。"
            if cfg.kind in ("line", "smooth", "area") and len(pts) > 1:
                text += f"按横轴排序，首点 {pts[0]['dim']} 为 {pts[0]['metric']}，末点 {pts[-1]['dim']} 为 {pts[-1]['metric']}。"
            if result["sampled"]:
                limits.append(
                    f"{cfg.title} 仅展示 {len(pts)} / {result['total']} 个点，最高点仅限展示范围。"
                )
            elif cfg.agg in ("count", "raw", "sum") and cfg.kind != "correlation":
                summed = sum(Decimal(p["metric"]) for p in pts)
                if abs(summed - Decimal(m["total"])) <= max(
                    Decimal("1e-9"), abs(summed) * Decimal("1e-12")
                ):
                    text += "图中数值之和与输入列统计一致。"
                    if (
                        summed > 0
                        and all(Decimal(p["metric"]) >= 0 for p in pts)
                        and cfg.kind in charts.RANK
                    ):
                        text += f"最高项占比 {Decimal(peak['metric']) * 100 / summed:.2f}%。"
                else:
                    limits.append(f"{cfg.title} 展示点合计与输入统计不同，请核对空维度及分组范围。")
            if ds_check := reconcile(cx, d, cfg, m["total"]):
                text += "\n" + ds_check
            notes.append(text)
            rule = json.loads(d["rule"] or "{}")
            images.append(
                dict(
                    did=key,
                    config=result["config"],
                    caption=caption,
                    sql=result["sql"],
                    origin=rule.get("sql") if isinstance(rule, dict) else None,
                    dependencies=objects.meta(d)["dependencies"],
                )
            )
            if len(images) >= 12:
                break
    if any(re.search(r"[%％]|百分比|占比", f["config"]["y"]) for f in images):
        limits.append(
            "比例列按查询返回精度展示。逐项四舍五入后总和可能偏离 100%，以未舍入分子与分母为准。"
        )
    if len(images) == 1:
        limits.append("本次仅包含一张有效图表，其他维度未覆盖。")
    if body.get("skipped"):
        limits.append("部分步骤已跳过，未对缺失部分作出结论。")
    for step in body["outputs"]:
        if step["tool"] == "profile":
            notes.insert(1, "质量检查 · " + step["summary"])
        if step["tool"] == "python":
            notes.append(step["summary"] + "，仅对实际输入范围有效。")
    notes.append(
        "复核建议 · 优先核对峰值分组的原始记录。涉及异常、重复或空值时，确认业务口径后再决定是否剔除。"
    )
    return dict(
        conclusion="\n\n".join(notes),
        limit="\n".join(limits),
        figures=images[1:],
        primary=images[0],
    )
