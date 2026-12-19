from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field


class Strict(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class Named(Strict):
    name: str = Field(min_length=1, max_length=150)


class Dataset(Named):
    temporary: bool = False
    id: str
    project: str
    version: int
    n: int
    fields: dict[str, str]
    parent: int | None
    redo: list[int]
    created: str


class ImportSpec(Named):
    project: str
    upload: str
    sheet: str | None = None
    types: dict[str, str]


class Filter(Strict):
    field: str
    op: Literal[
        "contains",
        "equals",
        "notEqual",
        "greaterThan",
        "lessThan",
        "blank",
        "notBlank",
        "startsWith",
        "endsWith",
        "greaterThanOrEqual",
        "lessThanOrEqual",
        "notContains",
    ]
    value: str = Field(default="", max_length=2048)


class Scope(Strict):
    filters: list[Filter] = Field(default_factory=list, max_length=50)
    search: str = Field(default="", max_length=512)


class Rows(Scope):
    start: int = Field(ge=0, default=0)
    limit: int = Field(gt=0, le=500, default=100)
    order: str | None = None
    desc: bool = False
    version: int | None = None


class Page(Strict):
    rows: list[dict[str, str | None]]
    total: int
    version: int


class Change(Strict):
    base: int
    op: Literal[
        "cell", "addRow", "deleteRow", "addColumn", "deleteColumn", "undo", "redo", "restore"
    ]
    field: str = ""
    row: int | None = Field(default=None, ge=1)
    value: str | None = Field(default=None, max_length=100000)
    dtype: str = "文本"
    target: int | None = None
    values: dict[str, str | None] = {}


class Resource(Named):
    revision: int | None = None
    id: str | None = None
    dataset: str
    version: int
    kind: Literal["query", "analysis", "chart", "report"]
    body: dict[str, Any]
