"""Explicit isolated verification server. Never used by the normal entry point."""

import argparse
import os
from contextlib import nullcontext

import uvicorn
from mcp.server.fastmcp import FastMCP
from mcp.types import CallToolResult, TextContent

from chat import Settings, create_app
from tests.fixtures import FixtureModel
from tests.test_chat import serve


def fixture_mcp():
    mcp = FastMCP("chat-browser-fixture", stateless_http=True)

    @mcp.tool()
    def add(a: int, b: int, intension: str, fail: bool = False) -> CallToolResult:
        if fail:
            return CallToolResult(
                isError=True,
                content=[TextContent(type="text", text="Fixture result withheld.")],
                structuredContent={
                    "outcome": "executed_result_withheld",
                    "reasons": ["Fixture denial"],
                },
            )
        return CallToolResult(
            content=[TextContent(type="text", text=str(a + b))],
            structuredContent={"sum": a + b, "intension": intension},
        )

    @mcp.tool()
    def atg_invoke(tool: str, arguments: dict, sessions: dict) -> CallToolResult:
        return CallToolResult(
            isError=True,
            content=[
                TextContent(type="text", text="Fixture ATG denied this request.")
            ],
            structuredContent={
                "outcome": "not_executed",
                "reasons": ["Fixture denial"],
            },
        )

    return mcp


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=8032)
    args = parser.parse_args()
    external = os.getenv("MCP_URL")
    context = (
        nullcontext(external.removesuffix("/mcp"))
        if external
        else serve(fixture_mcp().streamable_http_app())
    )
    with context as url:
        settings = Settings(
            mcp_url=url + "/mcp", model="deterministic verification fixture"
        )
        print(
            f"Verification MCP {settings.mcp_url}. Chat http://127.0.0.1:{args.port}",
            flush=True,
        )
        uvicorn.run(
            create_app(settings=settings, chat_model=FixtureModel()),
            host="127.0.0.1",
            port=args.port,
        )
