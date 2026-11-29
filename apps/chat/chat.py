"""Local chat client for Agent Tool Gateway (MCP and NLIP). See LICENSE and NOTICE.md."""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import secrets
import time
import uuid
from collections.abc import Callable
from contextvars import ContextVar
from dataclasses import dataclass, field
from enum import StrEnum
from html import escape
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import unquote, urlsplit

import httpx
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from langchain_core.language_models import BaseChatModel
from langchain_core.messages import (
    BaseMessage,
    HumanMessage,
    SystemMessage,
    ToolMessage,
)
from langchain_core.tools import StructuredTool
from langchain_mcp_adapters.client import MultiServerMCPClient
from langchain_openai import ChatOpenAI
from markdown_it import MarkdownIt
from mcp.types import CallToolResult
from pydantic import BaseModel, Field

STATIC = Path(__file__).with_name("static")
Transport = Literal["mcp", "nlip"]
NLIP_TOOLS_VERSION = 1
NLIP_APPROVALS_LABEL = "atg.approvals"


def render_markdown(text: str) -> str:
    parser = MarkdownIt("commonmark", {"html": False}).enable("table")

    def safe_link(url: str) -> bool:
        canonical = "".join(c for c in unquote(url) if ord(c) > 32).lower()
        try:
            return not canonical.startswith("//") and urlsplit(canonical).scheme in {
                "",
                "http",
                "https",
                "mailto",
            }
        except ValueError:
            return False

    parser.validateLink = safe_link
    parser.renderer.rules["image"] = lambda tokens, idx, *_: escape(tokens[idx].content)
    return parser.render(text)


class TurnState(StrEnum):
    IDLE = "idle"
    RUNNING = "running"
    COMPLETE = "complete"
    NEEDS_INPUT = "needs_input"
    BLOCKED = "blocked"
    LIMIT_REACHED = "limit_reached"
    ERROR = "error"
    CANCELED = "canceled"


def safety_stop(message: ToolMessage) -> tuple[TurnState, str] | None:
    raw = message.artifact if isinstance(message.artifact, dict) else {}
    structured = raw.get("structuredContent", {})
    if not isinstance(structured, dict):
        return None
    outcome = structured.get("outcome")
    if outcome in {"execution_unknown", "executed_result_withheld"} or (
        raw.get("isError") and outcome == "not_executed"
    ):
        return (
            TurnState.BLOCKED,
            f"Stopped after ATG {outcome}. No automatic retry.",
        )
    if structured.get("sessionId"):
        state = structured.get("state")
        if state == "awaiting_user":
            return TurnState.NEEDS_INPUT, "ATG negotiation needs user input."
        if state in {"failed", "expired", "closed", "attempted"}:
            return TurnState.BLOCKED, f"ATG negotiation is {state}."
    return None


class Status(BaseModel):
    type: Literal["status"] = "status"
    state: TurnState
    message: str


class Assistant(BaseModel):
    type: Literal["assistant"] = "assistant"
    text: str


class ToolStart(BaseModel):
    type: Literal["tool_start"] = "tool_start"
    call_id: str
    name: str
    arguments: dict


class ToolResult(BaseModel):
    type: Literal["tool_result"] = "tool_result"
    call_id: str
    name: str
    result: str
    outcome: Literal["success", "error", "canceled"]
    execution: str | None = None
    structured_content: dict | None = None


class Done(BaseModel):
    type: Literal["done"] = "done"
    state: TurnState


class Error(BaseModel):
    type: Literal["error"] = "error"
    message: str


Event = Annotated[
    Status | Assistant | ToolStart | ToolResult | Done | Error,
    Field(discriminator="type"),
]


@dataclass
class Conversation:
    messages: list[BaseMessage] = field(default_factory=list)
    events: list[dict] = field(default_factory=list)
    state: TurnState = TurnState.IDLE
    turns: int = 0
    transport: Transport = "mcp"
    nlip_peer_tokens: list[dict] = field(default_factory=list)


class Prompt(BaseModel):
    text: str = Field(min_length=1, max_length=12000)


