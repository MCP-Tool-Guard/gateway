import asyncio
import json
import socket
import threading
import time
from contextlib import contextmanager

import httpx
import uvicorn
from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

from chat import Settings, create_app
from tests.fixtures import FixtureModel

HEADERS = {"X-Chat-Request": "1", "Origin": "http://127.0.0.1:8030"}


@contextmanager
def serve(app):
    sock = socket.socket()
    sock.bind(("127.0.0.1", 0))
    port = sock.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, log_level="error"))
    thread = threading.Thread(
        target=server.run, kwargs={"sockets": [sock]}, daemon=True
    )
    thread.start()
    deadline = time.monotonic() + 10
    while not server.started:
        if not thread.is_alive() or time.monotonic() > deadline:
            raise RuntimeError("Test server failed to start")
        time.sleep(0.01)
    try:
        yield f"http://127.0.0.1:{port}"
    finally:
        server.should_exit = True
        thread.join(timeout=10)
        sock.close()


def client(app):
    return httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app),
        base_url="http://127.0.0.1:8030",
        headers=HEADERS,
    )


def events(response):
    assert response.status_code == 200, response.text
    return [json.loads(line) for line in response.text.splitlines()]


async def test_two_turns_and_tool_result(mcp_url):
    app = create_app(settings=Settings(mcp_url=mcp_url), chat_model=FixtureModel())
    async with client(app) as c:
        await c.get("/api/conversation")
        assert (await c.get("/api/connection")).json()["tools"] == 1
        first = events(await c.post("/api/chat", json={"text": "add"}))
        result = next(e for e in first if e["type"] == "tool_result")
        assert result["outcome"] == "success"
        assert result["structured_content"]["sum"] == 5
        assert (
            result["structured_content"]["intension"]
            == "Add two numbers for the chat smoke test."
        )
        second = events(await c.post("/api/chat", json={"text": "remember"}))
        assert "2 user turns" in next(
            e["text"] for e in second if e["type"] == "assistant"
        )
        assert first[-1]["state"] == "complete"
        restored = (await c.get("/api/conversation")).json()
        assert restored["model_ready"] is True
        assert sum(e["type"] == "user" for e in restored["events"]) == 2
        assert (await c.post("/api/reset")).status_code == 200
        assert (await c.get("/api/conversation")).json()["events"] == []


async def test_error_result_preserves_execution(mcp_url):
    async with client(
        create_app(settings=Settings(mcp_url=mcp_url), chat_model=FixtureModel())
    ) as c:
        await c.get("/api/conversation")
        records = events(await c.post("/api/chat", json={"text": "fail"}))
        result = next(e for e in records if e["type"] == "tool_result")
        assert result["outcome"] == "error"
        assert result["execution"] == "executed_result_withheld"
        assert result["structured_content"]["reasons"] == ["fixture denial"]
        assert records[-1]["state"] == "blocked"
        assert sum(e["type"] == "tool_start" for e in records) == 1


async def test_key_and_mcp_setup(monkeypatch, mcp_url):
    monkeypatch.delenv("OPENAI_API_KEY", raising=False)
    async with client(create_app(settings=Settings(mcp_url=mcp_url))) as c:
        status = (await c.get("/api/conversation")).json()
        assert status["model_ready"] is False
        assert "OPENAI_API_KEY" not in status
        assert (await c.get("/api/connection")).status_code == 200
        result = await c.post("/api/chat", json={"text": "add"})
        assert result.status_code == 503 and "OPENAI_API_KEY" in result.text
    async with client(
        create_app(
            settings=Settings(mcp_url="http://127.0.0.1:1/mcp"),
            chat_model=FixtureModel(),
        )
    ) as c:
        await c.get("/api/conversation")
        assert (await c.get("/api/connection")).status_code == 503
        records = events(await c.post("/api/chat", json={"text": "hello"}))
        assert any(
            e["type"] == "status"
            and "MCP unavailable; continuing without tools" in e["message"]
            for e in records
        )
        assert records[-1]["state"] == "complete"
        assert not any(e["type"].startswith("tool_") for e in records)
        assert [e["text"] for e in records if e["type"] == "assistant"] == [
            "Hello! How can I help?"
        ]


async def test_isolation_bounds_and_origin():
    app = create_app(settings=Settings(max_sessions=2), chat_model=FixtureModel())
    async with client(app) as a, client(app) as b, client(app) as c:
        await a.get("/api/conversation")
        await b.get("/api/conversation")
        assert a.cookies["atg_chat"] != b.cookies["atg_chat"]
        blocked = await a.post("/api/reset", headers={"Origin": "http://evil.example"})
        assert blocked.status_code == 403
        assert (
            await a.post("/api/reset", headers={"X-Chat-Request": ""})
        ).status_code == 403
        assert (
            await a.get("/api/connection", headers={"Host": "evil.example"})
        ).status_code == 403
        await c.get("/api/conversation")
        assert len(app.state.conversations) == 2
        assert (await a.post("/api/reset")).status_code == 401


