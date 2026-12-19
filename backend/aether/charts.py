"""ChartSpec v2. Shared calculation for the interactive and static renderers."""

import json
from typing import Literal

from pydantic import Field

from .data import require, where
from .models import Scope
from .storage import Problem, connection, db, info, records, source

KINDS = {
    "echarts": {
        "bar": "柱状图",
        "horizontal": "横向排名",
        "grouped": "分组柱状图",
        "stacked": "堆叠柱状图",
        "percent": "百分比堆叠",
        "line": "折线图",
        "smooth": "平滑折线",
        "step": "阶梯折线",
        "area": "面积图",
        "stackarea": "堆叠面积",
        "pie": "饼图",
        "donut": "环形图",
        "rose": "玫瑰图",
        "combo": "柱线组合",
        "dual": "双轴图",
        "waterfall": "瀑布图",
        "funnel": "漏斗图",
        "scatter": "散点图",
        "bubble": "气泡图",
        "heatmap": "分组热力图",
        "correlation": "相关性热力图",
        "sankey": "桑基图",
        "sunburst": "旭日图",
        "treemap": "矩形树图",
        "radar": "雷达图",
        "graph": "关系图",
        "parallel": "平行坐标",
        "calendar": "日历热力图",
        "map": "世界地图",
        "polar": "极坐标柱状图",
        "lollipop": "棒棒糖图",
        "pareto": "帕累托图",
        "effect": "涟漪散点图",
    },
    "plotly": {
        "scatter3d": "三维散点图",
        "line3d": "三维折线图",
        "surface": "三维曲面",
        "contour": "等高线图",
        "matrix": "散点矩阵",
        "density2d": "二维密度图",
        "box": "箱线图",
        "violin": "小提琴图",
        "histogram": "直方图",
        "strip": "条带图",
        "error": "误差棒图",
        "confidence": "均值置信区间",
        "residual": "回归残差图",
        "roc": "ROC 曲线",
        "pr": "精确率召回率曲线",
    },
    "matplotlib": {
        "stem": "茎叶线图",
        "ecdf": "经验分布",
        "hist": "频数直方图",
        "qq": "正态 Q-Q 图",
        "hexbin": "六边形密度",
        "customLine": "科研折线图",
    },
    "seaborn": {
        "kde": "核密度图",
        "regression": "线性回归",
        "statbox": "分组箱线图",
        "statviolin": "分组小提琴",
        "rug": "边际分布图",
        "swarm": "蜂群图",
    },
}
RAW = set(
    "scatter bubble effect parallel scatter3d line3d matrix density2d box violin histogram strip error confidence residual roc pr stem ecdf hist qq hexbin kde regression statbox statviolin rug swarm".split()
)
NUMX = set(
    "scatter bubble effect parallel scatter3d line3d matrix density2d residual roc pr hexbin regression surface contour".split()
)
THIRD = set("bubble parallel scatter3d line3d matrix dual combo".split())
GROUP = set(
    "stacked grouped percent stackarea sankey sunburst graph heatmap surface contour".split()
)
RANK = set("bar horizontal pie donut rose funnel treemap pareto lollipop".split())


class ChartSpec(Scope):
    version: int
    kind: str = "bar"
    engine: Literal["echarts", "plotly", "matplotlib", "seaborn"] | None = None
    x: str
    y: str
    group: str = ""
    z: str = ""
    agg: Literal["sum", "avg", "count", "min", "max", "raw"] = "sum"
    title: str = Field(default="数据图表", max_length=150)
    color: str = Field(default="#2274df", pattern=r"^#[0-9a-fA-F]{6}$")
    theme: Literal["ocean", "forest", "sunset", "ink"] = "ocean"
    top: int | None = Field(default=None, ge=1, le=300)
    reference: float | None = None
    annotation: str = Field(default="", max_length=180)
    labels: bool = True


Chart = ChartSpec


def catalog():
    return [
        {
            "id": k,
            "label": v,
            "engine": eng,
            "raw": k in RAW,
            "numeric": k in NUMX,
            "third": k in THIRD,
            "group": k in GROUP,
            "rank": k in RANK,
        }
        for eng, types in KINDS.items()
        for k, v in types.items()
    ]


def numeric(dtype):
    return dtype.startswith(
        (
            "INT",
            "UINT",
            "SMALL",
            "BIG",
            "UBIG",
            "DECIMAL",
            "FLOAT",
            "DOUBLE",
            "TINY",
            "HUGE",
            "REAL",
        )
    )


