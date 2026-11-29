"""Tests for MCP/NLIP transport switching and NLIP 5-minute TTL tool caching."""

from fastapi import FastAPI, Request

from chat import Settings, create_app
from tests.fixtures import FixtureModel
from tests.test_chat import client, events, serve


def make_mock_atg_nlip(*, fail_calls: list[bool]):
    nlip_app = FastAPI()
    counts = {"list": 0, "begin": 0, "close": 0, "invoke": 0}

    @nlip_app.post("/nlip")
    async def handle_nlip(request: Request):
        msg = await request.json()
        body = msg["content"]
        kind = body["kind"]
        req_id = body["requestId"]
        if kind == "tools.list":
            counts["list"] += 1
            return {
                "format": "structured",
                "subformat": "json",
                "content": {
                    "version": 1,
                    "requestId": req_id,
                    "kind": "tools.catalog",
                    "ok": True,
                    "tools": [
                        {
                            "upstream": "math",
                            "tool": "add",
                            "gatewayName": "math__add__abc",
                            "description": "Add two numbers.",
                            "inputSchema": {
                                "type": "object",
                                "properties": {
                                    "a": {"type": "number"},
                                    "b": {"type": "number"},
                                    "fail": {"type": "boolean"},
                                },
                                "required": ["a", "b"],
                            },
                            "policy": {
                                "requiresOperation": True,
                                "negotiableExtensions": [],
                            },
                        }
                    ],
                    "quarantined": 0,
                    "reports": [],
                },
            }
        if kind == "operation.begin":
            counts["begin"] += 1
            return {
                "format": "structured",
                "subformat": "json",
                "content": {
                    "version": 1,
                    "requestId": req_id,
                    "kind": "operation.state",
                    "ok": True,
                    "operationId": "a" * 64,
                    "operation": {
                        "id": "b" * 32,
                        "goal": body["goal"],
                        "provenance": "model_declared",
                        "state": "active",
                        "createdAt": "2026-11-26T00:00:00Z",
                        "expiresAt": "2026-11-26T00:15:00Z",
                    },
                },
            }
        if kind == "operation.close":
            counts["close"] += 1
            return {
                "format": "structured",
                "subformat": "json",
                "content": {
                    "version": 1,
                    "requestId": req_id,
                    "kind": "operation.state",
                    "ok": True,
                    "operation": {
                        "id": "b" * 32,
                        "goal": "done",
                        "provenance": "model_declared",
                        "state": "closed",
                        "createdAt": "2026-11-26T00:00:00Z",
                        "expiresAt": "2026-11-26T00:15:00Z",
                    },
                },
            }
        if kind == "tools.invoke":
            counts["invoke"] += 1
            args = body["arguments"]
            if fail_calls[0] or args.get("fail"):
                return {
                    "format": "structured",
                    "subformat": "json",
                    "content": {
                        "version": 1,
                        "requestId": req_id,
                        "kind": "tools.result",
                        "ok": False,
                        "outcome": "executed_result_withheld",
                        "upstream": "math",
                        "tool": "add",
                        "reasons": ["fixture NLIP denial"],
                    },
                }
            total = args["a"] + args["b"]
            return {
                "format": "structured",
                "subformat": "json",
                "content": {
                    "version": 1,
                    "requestId": req_id,
                    "kind": "tools.result",
                    "ok": True,
                    "outcome": "executed",
                    "upstream": "math",
                    "tool": "add",
                    "isUpstreamError": False,
                    "content": [{"type": "text", "text": str(total)}],
                    "structuredContent": {"sum": total},
                },
                "submessages": [
                    {
                        "format": "structured",
                        "subformat": "json",
                        "label": "atg.approvals",
                        "content": {
                            "approvals": [
                                {
                                    "extension": "policy",
                                    "hook": "tool.beforeCall",
                                    "requestId": "r1",
                                    "subjectHash": "h1",
                                    "data": {"ok": True},
                                }
                            ]
                        },
                    }
                ],
            }
        raise AssertionError(f"Unexpected NLIP kind: {kind}")

    return nlip_app, counts