@dataclass(frozen=True)
class Settings:
    mcp_url: str = "http://127.0.0.1:8787/mcp"
    nlip_url: str | None = None
    nlip_agent_url: str | None = None
    nlip_cache_ttl: float = 300.0
    model: str = "gpt-4.1-mini"
    max_sessions: int = 64
    max_turns: int = 20
    turn_timeout: float = 180
    system_prompt: str = ""
    public_origin: str = "https://chat.atg.localhost"
    private_port: int = 8030

    def resolved_nlip_url(self) -> str:
        if self.nlip_url:
            return self.nlip_url
        if self.mcp_url.endswith("/mcp"):
            return self.mcp_url[:-4] + "/nlip"
        return "http://127.0.0.1:8787/nlip"

    @classmethod
    def from_env(cls):
        return cls(
            mcp_url=os.getenv("MCP_URL", cls.mcp_url),
            nlip_url=os.getenv("NLIP_URL") or None,
            nlip_agent_url=os.getenv("NLIP_AGENT_URL") or None,
            model=os.getenv("AGENT_MODEL", cls.model),
            system_prompt=os.getenv("CHAT_SYSTEM_PROMPT", ""),
            public_origin=os.getenv("ATG_CHAT_ORIGIN", cls.public_origin),
        )


class NlipCatalogClient:
    """Stateless ATG /nlip client with 5-minute TTL tool cache and refresh-on-failure."""

    def __init__(
        self,
        endpoint: str,
        *,
        cache_ttl: float = 300.0,
        monotonic: Callable[[], float] = time.monotonic,
    ):
        self.endpoint = endpoint
        self.cache_ttl = cache_ttl
        self._monotonic = monotonic
        self._cached_tools: list[dict] | None = None
        self._cache_expires_at: float = 0.0
        self._inflight: asyncio.Task[list[dict]] | None = None
        self._generation: int = 0

    def invalidate(self) -> None:
        self._generation += 1
        self._cached_tools = None
        self._cache_expires_at = 0.0
        self._inflight = None

    async def _exchange(self, payload: dict) -> tuple[dict, list[dict]]:
        request_id = str(uuid.uuid4())
        body = {
            "format": "structured",
            "subformat": "json",
            "content": {"version": NLIP_TOOLS_VERSION, "requestId": request_id, **payload},
        }
        async with httpx.AsyncClient(timeout=30.0, follow_redirects=False) as http:
            response = await http.post(self.endpoint, json=body)
            response.raise_for_status()
            message = response.json()
        if (
            not isinstance(message, dict)
            or message.get("format") != "structured"
            or str(message.get("subformat", "")).lower() != "json"
            or not isinstance(message.get("content"), dict)
        ):
            raise ValueError("Expected structured/json NLIP response")
        content = message["content"]
        if content.get("requestId") != request_id:
            raise ValueError("Correlated NLIP response mismatch")
        submessages = message.get("submessages")
        return content, submessages if isinstance(submessages, list) else []

    async def list_tools(self, *, refresh: bool = False) -> list[dict]:
        if not refresh and self.cache_ttl > 0:
            if (
                self._cached_tools is not None
                and self._monotonic() < self._cache_expires_at
            ):
                return json.loads(json.dumps(self._cached_tools))
            if self._inflight is not None and not self._inflight.done():
                return json.loads(json.dumps(await asyncio.shield(self._inflight)))

        generation = self._generation

        async def _fetch() -> list[dict]:
            try:
                content, _ = await self._exchange({"kind": "tools.list"})
                if content.get("kind") != "tools.catalog" or content.get("ok") is not True:
                    if self._generation == generation:
                        self.invalidate()
                    raise RuntimeError("ATG NLIP catalog unavailable")
                tools = content.get("tools", [])
                if not isinstance(tools, list):
                    if self._generation == generation:
                        self.invalidate()
                    raise RuntimeError("Invalid ATG NLIP catalog")
                if self.cache_ttl > 0 and self._generation == generation:
                    self._cached_tools = json.loads(json.dumps(tools))
                    self._cache_expires_at = self._monotonic() + self.cache_ttl
                return tools
            except Exception:
                if self._generation == generation:
                    self.invalidate()
                raise

        task = asyncio.create_task(_fetch())
        if not refresh and self.cache_ttl > 0:
            self._inflight = task
        try:
            return json.loads(json.dumps(await asyncio.shield(task)))
        finally:
            if self._inflight is task:
                self._inflight = None

    async def begin_operation(self, goal: str) -> str:
        content, _ = await self._exchange({"kind": "operation.begin", "goal": goal})
        if (
            content.get("kind") != "operation.state"
            or content.get("ok") is not True
            or not isinstance(content.get("operationId"), str)
        ):
            raise RuntimeError("Could not begin ATG operation")
        return content["operationId"]

    async def close_operation(self, operation_id: str) -> None:
        try:
            await self._exchange({"kind": "operation.close", "operationId": operation_id})
        except Exception:
            pass

    async def invoke(
        self,
        upstream: str,
        tool: str,
        arguments: dict,
        *,
        operation_id: str | None = None,
        rationale: str | None = None,
    ) -> tuple[dict, list[dict]]:
        payload: dict = {
            "kind": "tools.invoke",
            "upstream": upstream,
            "tool": tool,
            "arguments": arguments,
        }
        if operation_id is not None:
            payload["operationId"] = operation_id
        if rationale is not None:
            payload["rationale"] = rationale
        try:
            content, submessages = await self._exchange(payload)
        except Exception:
            self.invalidate()
            raise
        if content.get("kind") != "tools.result":
            self.invalidate()
            raise RuntimeError("Invalid ATG NLIP invocation response")
        if content.get("ok") is not True:
            self.invalidate()
        approvals: list[dict] = []
        for part in submessages:
            if (
                isinstance(part, dict)
                and part.get("format") == "structured"
                and str(part.get("subformat", "")).lower() == "json"
                and part.get("label") == NLIP_APPROVALS_LABEL
                and isinstance(part.get("content"), dict)
                and isinstance(part["content"].get("approvals"), list)
            ):
                approvals = part["content"]["approvals"]
        return content, approvals


