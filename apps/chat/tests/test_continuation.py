import asyncio

import pytest
from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_openai.chat_models.base import _convert_message_to_dict
from mcp.server.fastmcp import FastMCP
from mcp.types import CallToolResult, TextContent
from pydantic import Field

from chat import Settings, create_app
from tests.fixtures import FixtureModel
from tests.test_chat import HEADERS, client, events, serve


def call(name, identifier, **args):
    return {"id": identifier, "name": name, "args": args}


def tools(*calls):
    return AIMessage(content="", tool_calls=list(calls))


def add(identifier="add"):
    return call("add", identifier, a=2, b=3, intension="Authorized fixture work.")


class ScriptModel(FixtureModel):
    replies: list[AIMessage] = Field(default_factory=list)
    expected_prompt: str = ""

    def _generate(self, messages, stop=None, run_manager=None, **kwargs):
        valid_history(messages)
        systems = [m.content for m in messages if isinstance(m, SystemMessage)]
        assert systems == ([self.expected_prompt] if self.expected_prompt else [])
        assert not any(m.additional_kwargs.get("host_control") for m in messages)
        last_user = max(
            i for i, m in enumerate(messages) if isinstance(m, HumanMessage)
        )
        index = sum(isinstance(m, AIMessage) for m in messages[last_user:])
        assert index < len(self.replies), "Unexpected extra model call"
        return ChatResult(generations=[ChatGeneration(message=self.replies[index])])


def valid_history(history):
    pending = set()
    for message in history:
        serialized = _convert_message_to_dict(message)
        if isinstance(message, AIMessage):
            assert not pending
            assert not message.invalid_tool_calls
            calls = serialized.get("tool_calls", [])
            ids = [c["id"] for c in calls]
            assert all(ids)
            assert len(ids) == len(set(ids))
            pending.update(ids)
        elif isinstance(message, ToolMessage):
            assert serialized["tool_call_id"] in pending
            pending.remove(serialized["tool_call_id"])
        else:
            assert not pending
    assert not pending


async def run(mcp_url, replies, **settings):
    app = create_app(
        settings=Settings(mcp_url=mcp_url, **settings),
        chat_model=ScriptModel(
            replies=replies, expected_prompt=settings.get("system_prompt", "")
        ),
    )
    async with client(app) as c:
        await c.get("/api/conversation")
        records = events(await c.post("/api/chat", json={"text": "Do the task"}))
        restored = (await c.get("/api/conversation")).json()
    history = next(iter(app.state.conversations.values())).messages
    valid_history(history)
    assert restored["state"] == records[-1]["state"]
    assert sum(e["type"] == "user" for e in restored["events"]) == 1
    assert sum(isinstance(m, HumanMessage) for m in history) == 1
    return records, history


async def test_plain_chat_is_one_call_with_no_system_or_hidden_completion(mcp_url):
    records, history = await run(mcp_url, [AIMessage(content="Hello!")])
    assert records[-1]["state"] == "complete"
    assert [e["text"] for e in records if e["type"] == "assistant"] == ["Hello!"]
    assert not any(e["type"].startswith("tool_") for e in records)
    assert len(history) == 2
    assert history[-1].content == "Hello!"


async def test_custom_system_prompt_is_opt_in_and_not_stored(mcp_url, monkeypatch):
    monkeypatch.setenv("CHAT_SYSTEM_PROMPT", "Answer briefly.")
    assert Settings.from_env().system_prompt == "Answer briefly."
    records, history = await run(
        mcp_url,
        [AIMessage(content="Hello!")],
        system_prompt=Settings.from_env().system_prompt,
    )
    assert records[-1]["state"] == "complete"
    assert not any(isinstance(m, SystemMessage) for m in history)
    monkeypatch.delenv("CHAT_SYSTEM_PROMPT")
    assert Settings.from_env().system_prompt == ""


async def test_empty_catalog_calls_model_without_binding():
    mcp = FastMCP("empty", stateless_http=True)
    with serve(mcp.streamable_http_app()) as url:
        records, _ = await run(url + "/mcp", [AIMessage(content="Hello!")])
    assert records[-1]["state"] == "complete"
    assert not any(e["type"].startswith("tool_") for e in records)


async def test_unavailable_mcp_does_not_inject_instructions():
    records, history = await run(
        "http://127.0.0.1:1/mcp", [AIMessage(content="Hello!")]
    )
    assert records[-1]["state"] == "complete"
    assert any("MCP unavailable" in e.get("message", "") for e in records)
    assert [m.content for m in history] == ["Do the task", "Hello!"]


