import httpx
import pytest

from chat import Settings, create_app


@pytest.mark.parametrize("public", [True, False])
async def test_exact_chat_origin_and_cookie(public):
    origin = "https://chat.atg.localhost" if public else "http://127.0.0.1:8030"
    app = create_app(settings=Settings())
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url=origin
    ) as client:
        response = await client.get("/api/conversation", headers={
            "Origin": origin,
            "X-Forwarded-Host": "evil.invalid",
            "X-Forwarded-Proto": "http" if public else "https",
        })
        assert response.status_code == 200
        cookie = response.headers["set-cookie"]
        assert ("Secure" in cookie) == public
        assert "HttpOnly" in cookie and "SameSite=strict" in cookie
        assert "Domain=" not in cookie
        assert response.headers["content-security-policy"].startswith("default-src 'self'")
        assert (await client.post("/api/reset", headers={"Origin": origin})).status_code == 403
        assert (await client.post("/api/reset", headers={"X-Chat-Request": "1"})).status_code == 403
        assert (await client.post("/api/reset", headers={
            "Origin": origin, "X-Chat-Request": "1", "Sec-Fetch-Site": "cross-site",
        })).status_code == 403
        assert (await client.post("/api/reset", headers={
            "Origin": origin, "X-Chat-Request": "1",
        })).status_code == 200


@pytest.mark.parametrize("host,origin", [
    ("chat.atg.localhost", "http://chat.atg.localhost"),
    ("chat.atg.localhost", "https://atg.localhost"),
    ("chat.atg.localhost", "null"),
    ("chat.atg.localhost", "https://chat.atg.localhost:443"),
    ("chat.atg.localhost:1355", "https://chat.atg.localhost:1355"),
    ("evil.invalid", "https://chat.atg.localhost"),
    ("127.0.0.1:8031", "http://127.0.0.1:8031"),
    ("127.0.0.1:8030", "http://localhost:8030"),
])
async def test_rejects_spoofs(host, origin):
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(settings=Settings())),
        base_url="http://127.0.0.1:8030",
    ) as client:
        response = await client.get("/api/conversation", headers={
            "Host": host, "Origin": origin,
            "X-Forwarded-Host": "chat.atg.localhost", "X-Forwarded-Proto": "https",
        })
        assert response.status_code == 403
        assert "set-cookie" not in response.headers
