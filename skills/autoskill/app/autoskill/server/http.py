"""Bind the dashboard's small request types to Starlette routes."""
from __future__ import annotations

import inspect
import json
import re
from contextlib import suppress
from dataclasses import dataclass
from types import UnionType
from typing import Union, get_args, get_origin

from starlette.applications import Starlette
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.requests import Request
from starlette.responses import JSONResponse, Response
from starlette.routing import Route

PARAMETER = re.compile(r"\{(\w+)(?::[^}]+)?}")
INTEGER = re.compile(r"[+-]?[0-9]+(?:\.0+)?")
TRUE_VALUES = {"1", "true", "t", "yes", "y", "on"}
FALSE_VALUES = {"0", "false", "f", "no", "n", "off"}


@dataclass(frozen=True)
class Argument:
    name: str
    kind: type
    source: str
    default: object = inspect.Parameter.empty

    @property
    def location(self) -> list[str]:
        return [self.source] if self.source == "body" else [self.source, self.name]


def _fault(kind: str, location: list, message: str, value, **details) -> dict:
    return {"type": kind, "loc": location, "msg": message, "input": value, **details}


def _request_arguments(path: str, endpoint) -> list[Argument]:
    names = set(PARAMETER.findall(path))
    arguments = []
    for parameter in inspect.signature(endpoint, eval_str=True).parameters.values():
        annotation = parameter.annotation
        if get_origin(annotation) in (UnionType, Union):
            annotation = next(item for item in get_args(annotation) if item is not type(None))
        kind = get_origin(annotation) or annotation
        if kind is Request:
            source = "request"
        elif parameter.name in names:
            source = "path"
        elif kind is dict:
            source = "body"
        else:
            source = "query"
        arguments.append(Argument(parameter.name, kind, source, parameter.default))
    return arguments


def _scalar(argument: Argument, value):
    if value is None:
        if argument.default is not inspect.Parameter.empty:
            return argument.default, None
        return None, _fault("missing", argument.location, "Field required", None)
    if argument.kind is int:
        text = str(value).strip()
        if INTEGER.fullmatch(text):
            with suppress(ValueError):
                return int(text.partition(".")[0]), None
        return None, _fault("int_parsing", argument.location, "Input should be a valid integer, unable to parse string as an integer", value)
    if argument.kind is bool:
        text = str(value).casefold()
        if text in TRUE_VALUES or text in FALSE_VALUES:
            return text in TRUE_VALUES, None
        return None, _fault("bool_parsing", argument.location, "Input should be a valid boolean, unable to interpret input", value)
    return value, None


async def _object(argument: Argument, request: Request):
    body = await request.body()
    if not body:
        return _scalar(argument, None)
    media = request.headers.get("content-type", "").partition(";")[0].strip().lower()
    if not media or media == "application/json" or (media.startswith("application/") and media.endswith("+json")):
        try:
            value = json.loads(body)
        except json.JSONDecodeError as error:
            return None, _fault("json_invalid", ["body", error.pos], "JSON decode error", {}, ctx={"error": error.msg})
        except UnicodeDecodeError:
            raise HTTPException(400, "There was an error parsing the body") from None
    else:
        value = body.decode("utf-8", errors="replace")
    if value is None:
        return _scalar(argument, None)
    if not isinstance(value, dict):
        return None, _fault("dict_type", argument.location, "Input should be a valid dictionary", value)
    return value, None


def _bind(path: str, endpoint):
    arguments = _request_arguments(path, endpoint)
    asynchronous = inspect.iscoroutinefunction(endpoint)

    async def handle(request: Request):
        values, errors = {}, []
        for argument in arguments:
            if argument.source == "request":
                value, error = request, None
            elif argument.source == "body":
                value, error = await _object(argument, request)
            else:
                supplied = request.path_params if argument.source == "path" else request.query_params
                value, error = _scalar(argument, supplied.get(argument.name))
            values[argument.name] = value
            if error:
                errors.append(error)
        if errors:
            return JSONResponse({"detail": errors}, status_code=422)
        result = await endpoint(**values) if asynchronous else await run_in_threadpool(endpoint, **values)
        return result if isinstance(result, Response) else JSONResponse(result)

    return handle


async def _http_error(request: Request, error: HTTPException) -> Response:  # noqa: ARG001  # Starlette supplies the request.
    if error.status_code < 200 or error.status_code in (204, 304):
        return Response(status_code=error.status_code, headers=error.headers)
    return JSONResponse({"detail": error.detail}, status_code=error.status_code, headers=error.headers)


class DashboardApp(Starlette):
    def __init__(self, *, lifespan=None):
        super().__init__(lifespan=lifespan, exception_handlers={HTTPException: _http_error})

    def api_route(self, path: str, *, methods: list[str] | tuple[str, ...], include_in_schema: bool = True):
        def route(endpoint):
            native = Route(path, _bind(path, endpoint), methods=methods, name=endpoint.__name__, include_in_schema=include_in_schema)
            if "HEAD" not in methods:
                native.methods.discard("HEAD")
            self.router.routes.append(native)
            return endpoint

        return route

    def get(self, path: str):
        return self.api_route(path, methods=("GET",))

    def post(self, path: str):
        return self.api_route(path, methods=("POST",))

    def put(self, path: str):
        return self.api_route(path, methods=("PUT",))

    def patch(self, path: str):
        return self.api_route(path, methods=("PATCH",))

    def delete(self, path: str):
        return self.api_route(path, methods=("DELETE",))

    def exception_handler(self, error_type):
        def register(handler):
            self.add_exception_handler(error_type, handler)
            return handler

        return register

    def middleware(self, kind: str):
        if kind != "http":
            raise ValueError("Unsupported middleware type: " + kind)

        def register(handler):
            self.add_middleware(BaseHTTPMiddleware, dispatch=handler)
            return handler

        return register