async def test_whitespace_prompt_does_not_prepend_empty_system(mcp_url):
    app = create_app(
        settings=Settings(mcp_url=mcp_url, system_prompt="  \n"),
        chat_model=ScriptModel(replies=[AIMessage(content="Hello!")]),
    )
    async with client(app) as c:
        await c.get("/api/conversation")
        records = events(await c.post("/api/chat", json={"text": "hello"}))
    assert records[-1]["state"] == "complete"


async def test_two_sequential_tools_then_text_without_human(mcp_url):
    records, history = await run(
        mcp_url, [tools(add("one")), tools(add("two")), AIMessage(content="Finished.")]
    )
    assert records[-1]["state"] == "complete"
    assert sum(isinstance(m, AIMessage) for m in history) == 3
    assert [
        e["structured_content"]["sum"] for e in records if e["type"] == "tool_result"
    ] == [5, 5]
    results = [m for m in history if isinstance(m, ToolMessage)]
    assert all(m.artifact["structuredContent"]["sum"] == 5 for m in results)


async def test_global_deadline_spans_tool_steps(mcp_url):
    assert Settings().turn_timeout == 180
    app = create_app(
        settings=Settings(mcp_url=mcp_url, turn_timeout=0.7),
        chat_model=ScriptModel(
            delay=0.3,
            replies=[tools(add("one")), tools(add("two")), AIMessage(content="Done")],
        ),
    )
    async with client(app) as c:
        await c.get("/api/conversation")
        records = events(await c.post("/api/chat", json={"text": "Do work"}))
    assert records[-1]["state"] == "error"
    assert any("timed out" in e.get("message", "") for e in records)
    assert any(
        e["type"] == "tool_result" and e["outcome"] == "success" for e in records
    )
    valid_history(next(iter(app.state.conversations.values())).messages)


async def test_eighth_call_can_complete(mcp_url):
    records, history = await run(
        mcp_url,
        [tools(add(f"step-{i}")) for i in range(7)] + [AIMessage(content="Done")],
    )
    assert records[-1]["state"] == "complete"
    assert sum(isinstance(m, AIMessage) for m in history) == 8
    assert sum(e["type"] == "tool_start" for e in records) == 7


async def test_unknown_tool_error_is_repairable(mcp_url):
    records, _ = await run(
        mcp_url,
        [tools(call("unknown", "bad")), tools(add("good")), AIMessage(content="Done")],
    )
    assert records[-1]["state"] == "complete"
    assert [e["outcome"] for e in records if e["type"] == "tool_result"] == [
        "error",
        "success",
    ]


async def test_combined_operational_calls(mcp_url):
    records, _ = await run(
        mcp_url, [tools(add("first"), add("second")), AIMessage(content="Done")]
    )
    assert [
        e["structured_content"]["sum"] for e in records if e["type"] == "tool_result"
    ] == [5, 5]
    assert records[-1]["state"] == "complete"


def malformed_batch(*calls, identifier="malformed"):
    return AIMessage(
        content="",
        tool_calls=list(calls),
        invalid_tool_calls=[
            {"id": identifier, "name": "add", "args": '{"a":', "error": "Invalid JSON"}
        ],
        additional_kwargs={
            "tool_calls": [
                {
                    "id": identifier,
                    "type": "function",
                    "function": {"name": "add", "arguments": '{"a":'},
                }
            ]
        },
    )


@pytest.mark.parametrize("identifier", ["malformed", None])
async def test_malformed_only_has_factual_context_and_valid_followup(
    mcp_url, identifier
):
    original = malformed_batch(identifier=identifier)
    app = create_app(
        settings=Settings(mcp_url=mcp_url),
        chat_model=ScriptModel(
            replies=[original, AIMessage(content="Please clarify.")]
        ),
    )
    async with client(app) as c:
        await c.get("/api/conversation")
        for text in ["Do the task", "Follow up"]:
            records = events(await c.post("/api/chat", json={"text": text}))
            assert records[-1]["state"] == "complete"
            assert not any(e["type"].startswith("tool_") for e in records)
            valid_history(next(iter(app.state.conversations.values())).messages)
    history = next(iter(app.state.conversations.values())).messages
    assert sum(isinstance(m, HumanMessage) for m in history) == 2
    errors = [m for m in history if "parser error" in str(m.content)]
    assert len(errors) == 2
    assert all(
        "Repair" not in m.content and "Host control" not in m.content for m in errors
    )
    assert original.invalid_tool_calls


async def test_malformed_batch_has_no_side_effects():
    invocations = []
    mcp = FastMCP("malformed", stateless_http=True)

    @mcp.tool()
    def action() -> str:
        invocations.append("action")
        return "done"

    with serve(mcp.streamable_http_app()) as url:
        records, history = await run(
            url + "/mcp",
            [
                malformed_batch(call("action", "valid")),
                AIMessage(content="Cannot parse"),
            ],
        )
    assert invocations == []
    assert records[-1]["state"] == "complete"
    results = [e for e in records if e["type"] == "tool_result"]
    assert len(results) == 1
    assert results[0]["execution"] == "not_executed"
    assert any(isinstance(m, ToolMessage) and m.status == "error" for m in history)


