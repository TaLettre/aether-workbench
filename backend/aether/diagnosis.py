"""Map driver errors to safe diagnostics. Never forward raw DBAPI exceptions or URLs."""

import re
import socket
import ssl

from .storage import Problem

RULES = [
    (
        "1049 3D000 4060",
        "unknown database|database .* does not exist",
        "选择数据库",
        "数据库不存在",
        "核对库名，MySQL 和 MariaDB 可清空默认库后连接服务器",
    ),
    (
        "1044 1142 1143 42501 229",
        "permission|command denied|readonly",
        "权限检查",
        "数据库访问权限不足",
        "请管理员授予目标库和表的只读权限",
    ),
    (
        "1045 1698 28P01 28000 18456",
        "access denied|authentication failed|login failed|登录失败",
        "身份验证",
        "账号或密码验证失败",
        "核对用户名、密码与允许登录的客户端地址",
    ),
    (
        "1046",
        "no database selected",
        "选择数据库",
        "尚未选择默认数据库",
        "在资源树设置默认库或使用库名限定表名",
    ),
    (
        "1146 42P01 208",
        "no such table|table .*doesn.t exist|relation .*does not exist",
        "执行查询",
        "表或视图不存在",
        "刷新结构并检查库名、Schema 与表名",
    ),
    (
        "1054 42703 207",
        "unknown column|no such column|column .*does not exist",
        "执行查询",
        "字段不存在",
        "检查字段、别名及大小写",
    ),
    (
        "1064 42601 102",
        "syntax|parse error",
        "解析 SQL",
        "SQL 语法错误",
        "核对当前引擎方言和标识符引号",
    ),
    (
        "3024 57014 1969",
        "max_execution_time|statement timeout|query timeout",
        "执行查询",
        "查询超时",
        "减少扫描范围或调整查询超时",
    ),
    ("2026", "ssl|tls", "TLS 握手", "TLS 协商失败", "确认服务端支持 TLS，核对协议版本与客户端证书"),
    (
        "10061 111",
        "refused|10061",
        "建立网络连接",
        "目标端口拒绝连接",
        "检查服务、端口映射、监听地址和防火墙",
    ),
    (
        "11001",
        "getaddrinfo|name resolution|resolve host|translate host",
        "解析主机",
        "DNS 解析失败",
        "检查主机拼写、DNS 与 VPN 配置",
    ),
    (
        "10051 10065 101 113",
        "unreachable|no route",
        "建立网络连接",
        "目标网络或服务器不可达",
        "核对虚拟机网络、路由、代理和防火墙",
    ),
    (
        "2013 2006",
        "lost connection|gone away|connection reset|closed unexpectedly",
        "通信",
        "数据库连接中断",
        "检查服务和网络，重新连接后再试",
    ),
    (
        "1251 2059",
        "unsupported|incompatible|requires version",
        "加载驱动",
        "驱动或认证插件不兼容",
        "核对数据库版本和驱动支持的认证插件",
    ),
    ("", "locked|conflicting lock", "打开文件", "数据库文件被占用", "关闭其他写入程序后重试"),
]


def connection_error(e, stage="执行查询"):
    if isinstance(e, Problem) and hasattr(e, "diagnostic"):
        return e
    chain = []
    while e and e not in chain:
        chain.append(e)
        e = (
            getattr(e, "orig", None)
            or getattr(e, "original_exception", None)
            or e.__cause__
            or e.__context__
        )
    err = chain[-1]
    text = " ".join(str(x).lower() for x in chain)
    codes = [
        str(value)
        for x in chain
        for value in (
            (x.args or [""])[0],
            getattr(x, "sqlstate", None),
            getattr(x, "winerror", None),
        )
        if value
    ]
    codes = [v for v in codes if re.fullmatch("[0-9A-Z]{1,6}", v)]
    cert = next((x for x in chain if isinstance(x, ssl.SSLCertVerificationError)), None)
    if cert or "certificate" in text or "证书链" in text:
        code = getattr(cert, "verify_code", None)
        if code:
            codes.insert(0, str(code))
        reason = "证书链不受信任"
        hint = "选择签发该服务端证书的可信 CA 文件，并检查中间证书链"
        if code in (62, 64) or "mismatch" in text or "does not match" in text:
            reason, hint = "证书主机名不匹配", "使用证书 SAN 中的域名或重新签发包含目标地址的证书"
        elif code in (9, 10) or "expired" in text:
            reason, hint = "证书过期或尚未生效", "检查系统时钟并更新证书"
        stage = "TLS 证书验证"
    elif (
        any(isinstance(x, ImportError) for x in chain)
        or "odbc driver" in text
        and isinstance(err, Problem)
    ):
        stage, reason, hint = (
            "加载驱动",
            "数据库驱动缺失",
            "安装对应 x64 驱动，SQL Server 需要 Microsoft ODBC Driver 18",
        )
    elif "queuepool" in text:
        stage, reason, hint = "连接池", "连接池已耗尽", "关闭长查询或增加连接池容量"
    elif "ssh" in text or stage == "SSH 隧道":
        stage, reason, hint = "SSH 隧道", "SSH 转发失败", "检查 OpenSSH、密钥、跳板机和主机信任"
    elif isinstance(chain[0], Problem):
        reason = chain[0].message
        hint = "检查该阶段配置后重新测试"
    elif isinstance(err, socket.gaierror):
        stage, reason, hint = "解析主机", "DNS 解析失败", "检查主机拼写、DNS 和 VPN"
    elif "timed out" in text or "timeout" in text or "10060" in text:
        reason = "查询超时" if stage == "执行查询" else "连接超时"
        hint = "检查网络、代理、虚拟机端口映射与超时设置"
    else:
        stage, reason, hint = next(
            (
                (st, r, h)
                for keys, pattern, st, r, h in RULES
                if set(codes) & set(keys.split()) or re.search(pattern, text)
            ),
            (stage, "驱动未完成本次请求", "核对服务端日志及驱动版本"),
        )
        if stage == "通信" and "handshake" in text:
            stage, reason = "初始握手", "数据库握手中断"
    code = "/".join(dict.fromkeys(codes)) or "无"
    problem = Problem(f"{stage} · {reason}（{code}）。{hint}")
    problem.diagnostic = dict(
        stage=stage, reason=reason, code=code, hint=hint, driverError=type(err).__name__
    )
    return problem