def create_app(
    *,
    settings: Settings | None = None,
    chat_model: BaseChatModel | None = None,
    monotonic: Callable[[], float] = time.monotonic,
) -> FastAPI:
    settings = settings or Settings.from_env()
    public = urlsplit(settings.public_origin)
    if (
        public.scheme != "https"
        or public.netloc != "chat.atg.localhost"
        or public.path not in {"", "/"}
        or public.query
        or public.fragment
    ):
        raise ValueError("ATG_CHAT_ORIGIN must be https://chat.atg.localhost")
    public_origin = "https://chat.atg.localhost"
    sessions: dict[str, Conversation] = {}
    active_call: ContextVar[str] = ContextVar("chat_tool_call")
    active_operation: ContextVar[str | None] = ContextVar("chat_operation_id", default=None)

    async def preserve_result(request, handler):
        result = await handler(request)
        if isinstance(result, CallToolResult):
            return ToolMessage(
                content=json.dumps(result.model_dump(mode="json")),
                tool_call_id=active_call.get(),
                name=request.name,
                status="error" if result.isError else "success",
                artifact=result.model_dump(mode="json"),
            )
        return result

    mcp_client = MultiServerMCPClient(
        {
            "agent-tool-gateway": {
                "url": settings.mcp_url,
                "transport": "streamable_http",
            }
        },
        tool_interceptors=[preserve_result],
    )
    nlip_client = NlipCatalogClient(
        settings.resolved_nlip_url(),
        cache_ttl=settings.nlip_cache_ttl,
        monotonic=monotonic,
    )
    app = FastAPI(title="ATG chat")
    app.state.conversations = sessions
    app.state.nlip_client = nlip_client
    app.mount("/static", StaticFiles(directory=STATIC), name="static")

    @app.middleware("http")
    async def local_boundary(request: Request, call_next):
        host = request.headers.get("host", "")
        server = request.scope.get("server")
        port = server[1] if server else settings.private_port
        if host == public.netloc:
            expected_origin = public_origin
        elif host in {f"127.0.0.1:{port}", f"localhost:{port}", f"[::1]:{port}"}:
            expected_origin = f"http://{host}"
        else:
            return JSONResponse(
                {"detail": "Use the configured chat host."}, status_code=403
            )
        origin = request.headers.get("origin")
        if origin is not None and origin != expected_origin:
            return JSONResponse(
                {"detail": "Cross-origin chat requests are not allowed."},
                status_code=403,
            )
        request.state.public_https = expected_origin == public_origin
        if request.method not in {"GET", "HEAD", "OPTIONS"}:
            if (
                origin != expected_origin
                or request.headers.get("x-chat-request") != "1"
                or request.headers.get("sec-fetch-site") == "cross-site"
            ):
                return JSONResponse(
                    {"detail": "Cross-origin chat requests are not allowed."},
                    status_code=403,
                )
        response = await call_next(request)
        response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Content-Security-Policy"] = (
            "default-src 'self'; img-src 'none'; object-src 'none'; "
            "frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
        )
        return response

    def parse_transport(raw: str | None) -> Transport:
        if raw is None or raw == "":
            return "mcp"
        if raw in {"mcp", "nlip"}:
            return raw
        raise HTTPException(400, "Transport must be mcp or nlip.")

    def conversation(request: Request) -> Conversation:
        sid = request.headers.get("x-chat-session", request.cookies.get("atg_chat", ""))
        item = sessions.get(sid)
        if item is None:
            raise HTTPException(
                401, "Conversation expired. Reload the page to start a new chat."
            )
        return item

    def build_nlip_tools(entries: list[dict]) -> list[StructuredTool]:
        built: list[StructuredTool] = []
        for entry in entries:
            upstream = str(entry["upstream"])
            original_tool = str(entry["tool"])
            safe_name = f"{upstream}__{re.sub(r'[^a-zA-Z0-9_-]', '_', original_tool)}"
            description = str(entry.get("description") or f"Invoke {upstream}/{original_tool}")
            schema = entry.get("inputSchema")
            args_schema = (
                schema
                if isinstance(schema, dict)
                else {"type": "object", "properties": {}}
            )

            async def _invoke(
                _upstream: str = upstream,
                _tool: str = original_tool,
                _name: str = safe_name,
                **kwargs,
            ) -> ToolMessage:
                result, approvals = await nlip_client.invoke(
                    _upstream,
                    _tool,
                    kwargs,
                    operation_id=active_operation.get(),
                )
                if result.get("ok") is not True:
                    reasons = result.get("reasons") or ["Request denied by ATG."]
                    outcome = result.get("outcome") or "not_executed"
                    artifact = {
                        "isError": True,
                        "content": [{"type": "text", "text": " ".join(map(str, reasons))}],
                        "structuredContent": {"outcome": outcome, "reasons": reasons},
                    }
                    return ToolMessage(
                        content=json.dumps(artifact),
                        tool_call_id=active_call.get(),
                        name=_name,
                        status="error",
                        artifact=artifact,
                    )
                artifact: dict = {
                    "isError": bool(result.get("isUpstreamError")),
                    "content": result.get("content", []),
                }
                if "structuredContent" in result:
                    artifact["structuredContent"] = result["structuredContent"]
                if approvals:
                    artifact["approvals"] = approvals
                return ToolMessage(
                    content=json.dumps(artifact),
                    tool_call_id=active_call.get(),
                    name=_name,
                    status="error" if artifact["isError"] else "success",
                    artifact=artifact,
                )

            built.append(
                StructuredTool.from_function(
                    coroutine=_invoke,
                    name=safe_name,
                    description=description,
                    args_schema=args_schema,
                )
            )
        return built

    async def mcp_tools():
        try:
            async with asyncio.timeout(10):
                return await mcp_client.get_tools()
        except Exception as exc:
            raise HTTPException(
                503,
                "MCP unavailable. Start ATG on port 8787, or set MCP_URL and restart chat.",
            ) from exc

    async def nlip_catalog(*, refresh: bool = False) -> list[dict]:
        try:
            async with asyncio.timeout(10):
                return await nlip_client.list_tools(refresh=refresh)
        except Exception as exc:
            raise HTTPException(
                503,
                "NLIP unavailable. Start ATG on port 8787, or set NLIP_URL and restart chat.",
            ) from exc

    async def nlip_agent_status(*, refresh: bool = False) -> dict:
        assert settings.nlip_agent_url
        base = settings.nlip_agent_url.rstrip("/")
        if base.endswith("/nlip"):
            base = base[:-5]
        url = f"{base}/api/status" + ("?refresh=1" if refresh else "")
        try:
            async with asyncio.timeout(10):
                async with httpx.AsyncClient(timeout=10.0, follow_redirects=False) as http:
                    response = await http.get(url)
                    if response.status_code != 200:
                        raise RuntimeError("NLIP agent status unavailable")
                    return response.json()
        except Exception as exc:
            raise HTTPException(
                503,
                "NLIP agent server unavailable. Check that your NLIP server is running at NLIP_AGENT_URL.",
            ) from exc

    @app.get("/")
    async def index():
        return FileResponse(STATIC / "index.html")

    def allocate_session(transport: Transport = "mcp") -> str:
        if len(sessions) >= settings.max_sessions:
            inactive = next(
                (
                    key
                    for key, value in sessions.items()
                    if value.state != TurnState.RUNNING
                ),
                None,
            )
            if inactive is None:
                raise HTTPException(503, "All chat sessions are busy. Try again later.")
            del sessions[inactive]
        sid = secrets.token_urlsafe(32)
        sessions[sid] = Conversation(transport=transport)
        return sid

    def session_response(request: Request, sid: str):
        item = sessions[sid]
        model_ready = (
            chat_model is not None
            or bool(os.getenv("OPENAI_API_KEY"))
            or (item.transport == "nlip" and bool(settings.nlip_agent_url))
        )
        response = JSONResponse(
            {
                "session_id": sid,
                "events": item.events,
                "state": item.state,
                "transport": item.transport,
                "nlip_target": "agent" if settings.nlip_agent_url else "gateway",
                "model": settings.model,
                "mode": "Verification fixture"
                if chat_model is not None
                else "Live model",
                "model_ready": model_ready,
            }
        )
        response.set_cookie(
            "atg_chat",
            sid,
            httponly=True,
            samesite="strict",
            max_age=86400,
            secure=request.state.public_https,
        )
        return response

    @app.get("/api/conversation")
    async def get_conversation(request: Request, transport: str | None = None):
        sid = request.headers.get("x-chat-session", request.cookies.get("atg_chat", ""))
        if sid not in sessions:
            sid = allocate_session(parse_transport(transport))
        return session_response(request, sid)

    @app.post("/api/conversation")
    async def new_conversation(request: Request, transport: str | None = None):
        chosen = transport
        raw_body = await request.body()
        if raw_body:
            try:
                parsed = json.loads(raw_body)
            except Exception as exc:
                raise HTTPException(400, "Invalid JSON payload.") from exc
            if not isinstance(parsed, dict):
                raise HTTPException(400, "Expected JSON object.")
            if "transport" in parsed and chosen is None:
                chosen = parsed["transport"]
        return session_response(request, allocate_session(parse_transport(chosen)))

    @app.get("/api/connection")
    async def connection(transport: str | None = None, refresh: bool = False):
        selected = parse_transport(transport)
        if selected == "nlip":
            if settings.nlip_agent_url:
                status = await nlip_agent_status(refresh=refresh)
                return {
                    "tools": int(status.get("tools", 0)),
                    "status": "connected",
                    "transport": "nlip",
                    "target": "agent",
                }
            entries = await nlip_catalog(refresh=refresh)
            return {
                "tools": len(entries),
                "status": "connected",
                "transport": "nlip",
                "target": "gateway",
            }
        available = await mcp_tools()
        return {"tools": len(available), "status": "connected", "transport": "mcp"}

    @app.post("/api/reset")
    async def reset(request: Request):
        item = conversation(request)
        if item.state == TurnState.RUNNING:
            raise HTTPException(
                409, "A turn is running. Stop it before starting a new chat."
            )
        item.messages.clear()
        item.events.clear()
        item.nlip_peer_tokens.clear()
        item.turns = 0
        item.state = TurnState.IDLE
        return {"state": item.state}

    @app.post("/api/chat")
    async def chat(prompt: Prompt, request: Request):
        item = conversation(request)
        if item.state == TurnState.RUNNING:
            raise HTTPException(409, "This conversation already has a running turn.")
        if not prompt.text.strip():
            raise HTTPException(422, "Write a message first.")
        if item.turns >= settings.max_turns or len(item.messages) >= 160:
            raise HTTPException(409, "Conversation limit reached. Start a new chat.")
        uses_external_nlip_agent = item.transport == "nlip" and bool(
            settings.nlip_agent_url
        )
        if (
            not uses_external_nlip_agent
            and chat_model is None
            and not os.getenv("OPENAI_API_KEY")
        ):
            raise HTTPException(
                503,
                "Set OPENAI_API_KEY in the server environment, then restart chat. OPENAI_BASE_URL is optional.",
            )
        item.state = TurnState.RUNNING
        item.turns += 1
        item.events.append({"type": "user", "text": prompt.text})

        def record(event: Event):
            data = event.model_dump(mode="json")
            if isinstance(event, Assistant):
                data["html"] = render_markdown(event.text)
            item.events.append(data)
            return json.dumps(data) + "\n"

        async def stream_external_nlip_agent():
            turn_state = TurnState.RUNNING
            closing: list[dict] = []
            try:
                yield record(
                    Status(
                        state=TurnState.RUNNING,
                        message="Sending message to NLIP agent server",
                    )
                )
                async with asyncio.timeout(settings.turn_timeout):
                    envelope: dict = {
                        "format": "text",
                        "subformat": "English",
                        "content": prompt.text,
                    }
                    if item.nlip_peer_tokens:
                        envelope["submessages"] = list(item.nlip_peer_tokens)
                    async with httpx.AsyncClient(
                        timeout=settings.turn_timeout, follow_redirects=False
                    ) as http:
                        assert settings.nlip_agent_url
                        response = await http.post(
                            settings.nlip_agent_url, json=envelope
                        )
                        response.raise_for_status()
                        reply = response.json()
                submessages = (
                    reply.get("submessages")
                    if isinstance(reply.get("submessages"), list)
                    else []
                )
                item.nlip_peer_tokens = [
                    part
                    for part in submessages
                    if isinstance(part, dict)
                    and part.get("format") == "token"
                    and str(part.get("subformat", "")).lower().startswith("conversation")
                ]
                trace = next(
                    (
                        part.get("content")
                        for part in submessages
                        if isinstance(part, dict)
                        and part.get("format") == "structured"
                        and str(part.get("subformat", "")).lower() == "json"
                        and part.get("label") == "agent.trace"
                        and isinstance(part.get("content"), dict)
                    ),
                    {},
                )
                for call in trace.get("calls", []):
                    if not isinstance(call, dict):
                        continue
                    call_id = str(call.get("callId") or uuid.uuid4())
                    name = str(call.get("name") or call.get("tool") or "tool")
                    args = call.get("arguments")
                    yield record(
                        ToolStart(
                            call_id=call_id,
                            name=name,
                            arguments=args if isinstance(args, dict) else {},
                        )
                    )
                    outcome = "error" if call.get("outcome") == "error" else "success"
                    structured_content = call.get("structuredContent")
                    yield record(
                        ToolResult(
                            call_id=call_id,
                            name=name,
                            result=str(call.get("result", "")),
                            outcome=outcome,
                            execution=call.get("execution")
                            if isinstance(call.get("execution"), str)
                            else None,
                            structured_content=structured_content
                            if isinstance(structured_content, dict)
                            else None,
                        )
                    )
                reply_text = str(reply.get("content", ""))
                if reply_text:
                    yield record(Assistant(text=reply_text))
                raw_state = trace.get("state", "complete")
                if raw_state in {s.value for s in TurnState}:
                    turn_state = TurnState(raw_state)
                else:
                    turn_state = TurnState.COMPLETE
                status_msg = trace.get("statusMessage") or (
                    "Response complete."
                    if turn_state == TurnState.COMPLETE
                    else f"Turn ended ({turn_state})."
                )
                yield record(Status(state=turn_state, message=str(status_msg)))
            except TimeoutError:
                turn_state = TurnState.ERROR
                yield record(
                    Error(
                        message="Turn timed out waiting for the NLIP agent server. Tool side effects may already have occurred."
                    )
                )
            except Exception:
                turn_state = TurnState.ERROR
                yield record(
                    Error(
                        message="NLIP agent server request failed. Check NLIP_AGENT_URL and server logs. Tool side effects may already have occurred."
                    )
                )
            finally:
                if turn_state == TurnState.RUNNING:
                    turn_state = TurnState.CANCELED
                item.state = turn_state
                closing.append(Done(state=turn_state).model_dump())
                item.events.extend(closing)
            for event in closing:
                yield json.dumps(event) + "\n"

        if uses_external_nlip_agent:
            return StreamingResponse(
                stream_external_nlip_agent(), media_type="application/x-ndjson"
            )

        async def stream():
            pending: dict[str, str] = {}
            started: set[str] = set()
            turn_state = TurnState.RUNNING
            closing: list[dict] = []
            history = [*item.messages, HumanMessage(content=prompt.text)]
            protocol_label = "NLIP" if item.transport == "nlip" else "MCP"
            operation_id: str | None = None
            op_token = None
            try:
                yield record(
                    Status(
                        state=TurnState.RUNNING,
                        message=f"Connecting to {protocol_label}",
                    )
                )
                async with asyncio.timeout(settings.turn_timeout):
                    try:
                        if item.transport == "nlip":
                            entries = await nlip_catalog()
                            available = build_nlip_tools(entries)
                            if any(
                                isinstance(entry.get("policy"), dict)
                                and entry["policy"].get("requiresOperation")
                                for entry in entries
                            ):
                                operation_id = await nlip_client.begin_operation(
                                    prompt.text
                                )
                                op_token = active_operation.set(operation_id)
                        else:
                            available = await mcp_tools()
                    except HTTPException:
                        available = []
                        yield record(
                            Status(
                                state=TurnState.RUNNING,
                                message=f"{protocol_label} unavailable; continuing without tools.",
                            )
                        )
                    model = chat_model or ChatOpenAI(
                        model=settings.model,
                        base_url=os.getenv("OPENAI_BASE_URL"),
                        temperature=0,
                        max_retries=1,
                        timeout=60,
                        use_responses_api=False,
                    )
                    catalog = {tool.name: tool for tool in available}
                    bound = model.bind_tools(available) if available else model
                    prefix = (
                        [SystemMessage(content=settings.system_prompt)]
                        if settings.system_prompt.strip()
                        else []
                    )
                    yield record(
                        Status(
                            state=TurnState.RUNNING,
                            message=f"Thinking with {len(available)} {protocol_label} tools",
                        )
                    )
                    for _ in range(8):
                        if len(history) >= 160:
                            turn_state = TurnState.LIMIT_REACHED
                            yield record(
                                Status(
                                    state=turn_state,
                                    message="Conversation message limit reached.",
                                )
                            )
                            break
                        message = await bound.ainvoke([*prefix, *history])
                        response_text = message.text
                        calls = message.tool_calls
                        ids = [call["id"] for call in calls]
                        malformed = [*message.invalid_tool_calls]
                        malformed.extend(
                            call
                            for call in calls
                            if not call["id"] or ids.count(call["id"]) > 1
                        )
                        batch_rejection = None
                        if malformed:
                            batch_rejection = "Not executed. This batch contains malformed tool calls."
                            # Provider serialization can restore calls from the raw copy.
                            calls = [call for call in calls if call not in malformed]
                            message = message.model_copy(
                                update={
                                    "content": message.text
                                    + "\nTool call parser error. Batch not executed. Rejected call data: "
                                    + json.dumps(malformed),
                                    "tool_calls": calls,
                                    "invalid_tool_calls": [],
                                    "additional_kwargs": {
                                        key: value
                                        for key, value in message.additional_kwargs.items()
                                        if key not in {"tool_calls", "function_call"}
                                    },
                                }
                            )
                        history.append(message)
                        pending.update((call["id"], call["name"]) for call in calls)
                        if response_text:
                            yield record(Assistant(text=response_text))
                        if not calls and not batch_rejection:
                            turn_state = TurnState.COMPLETE
                            yield record(
                                Status(state=turn_state, message="Response complete.")
                            )
                            break
                        barrier = None
                        for call in calls:
                            call_id, name = call["id"], call["name"]
                            yield record(
                                ToolStart(
                                    call_id=call_id,
                                    name=name,
                                    arguments=call["args"],
                                )
                            )
                            not_executed = batch_rejection or (
                                "Not executed. A previous tool result stopped this batch."
                                if barrier
                                else None
                            )
                            if not_executed:
                                result = ToolMessage(
                                    content=not_executed,
                                    tool_call_id=call_id,
                                    name=name,
                                    status="error",
                                    artifact={
                                        "structuredContent": {"outcome": "not_executed"}
                                    },
                                )
                            elif name not in catalog:
                                if item.transport == "nlip":
                                    nlip_client.invalidate()
                                result = ToolMessage(
                                    content="Not executed. Unknown tool name.",
                                    tool_call_id=call_id,
                                    name=name,
                                    status="error",
                                    artifact={
                                        "structuredContent": {"outcome": "not_executed"}
                                    },
                                )
                            else:
                                started.add(call_id)
                                token = active_call.set(call_id)
                                try:
                                    result = await catalog[name].ainvoke(call)
                                finally:
                                    active_call.reset(token)
                                if not isinstance(result, ToolMessage):
                                    result = ToolMessage(
                                        content=str(result),
                                        tool_call_id=call_id,
                                        name=name,
                                    )
                                barrier = safety_stop(result)
                                if barrier:
                                    turn_state = barrier[0]
                            history.append(result)
                            pending.pop(call_id)
                            raw = (
                                result.artifact
                                if isinstance(result.artifact, dict)
                                else {}
                            )
                            structured = raw.get("structuredContent")
                            yield record(
                                ToolResult(
                                    call_id=call_id,
                                    name=name,
                                    result=str(result.content),
                                    outcome="error"
                                    if result.status == "error"
                                    else "success",
                                    execution=structured.get("outcome")
                                    if isinstance(structured, dict)
                                    else None,
                                    structured_content=structured,
                                )
                            )
                        if barrier:
                            turn_state, reason = barrier
                            yield record(Status(state=turn_state, message=reason))
                            break
                    else:
                        turn_state = TurnState.LIMIT_REACHED
                        yield record(
                            Status(
                                state=turn_state,
                                message="Eight model calls used without a text-only reply.",
                            )
                        )
            except HTTPException as exc:
                turn_state = TurnState.ERROR
                yield record(Error(message=exc.detail))
            except TimeoutError:
                turn_state = TurnState.ERROR
                yield record(
                    Error(
                        message=f"Turn timed out. Check the model endpoint and {protocol_label} service. Tool side effects may already have occurred."
                    )
                )
            except Exception:
                turn_state = TurnState.ERROR
                yield record(
                    Error(
                        message=f"Model or tool request failed. Check OPENAI_API_KEY, OPENAI_BASE_URL, AGENT_MODEL, and the {protocol_label} service. Tool side effects may already have occurred."
                    )
                )
            finally:
                if op_token is not None:
                    active_operation.reset(op_token)
                if operation_id is not None:
                    await nlip_client.close_operation(operation_id)
                if turn_state == TurnState.RUNNING:
                    turn_state = TurnState.CANCELED
                for call_id, name in pending.items():
                    history.append(
                        ToolMessage(
                            content=(
                                "Turn interrupted. Tool execution is unknown; it may have executed."
                                if call_id in started
                                else "Not executed. Turn interrupted before dispatch."
                            ),
                            tool_call_id=call_id,
                            name=name,
                            status="error",
                        )
                    )
                    closing.append(
                        ToolResult(
                            call_id=call_id,
                            name=name,
                            result="Turn interrupted. The tool may have executed."
                            if call_id in started
                            else "Not executed. Turn interrupted before dispatch.",
                            outcome="canceled"
                            if turn_state == TurnState.CANCELED
                            else "error",
                            execution="execution_unknown"
                            if call_id in started
                            else "not_executed",
                        ).model_dump()
                    )
                item.messages = history
                item.state = turn_state
                closing.append(Done(state=turn_state).model_dump())
                item.events.extend(closing)
            for event in closing:
                yield json.dumps(event) + "\n"

        return StreamingResponse(stream(), media_type="application/x-ndjson")

    return app


def main():
    parser = argparse.ArgumentParser(description="Local ATG MCP/NLIP chat")
    parser.add_argument("--port", type=int, default=8030)
    args = parser.parse_args()
    import uvicorn

    uvicorn.run(create_app(), host="127.0.0.1", port=args.port)


if __name__ == "__main__":
    main()