async def test_nlip_transport_caches_list_tools_and_refreshes_on_ttl_or_failure():
    fail_flag = [False]
    nlip_app, counts = make_mock_atg_nlip(fail_calls=fail_flag)
    clock = [1000.0]

    with serve(nlip_app) as base_url:
        app = create_app(
            settings=Settings(nlip_url=f"{base_url}/nlip", nlip_cache_ttl=300.0),
            chat_model=FixtureModel(),
            monotonic=lambda: clock[0],
        )
        async with client(app) as c:
            session = (await c.post("/api/conversation", json={"transport": "nlip"})).json()
            assert session["transport"] == "nlip"
            # Concurrent connection + chat cold-start coalesce into one single tools.list fetch.
            import asyncio

            conn_resp, first_resp = await asyncio.gather(
                c.get("/api/connection?transport=nlip"),
                c.post("/api/chat", json={"text": "add"}),
            )
            conn = conn_resp.json()
            assert conn == {
                "tools": 1,
                "status": "connected",
                "transport": "nlip",
                "target": "gateway",
            }
            first = events(first_resp)
            assert counts["list"] == 1
            assert counts["begin"] == 1
            assert counts["close"] == 1
            assert counts["invoke"] == 1
            tool_result = next(e for e in first if e["type"] == "tool_result")
            assert tool_result["outcome"] == "success"
            assert tool_result["structured_content"]["sum"] == 5
            assert first[-1]["state"] == "complete"

            # Still cached at 4m59s.
            clock[0] += 299.0
            assert (await c.get("/api/connection?transport=nlip")).json()["tools"] == 1
            assert counts["list"] == 1

            # Explicit refresh=1 bypasses cache.
            assert (await c.get("/api/connection?transport=nlip&refresh=1")).json()["tools"] == 1
            assert counts["list"] == 2

            # After 5 minutes TTL expires and fetches fresh.
            clock[0] += 301.0
            assert (await c.get("/api/connection?transport=nlip")).json()["tools"] == 1
            assert counts["list"] == 3

            # Failed tool invocation stops as blocked and invalidates the catalog cache immediately.
            blocked = events(await c.post("/api/chat", json={"text": "fail"}))
            assert blocked[-1]["state"] == "blocked"
            assert counts["list"] == 3
            assert (await c.get("/api/connection?transport=nlip")).json()["tools"] == 1
            assert counts["list"] == 4


async def test_nlip_agent_server_proxy_mode():
    agent_app = FastAPI()

    @agent_app.get("/api/status")
    async def status():
        return {"status": "connected", "tools": 2, "model": "demo-nlip-agent", "modelReady": True}

    @agent_app.post("/nlip")
    async def handle(request: Request):
        msg = await request.json()
        return {
            "format": "text",
            "subformat": "English",
            "content": f"NLIP agent answered: {msg['content']}",
            "submessages": [
                {
                    "format": "token",
                    "subformat": "conversation_nlip-agent",
                    "content": "conv-1",
                },
                {
                    "format": "structured",
                    "subformat": "json",
                    "label": "agent.trace",
                    "content": {
                        "state": "complete",
                        "model": "demo-nlip-agent",
                        "toolsAvailable": 2,
                        "calls": [
                            {
                                "callId": "c1",
                                "name": "math__add",
                                "upstream": "math",
                                "tool": "add",
                                "arguments": {"a": 2, "b": 3},
                                "outcome": "success",
                                "execution": "executed",
                                "result": "5",
                                "structuredContent": {"sum": 5},
                            }
                        ],
                    },
                },
            ],
        }

    with serve(agent_app) as agent_url:
        app = create_app(
            settings=Settings(nlip_agent_url=f"{agent_url}/nlip"),
        )
        async with client(app) as c:
            session = (await c.post("/api/conversation", json={"transport": "nlip"})).json()
            assert session["transport"] == "nlip"
            assert session["nlip_target"] == "agent"
            assert session["model_ready"] is True
            conn = (await c.get("/api/connection?transport=nlip")).json()
            assert conn == {
                "tools": 2,
                "status": "connected",
                "transport": "nlip",
                "target": "agent",
            }
            reply = events(await c.post("/api/chat", json={"text": "hello nlip"}))
            assert any(
                e["type"] == "tool_result" and e["structured_content"] == {"sum": 5}
                for e in reply
            )
            assert any(
                e["type"] == "assistant" and "NLIP agent answered: hello nlip" in e["text"]
                for e in reply
            )
            assert reply[-1]["state"] == "complete"