def check_grain(ds, spec):
    """Only sum one level of a derived table. Subtotals can duplicate every detail."""
    if spec.agg not in ("raw", "sum") or spec.kind in RAW:
        return False
    rule = json.loads(ds["rule"] or "{}")
    if not isinstance(rule, dict) or rule.get("object") != "sql" or not rule.get("aggregated"):
        return False
    from sqlglot import exp

    from . import query

    tree = query.parse(rule["sql"])[0]
    if not spec.filters and not spec.search:
        if tree.find(exp.Rollup, exp.Cube, exp.GroupingSets) or any(
            all(side.find(exp.AggFunc) for side in (union.left, union.right))
            for union in tree.find_all(exp.Union)
        ):
            raise Problem(
                "图表可能重复累计小计与明细。请用单一 GROUP BY 重新查询，每张图只使用一个汇总层级"
            )
        if isinstance(tree, exp.Select):
            expr = next((e.unalias() for e in tree.expressions if e.alias_or_name == spec.y), None)
            if isinstance(expr, exp.Round):
                expr = expr.this
            if isinstance(expr, exp.Window) and isinstance(
                expr.this, (exp.Sum, exp.Avg, exp.Count)
            ):
                raise Problem("窗口统计会在多行重复，无法将此列相加。请用单一分组查询生成图表")
    return True


def chart(did, spec: ChartSpec):
    k = spec.kind
    engine = next((e for e, items in KINDS.items() if k in items), None)
    if not engine:
        raise Problem("图表类型不支持")
    spec = spec.model_copy(update={"engine": engine})
    if k in RAW:
        spec.agg = "raw"
    with db() as cx, connection() as con:
        ds = info(cx, did, spec.version)
        fields = ds["fields"]
        aggregated = check_grain(ds, spec)
        x = require(fields, spec.x)
        y = require(fields, spec.y)
        if spec.agg != "count" and not numeric(fields[spec.y]):
            raise Problem("度量字段需为数值，请选择数值列或改用计数")
        if k in NUMX and not numeric(fields[spec.x]):
            raise Problem("横轴需要数值字段")
        if k in THIRD and not numeric(fields.get(spec.z, "")):
            raise Problem("请选择第三个数值字段")
        if k in GROUP and spec.group not in fields:
            raise Problem("请选择分组字段")
        if k in ("surface", "contour") and not numeric(fields[spec.group]):
            raise Problem("曲面与等高线的分组需要数值字段")
        if k == "calendar" and fields[spec.x] != "DATE":
            raise Problem("日历热力图需要日期字段")
        query = source(cx, ds)[0] + where(fields, spec)
        con.execute(f"CREATE VIEW data AS {query}")
        group = require(fields, spec.group) if k in GROUP else None
        extra = f", {group} AS grp" if group else ""
        valid = f"{x} IS NOT NULL" + (f" AND {group} IS NOT NULL" if group else "")
        z = require(fields, spec.z) if k in THIRD else None
        if k == "correlation":
            nums = [(c, require(fields, c)) for c, t in fields.items() if numeric(t)][:16]
            if len(nums) < 2:
                raise Problem("相关性分析需要至少两个数值字段")
            from .storage import lit

            sql = " UNION ALL ".join(
                f"SELECT {lit(a)} AS dim, corr({u},{v}) AS metric, {lit(b)} AS grp FROM data"
                for a, u in nums
                for b, v in nums
            )
            sql = f"SELECT * FROM ({sql}) WHERE isfinite(metric)"
        elif spec.agg == "raw":
            if aggregated or k in GROUP or k in ("dual", "combo"):
                keys = x + ("," + group if group else "")
                if con.execute(
                    f"SELECT 1 FROM data WHERE {valid} GROUP BY {keys} HAVING COUNT(*)>1 LIMIT 1"
                ).fetchone():
                    raise Problem("横轴与分组组合不唯一，请选择正确的分组列，或按图表维度重新汇总")
            if z:
                extra += f",{z} AS zval"
            sql = (
                f"SELECT {x} AS dim,{y} AS metric{extra} FROM data WHERE {valid} AND {y} IS NOT NULL"
                + (f" AND {z} IS NOT NULL" if z else "")
            )
        else:
            if z:
                extra += f",{spec.agg}({z}) AS zval"
            sql = (
                f"SELECT {x} AS dim,{spec.agg}({y}) AS metric{extra} FROM data WHERE {valid} GROUP BY 1"
                + (",3" if group else "")
                + " HAVING metric IS NOT NULL"
            )
        n = con.execute(f"SELECT count(*) FROM ({sql})").fetchone()[0]
        limit = (
            (spec.top or (30 if k in ("pie", "donut", "rose") else 300))
            if k in RANK
            else 300
            if k == "swarm"
            else 3000
            if k in RAW or group
            else 400
        )
        if k in RANK:
            selected = f"SELECT * FROM ({sql}) ORDER BY metric DESC,dim LIMIT {limit}"
        elif n > limit:
            if k in ("roc", "pr"):
                raise Problem("模型评估需使用完整样本，请先筛选至 3000 条以内")
            stride = (n + limit - 1) // limit
            selected = f"SELECT * EXCLUDE(rn) FROM (SELECT *,row_number() OVER (ORDER BY dim,metric) AS rn FROM ({sql})) WHERE (rn-1)%{stride}=0 ORDER BY rn"
        else:
            selected = f"SELECT * FROM ({sql}) ORDER BY dim,metric"
        points = records(con.execute(selected))
        if not points:
            raise Problem("没有可绘制的数据点，请调整字段或筛选条件")
        if k in ("pie", "donut", "rose", "percent", "pareto") and n > len(points):
            raise Problem("占比图需要完整分组，请先合并长尾类别或更换图种")
        if k in ("pie", "donut", "rose", "sankey", "treemap", "sunburst", "percent", "pareto") and (
            any(float(r["metric"]) < 0 for r in points)
            or not any(float(r["metric"]) > 0 for r in points)
        ):
            raise Problem("该图要求非负数且总和大于零")
        metrics = records(
            con.execute(f"""SELECT count(*) AS n,count({y}) AS valid,
                    {"sum(" + y + ") AS total,avg(" + y + ") AS mean" if spec.agg != "count" else "count(" + y + ") AS total,NULL AS mean"} FROM data""")
        )[0]
        return dict(
            points=points,
            total=n,
            sampled=n > len(points),
            sql=selected,
            version=spec.version,
            metrics=metrics,
            config=spec.model_dump(),
        )


