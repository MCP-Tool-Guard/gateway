import httpx
import pytest

from chat import Settings, TurnState, create_app
from tests.fixtures import FixtureModel
from tests.test_chat import HEADERS, client, events, serve


async def test_new_page_has_empty_model_history_and_pins_its_session(mcp_url):
    app = create_app(settings=Settings(mcp_url=mcp_url), chat_model=FixtureModel())
    async with client(app) as c:
        first = (await c.post("/api/conversation")).json()["session_id"]
        await c.post("/api/chat", json={"text": "old page"})
        old = app.state.conversations[first]
        second = (await c.post("/api/conversation")).json()
        assert second["session_id"] != first
        assert second["events"] == []
        assert second["state"] == "idle"
        assert old.messages and old.turns == 1
        reply = events(await c.post("/api/chat", json={"text": "remember"}))
        assert next(e["text"] for e in reply if e["type"] == "assistant") == (
            "I remember 1 user turns. First message: remember"
        )
        reply = events(
            await c.post(
                "/api/chat",
                json={"text": "remember"},
                headers={"X-Chat-Session": first},
            )
        )
        assert next(e["text"] for e in reply if e["type"] == "assistant") == (
            "I remember 2 user turns. First message: old page"
        )
        assert app.state.conversations[second["session_id"]].turns == 1
        assert (
            await c.post(
                "/api/chat",
                json={"text": "remember"},
                headers={"X-Chat-Session": "expired"},
            )
        ).status_code == 401


async def test_new_page_while_real_stream_is_running(mcp_url):
    app = create_app(
        settings=Settings(mcp_url=mcp_url), chat_model=FixtureModel(delay=0.3)
    )
    with serve(app) as url:
        async with httpx.AsyncClient(
            base_url=url, headers={**HEADERS, "Origin": url}
        ) as c:
            first = (await c.post("/api/conversation")).json()["session_id"]
            old = app.state.conversations[first]
            async with c.stream(
                "POST", "/api/chat", json={"text": "old turn"}
            ) as response:
                lines = response.aiter_lines()
                async for line in lines:
                    if "Thinking" in line:
                        break
                fresh = (await c.post("/api/conversation")).json()
                assert fresh["events"] == [] and fresh["state"] == "idle"
                assert old.state == TurnState.RUNNING
                assert app.state.conversations[first] is old
                async for _ in lines:
                    pass
            assert old.state == TurnState.COMPLETE
            assert old.messages[0].content == "old turn"
            current = app.state.conversations[fresh["session_id"]]
            assert current.messages == [] and current.events == []
            reply = events(await c.post("/api/chat", json={"text": "remember"}))
            assert next(e["text"] for e in reply if e["type"] == "assistant") == (
                "I remember 1 user turns. First message: remember"
            )


async def test_allocation_preserves_running_sessions_and_fails_closed():
    app = create_app(settings=Settings(max_sessions=2), chat_model=FixtureModel())
    async with client(app) as c:
        first = (await c.post("/api/conversation")).json()["session_id"]
        old = app.state.conversations[first]
        old.state = TurnState.RUNNING
        old.events.append({"type": "user", "text": "in flight"})
        second = (await c.post("/api/conversation")).json()["session_id"]
        assert app.state.conversations[first] is old
        assert old.state == TurnState.RUNNING
        assert old.events == [{"type": "user", "text": "in flight"}]
        app.state.conversations[second].state = TurnState.RUNNING
        rejected = await c.post("/api/conversation")
        assert rejected.status_code == 503
        assert "set-cookie" not in rejected.headers
        assert c.cookies["atg_chat"] == second
        assert set(app.state.conversations) == {first, second}
        app.state.conversations[second].state = TurnState.COMPLETE
        third = (await c.post("/api/conversation")).json()["session_id"]
        assert set(app.state.conversations) == {first, third}
        assert app.state.conversations[first] is old
        assert old.state == TurnState.RUNNING


@pytest.mark.parametrize(
    "headers",
    [
        {"Origin": ""},
        {"Origin": "http://evil.invalid"},
        {"X-Chat-Request": ""},
        {"Sec-Fetch-Site": "cross-site"},
        {"Host": "evil.invalid"},
    ],
)
async def test_new_session_requires_mutation_safeguards(headers):
    app = create_app(chat_model=FixtureModel())
    async with client(app) as c:
        response = await c.post("/api/conversation", headers=headers)
        assert response.status_code == 403
        assert "set-cookie" not in response.headers
        assert app.state.conversations == {}


@pytest.mark.parametrize(
    "origin", ["https://chat.atg.localhost", "http://127.0.0.1:8030"]
)
async def test_new_session_cookie_security(origin):
    app = create_app(chat_model=FixtureModel())
    async with client(app) as c:
        response = await c.post(
            "/api/conversation",
            headers={
                "Host": origin.split("://")[1],
                "Origin": origin,
                "X-Forwarded-Proto": "http",
                "X-Forwarded-Host": "evil.invalid",
            },
        )
        assert response.status_code == 200
        cookie = response.headers["set-cookie"]
        assert ("Secure" in cookie) == origin.startswith("https:")
        assert "HttpOnly" in cookie and "SameSite=strict" in cookie
        assert "Domain=" not in cookie