async def test_busy_and_disconnect(mcp_url):
    app = create_app(
        settings=Settings(mcp_url=mcp_url), chat_model=FixtureModel(delay=5)
    )
    with serve(app) as url:
        async with httpx.AsyncClient(base_url=url, headers={**HEADERS, "Origin": url}) as c:
            await c.get("/api/conversation")
            async with c.stream("POST", "/api/chat", json={"text": "add"}) as response:
                lines = response.aiter_lines()
                async for line in lines:
                    if "Thinking" in line:
                        break
                assert (
                    await c.post("/api/chat", json={"text": "remember"})
                ).status_code == 409
                assert (await c.post("/api/reset")).status_code == 409
            for _ in range(100):
                state = (await c.get("/api/conversation")).json()["state"]
                if state != "running":
                    break
                await asyncio.sleep(0.02)
            assert state == "canceled"
            history = next(iter(app.state.conversations.values())).messages
            assert len(history) == 1
            assert isinstance(history[0], HumanMessage)
            assert history[0].content == "add"
            assert (await c.post("/api/reset")).status_code == 200


async def test_model_call_bound(mcp_url):
    from langchain_core.outputs import ChatGeneration, ChatResult

    class LoopModel(FixtureModel):
        def _generate(self, messages, stop=None, run_manager=None, **kwargs):
            count = sum(isinstance(m, ToolMessage) for m in messages)
            reply = AIMessage(
                content="",
                tool_calls=[
                    {
                        "id": f"loop-{count}",
                        "name": "add",
                        "args": {
                            "a": 2,
                            "b": 3,
                            "intension": "Test the model-call bound.",
                        },
                    }
                ],
            )
            return ChatResult(generations=[ChatGeneration(message=reply)])

    app = create_app(settings=Settings(mcp_url=mcp_url), chat_model=LoopModel())
    async with client(app) as c:
        await c.get("/api/conversation")
        records = events(await c.post("/api/chat", json={"text": "add forever"}))
        assert sum(e["type"] == "tool_start" for e in records) == 8
        assert records[-1]["state"] == "limit_reached"


async def test_completed_tool_survives_model_timeout_and_followup(mcp_url):
    class TimeoutAfterToolModel(FixtureModel):
        async def _agenerate(self, messages, stop=None, run_manager=None, **kwargs):
            if isinstance(messages[-1], ToolMessage):
                raise TimeoutError("fixture model timeout after tool success")
            humans = [m for m in messages if isinstance(m, HumanMessage)]
            if len(humans) == 2:
                assert humans[0].content == "add"
                results = [m for m in messages if isinstance(m, ToolMessage)]
                assert len(results) == 1
                assert results[0].status == "success"
                assert results[0].artifact["structuredContent"]["sum"] == 5
            return await super()._agenerate(messages, stop, run_manager, **kwargs)

    app = create_app(
        settings=Settings(mcp_url=mcp_url), chat_model=TimeoutAfterToolModel()
    )
    async with client(app) as c:
        await c.get("/api/conversation")
        first = events(await c.post("/api/chat", json={"text": "add"}))
        assert first[-1]["state"] == "error"
        assert any("timed out" in e.get("message", "") for e in first)
        assert [e["outcome"] for e in first if e["type"] == "tool_result"] == [
            "success"
        ]
        history = next(iter(app.state.conversations.values())).messages
        assert len(history) == 3
        assert isinstance(history[1], AIMessage)
        assert history[1].tool_calls[0]["id"] == history[2].tool_call_id
        assert history[2].status == "success"
        second = events(await c.post("/api/chat", json={"text": "remember"}))
        assert second[-1]["state"] == "complete"
        assert not any(e["type"] == "tool_start" for e in second)
        assert any(
            "2 user turns. First message: add" in e.get("text", "") for e in second
        )


async def test_interruption_closes_all_tool_calls(monkeypatch, mcp_url):
    from langchain_core.outputs import ChatGeneration, ChatResult

    class InterruptedModel(FixtureModel):
        def _generate(self, messages, stop=None, run_manager=None, **kwargs):
            return ChatResult(
                generations=[
                    ChatGeneration(
                        message=AIMessage(
                            content="Starting tools",
                            tool_calls=[
                                {"id": call_id, "name": "add", "args": {}}
                                for call_id in ("first", "second")
                            ],
                        )
                    )
                ]
            )

    class InterruptedTool:
        name = "add"

        async def ainvoke(self, call):
            raise TimeoutError("fixture interruption during first tool")

    async def get_tools(self):
        return [InterruptedTool()]

    monkeypatch.setattr("chat.MultiServerMCPClient.get_tools", get_tools)
    app = create_app(settings=Settings(mcp_url=mcp_url), chat_model=InterruptedModel())
    async with client(app) as c:
        await c.get("/api/conversation")
        records = events(await c.post("/api/chat", json={"text": "add"}))
        assert records[-1]["state"] == "error"
        history = next(iter(app.state.conversations.values())).messages
        results = [m for m in history if isinstance(m, ToolMessage)]
        assert [m.tool_call_id for m in results] == ["first", "second"]
        assert all(m.status == "error" for m in results)
        assert "execution is unknown" in results[0].content
        assert "Do not" not in results[0].content
        assert "Not executed" in results[1].content
        assert isinstance(history[-1], ToolMessage)
        assert "Not executed" in history[-1].content


async def test_timeout(mcp_url):
    app = create_app(
        settings=Settings(mcp_url=mcp_url, turn_timeout=0.2),
        chat_model=FixtureModel(delay=2),
    )
    async with client(app) as c:
        await c.get("/api/conversation")
        records = events(await c.post("/api/chat", json={"text": "add"}))
        assert records[-1]["state"] == "error"
        assert any("timed out" in e.get("message", "") for e in records)