def render(did, spec, fmt, dark):
    from io import BytesIO

    import matplotlib as mpl

    mpl.use("Agg")
    import matplotlib.pyplot as plt
    import numpy as np
    from scipy import stats

    result = chart(did, spec)
    k = spec.kind
    if k not in KINDS["seaborn"] and k not in KINDS["matplotlib"]:
        raise Problem("请选择静态科研图表")
    pts = result["points"]
    y = np.array([float(p["metric"]) for p in pts])
    x = [p["dim"] for p in pts]
    if len(y) < 2:
        raise Problem("至少需要两条有效记录")
    if (k in ("kde", "regression") and np.std(y) == 0) or (k == "regression" and len(set(x)) < 2):
        raise Problem("回归或密度估计需要非恒定数据")
    if k in ("statbox", "statviolin", "swarm") and len(set(x)) > 40:
        raise Problem("分组过多，请选择不超过 40 组的维度")
    with (
        plt.style.context("dark_background" if dark else "default"),
        mpl.rc_context(
            {
                "font.sans-serif": ["Microsoft YaHei", "SimHei", "Noto Sans CJK SC", "DejaVu Sans"],
                "axes.unicode_minus": False,
                "text.parse_math": False,
            }
        ),
    ):
        fig, ax = plt.subplots(figsize=(10, 5), layout="constrained")
        bg = "#161f2e" if dark else "white"
        fig.set_facecolor(bg)
        ax.set_facecolor(bg)
        try:
            c = spec.color
            if k in KINDS["seaborn"]:
                import seaborn as sns

                if k == "kde":
                    sns.kdeplot(x=y, ax=ax, color=c, fill=True)
                elif k == "regression":
                    sns.regplot(
                        x=np.array(x, float),
                        y=y,
                        ax=ax,
                        color=c,
                        seed=1,
                        scatter_kws={"alpha": 0.45},
                    )
                elif k == "rug":
                    sns.histplot(x=y, ax=ax, color=c)
                    sns.rugplot(x=y, ax=ax, color=c)
                else:
                    {"statbox": sns.boxplot, "statviolin": sns.violinplot, "swarm": sns.swarmplot}[
                        k
                    ](x=x, y=y, ax=ax, color=c)
            elif k == "stem":
                lines = ax.stem(x, y)
                plt.setp(lines.markerline, color=c)
                plt.setp(lines.stemlines, color=c)
            elif k == "ecdf":
                ax.ecdf(y, color=c)
            elif k == "hist":
                ax.hist(y, bins="auto", color=c, edgecolor=bg)
            elif k == "qq":
                stats.probplot(y, plot=ax)
            elif k == "hexbin":
                ax.hexbin(np.array(x, float), y, gridsize=24, cmap="viridis", mincnt=1)
            else:
                ax.plot(x, y, color=c, linewidth=2)
            if spec.reference is not None:
                ax.axhline(spec.reference, color="#e48b45", linestyle="--")
            if len(set(x)) > 10:
                ax.xaxis.set_major_locator(mpl.ticker.MaxNLocator(9))
            ax.set_title(spec.title, pad=18, loc="left", fontsize=16)
            if k != "qq":
                single = k in ("ecdf", "kde", "hist", "rug")
                ax.set_xlabel(spec.y if single else spec.x)
                ax.set_ylabel(
                    {"ecdf": "累计概率", "kde": "密度", "hist": "频数", "rug": "频数"}.get(
                        k, spec.y
                    )
                )
            if spec.annotation:
                fig.suptitle(spec.annotation, fontsize=10)
            ax.grid(axis="y", alpha=0.16)
            ax.spines[["top", "right"]].set_visible(False)
            out = BytesIO()
            fig.savefig(out, format=fmt, dpi=200)
            return out.getvalue()
        finally:
            plt.close(fig)