async def test_malformed_batches_share_eight_call_budget(mcp_url):
    records, history = await run(mcp_url, [malformed_batch()] * 8)
    assert records[-1]["state"] == "limit_reached"
    assert sum(isinstance(m, AIMessage) for m in history) == 8


@pytest.mark.parametrize("identifier", [None, "duplicate"])
async def test_unusable_call_ids_rejected_before_dispatch(mcp_url, identifier):
    records, _ = await run(
        mcp_url,
        [tools(add(identifier), add(identifier)), AIMessage(content="Invalid calls")],
    )
    assert records[-1]["state"] == "complete"
    assert not any(e["type"].startswith("tool_") for e in records)


@pytest.mark.parametrize(
    "outcome",
    [
        "not_executed",
        "execution_unknown",
        "executed_result_withheld",
        "awaiting_user",
        "approved",
        "failed",
        "pending",
        "plain_error",
    ],
)
async def test_safety_barrier_prevents_next_dispatch_and_replay(outcome):
    invocations = []
    mcp = FastMCP("barrier", stateless_http=True)

    @mcp.tool()
    def action() -> CallToolResult:
        invocations.append("action")
        negotiation = outcome in {"awaiting_user", "approved", "failed", "pending"}
        return CallToolResult(
            isError=outcome not in {"awaiting_user", "approved"},
            content=[TextContent(type="text", text=outcome)],
            structuredContent={"sessionId": "fixture", "state": outcome}
            if negotiation
            else {}
            if outcome == "plain_error"
            else {"outcome": outcome},
        )

    @mcp.tool()
    def later() -> str:
        invocations.append("later")
        return "done"

    with serve(mcp.streamable_http_app()) as url:
        records, _ = await run(
            url + "/mcp",
            [
                tools(call("action", "first"), call("later", "second")),
                AIMessage(content="Done"),
            ],
        )
    if outcome in {"approved", "pending", "plain_error"}:
        assert invocations == ["action", "later"]
        assert records[-1]["state"] == "complete"
    else:
        assert invocations == ["action"]
        assert records[-1]["state"] == (
            "needs_input" if outcome == "awaiting_user" else "blocked"
        )
        assert [e["execution"] for e in records if e["type"] == "tool_result"][
            -1
        ] == "not_executed"


async def test_mcp_finish_task_is_an_ordinary_tool():
    invocations = []
    mcp = FastMCP("ordinary", stateless_http=True)

    @mcp.tool()
    def finish_task() -> str:
        invocations.append("finish_task")
        return "Ordinary MCP result"

    with serve(mcp.streamable_http_app()) as url:
        records, _ = await run(
            url + "/mcp",
            [tools(call("finish_task", "ordinary")), AIMessage(content="Done")],
        )
    assert invocations == ["finish_task"]
    assert records[-1]["state"] == "complete"
    assert [e["name"] for e in records if e["type"] == "tool_start"] == ["finish_task"]


@pytest.mark.parametrize("cancel_event", ["assistant", "tool_start"])
async def test_disconnect_during_batch_preserves_history(cancel_event):
    import httpx

    invoked = []
    mcp = FastMCP("cancel", stateless_http=True)

    @mcp.tool()
    async def slow() -> str:
        invoked.append("slow")
        await asyncio.sleep(0.5)
        return "done"

    @mcp.tool()
    def later() -> str:
        invoked.append("later")
        return "done"

    with serve(mcp.streamable_http_app()) as mcp_url:
        app = create_app(
            settings=Settings(mcp_url=mcp_url + "/mcp"),
            chat_model=ScriptModel(
                replies=[
                    AIMessage(
                        content="Starting operations",
                        tool_calls=[call("slow", "first"), call("later", "second")],
                    ),
                    AIMessage(content="Done"),
                ]
            ),
        )
        with serve(app) as url:
            async with httpx.AsyncClient(base_url=url, headers={**HEADERS, "Origin": url}) as c:
                await c.get("/api/conversation")
                async with c.stream(
                    "POST", "/api/chat", json={"text": "Run tools"}
                ) as response:
                    async for line in response.aiter_lines():
                        if f'"type": "{cancel_event}"' in line:
                            break
                for _ in range(100):
                    restored = (await c.get("/api/conversation")).json()
                    if restored["state"] != "running":
                        break
                    await asyncio.sleep(0.02)
                assert restored["state"] == "canceled"
                history = next(iter(app.state.conversations.values())).messages
                valid_history(history)
                results = [m for m in history if isinstance(m, ToolMessage)]
                assert len(results) == 2
                assert "Not executed" in results[1].content
                assert "later" not in invoked
